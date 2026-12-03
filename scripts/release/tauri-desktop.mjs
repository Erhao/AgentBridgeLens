import { createHash } from "node:crypto";
import { lstat, readdir, readFile, writeFile } from "node:fs/promises";
import { publishGitea, repositoryParts } from "./gitea-generic.mjs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const packageName = "agentbridgelens-tauri";
const sourceDir = fileURLToPath(new URL("../../apps/desktop/src-tauri/", import.meta.url));
const installerTypes = [".msi", "-setup.exe", ".dmg", ".deb", ".AppImage"];
const updaterTargets = {
  "darwin-aarch64": ".app.tar.gz",
  "linux-x86_64": ".AppImage",
  "windows-x86_64": "-setup.exe",
};
const updaterTypes = Object.values(updaterTargets);
const requiredTypes = [...new Set([...installerTypes, ...updaterTypes])];
const feedTag = "tauri-update-feed";
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const timeout = () => AbortSignal.timeout(300_000);

export async function releaseVersion({ ref, sha, buildVersion, runNumber, desktopDir = sourceDir }) {
  if (!/^[a-f\d]{40}$/i.test(sha ?? "")) throw new Error("GITEA_SHA must be a full Git commit SHA.");
  const commit = sha.toLowerCase();
  const [cargo, tauri] = await Promise.all([
    readFile(join(desktopDir, "Cargo.toml"), "utf8"),
    readFile(join(desktopDir, "tauri.conf.json"), "utf8"),
  ]);
  const cargoPackage = cargo.split(/^[ \t]*\[package\][ \t]*(?:#.*)?$/m)[1]
    ?.split(/^[ \t]*\[/m)[0];
  const appVersion = cargoPackage?.match(/^\s*version\s*=\s*["'](\d+\.\d+\.\d+)["']\s*(?:#.*)?$/m)?.[1];
  if (!appVersion || JSON.parse(tauri).version !== appVersion) {
    throw new Error("Cargo.toml and tauri.conf.json must have matching X.Y.Z versions.");
  }

  const releaseTag = `tauri-v${appVersion}`;
  if (ref === `refs/tags/${releaseTag}`) {
    if (buildVersion !== undefined && buildVersion !== appVersion) {
      throw new Error(`TAURI_BUILD_VERSION must be ${appVersion} for ${releaseTag}.`);
    }
    return { appVersion, buildVersion: appVersion, commit, registryVersion: appVersion, githubTag: releaseTag, prerelease: false };
  }
  if (ref !== "refs/heads/main") throw new Error(`Expected refs/heads/main or refs/tags/${releaseTag}.`);
  const prefix = `${appVersion}-dev.`;
  if (runNumber !== undefined) {
    if (!/^[1-9]\d*$/.test(runNumber)) throw new Error("GITEA_RUN_NUMBER must be a positive integer.");
    buildVersion = `${prefix}${runNumber}`;
  }
  if (!buildVersion?.startsWith(prefix) || !/^[1-9]\d*$/.test(buildVersion.slice(prefix.length))) {
    throw new Error(`TAURI_BUILD_VERSION must be ${prefix}<positive run number>.`);
  }
  const registryVersion = `${prefix}${commit.slice(0, 12)}`;
  return { appVersion, buildVersion, commit, registryVersion, githubTag: feedTag, prerelease: true };
}

async function collectArtifacts(directory, { repository, appVersion, buildVersion, commit, registryVersion }) {
  const types = [...requiredTypes, ...updaterTypes.map((type) => type + ".sig"), ".msi.sig"];
  const names = (await readdir(directory)).filter((name) => types.some((type) => name.endsWith(type))).sort();
  const missing = requiredTypes.filter((type) => !names.some((name) => name.endsWith(type)));
  if (missing.length) throw new Error(`Missing installers or updater artifacts: ${missing.join(", ")}.`);

  const payloads = new Map();
  const files = [];
  for (const name of names) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) throw new Error(`Unsafe installer filename: ${name}`);
    const path = join(directory, name);
    if (!(await lstat(path)).isFile()) throw new Error(`Installer must be a regular file: ${name}`);
    const data = await readFile(path);
    if (!data.length) throw new Error(`Empty installer: ${name}`);
    payloads.set(name, data);
    files.push({ name, bytes: data.length, sha256: sha256(data) });
  }

  const targets = new Map();
  for (const [target, suffix] of Object.entries(updaterTargets)) {
    const matching = names.filter((name) => name.endsWith(suffix));
    if (matching.length !== 1) throw new Error(`Expected one updater artifact ending in ${suffix}.`);
    const [name] = matching;
    const signature = payloads.get(name + ".sig")?.toString("utf8").trim();
    if (!signature) throw new Error(`Missing or blank updater signature: ${name}.sig`);
    targets.set(target, { name, signature });
  }
  for (const signatureName of names.filter((name) => name.endsWith(".sig"))) {
    const name = signatureName.slice(0, -4);
    if (!payloads.has(name)) throw new Error(`Signature has no matching artifact: ${signatureName}`);
    const signature = payloads.get(signatureName).toString("utf8").trim();
    if (!signature) throw new Error(`Blank updater signature: ${signatureName}`);
    if (name.endsWith(".msi")) {
      const target = "windows-x86_64-msi";
      if (targets.has(target)) throw new Error("Expected at most one signed MSI updater artifact.");
      targets.set(target, { name, signature });
    }
  }

  const manifest = Buffer.from(JSON.stringify({
    package: packageName,
    version: registryVersion,
    appVersion,
    buildVersion,
    source: { repository, commit },
    files,
  }, null, 2) + "\n");
  const sums = Buffer.from([...files, { name: "BUILD-MANIFEST.json", sha256: sha256(manifest) }]
    .map(({ name, sha256: hash }) => `${hash}  ${name}\n`).join(""));
  for (const [name, data] of [["BUILD-MANIFEST.json", manifest], ["SHA256SUMS", sums]]) {
    await writeFile(join(directory, name), data, { flag: "wx" }).catch(async (error) => {
      if (error.code !== "EEXIST") throw error;
      const path = join(directory, name);
      if (!(await lstat(path)).isFile()) throw new Error(`Output must be a regular file: ${name}`);
      await writeFile(path, data);
    });
    payloads.set(name, data);
  }
  return { payloads, targets };
}

function desktopNotes({ repository, githubTag, buildVersion, commit, prefix, payloads }) {
  const download = (name) => `https://github.com/${repository}/releases/download/${githubTag}/${prefix}${name}`;
  const links = (suffix, label) => [...payloads.keys()].filter((name) => name.endsWith(suffix))
    .map((name) => `[${label}](${download(name)})`).join(" · ");
  return [
    `**Desktop app ${buildVersion}** · [Source \`${commit.slice(0, 12)}\`](https://github.com/${repository}/commit/${commit})`,
    [
      "| System | Install |", "| --- | --- |",
      `| Windows x64 | ${links("-setup.exe", "Installer (.exe)")} · ${links(".msi", "MSI")} |`,
      `| macOS Apple silicon | ${links(".dmg", "Disk image (.dmg)")} |`,
      `| Ubuntu / Linux x64 | ${links(".deb", "Debian package")} · ${links(".AppImage", "AppImage")} |`,
    ].join("\n"),
    `[SHA256SUMS](${download("SHA256SUMS")}) · [Build manifest](${download("BUILD-MANIFEST.json")}) · [Other downloads](https://github.com/${repository}#downloads)`,
    ...(prefix ? [`The checksums use the original filenames. Remove the \`${prefix}\` prefix from downloaded files before running \`sha256sum -c\`.`] : []),
    "On macOS, if Gatekeeper blocks the first launch after copying the app to Applications, verify the checksum, then run:",
    '```sh\nxattr -dr com.apple.quarantine "/Applications/AgentBridgeLens.app"\n```',
  ].join("\n\n");
}

// A tag build can update both channels. Within the same X.Y.Z, the workflow run
// number orders stable/dev transitions too (SemVer alone orders stable last).
function channelOrder(previous, version, runNumber) {
  const parts = (v) => {
    const match = /^(\d+\.\d+\.\d+)(?:-dev\.([1-9]\d*))?$/.exec(v);
    if (!match) throw new Error(`Invalid desktop feed version: ${v}`);
    return match;
  };
  const [, before, previousDev] = parts(previous.version);
  const [, after] = parts(version);
  return after.localeCompare(before, "en", { numeric: true }) ||
    Math.sign(Number(runNumber) - Number(previous.gitea_run ?? previousDev ?? 0));
}

async function publishGitHub({ api, repository, token, commit, githubTag, prerelease, buildVersion, runNumber, payloads, targets }) {
  const base = `${api}/repos/${repository}`;
  const headers = { Authorization: `Bearer ${token}`, "X-GitHub-Api-Version": "2022-11-28" };
  async function request(url, { method = "GET", body, binary = false, allow = [] } = {}) {
    const response = await fetch(url, {
      method,
      headers: {
        ...headers,
        Accept: binary ? "application/octet-stream" : "application/vnd.github+json",
        ...(body && { "Content-Type": Buffer.isBuffer(body) ? "application/octet-stream" : "application/json" }),
      },
      body: Buffer.isBuffer(body) || body === undefined ? body : JSON.stringify(body),
      signal: timeout(),
    });
    if (!response.ok) {
      await response.body?.cancel();
      if (allow.includes(response.status)) return null;
      throw new Error(`GitHub ${method} ${new URL(url).pathname} failed (HTTP ${response.status}).`);
    }
    if (response.status === 204) return null;
    return binary ? Buffer.from(await response.arrayBuffer()) : response.json();
  }

  // Only official version tags identify a particular commit. Existing desktop
  // clients use the feed tag as a permanent address; never move that git ref.
  if (!prerelease) {
    const refUrl = `${base}/git/ref/tags/${githubTag}`;
    let ref = await request(refUrl, { allow: [404] });
    if (!ref) {
      ref = await request(`${base}/git/refs`, {
        method: "POST", body: { ref: `refs/tags/${githubTag}`, sha: commit }, allow: [422],
      }) ?? await request(refUrl);
    }
    let object = ref.object;
    const seenTags = new Set();
    while (object.type === "tag") {
      if (seenTags.has(object.sha)) throw new Error("GitHub annotated tag chain is cyclic.");
      seenTags.add(object.sha);
      object = (await request(`${base}/git/tags/${encodeURIComponent(object.sha)}`)).object;
    }
    if (object.type !== "commit" || object.sha !== commit) {
      throw new Error(`GitHub tag ${githubTag} points to a different commit.`);
    }
  }

  async function releaseForTag(tag) {
    const published = await request(`${base}/releases/tags/${tag}`, { allow: [404] });
    if (published) return published;
    // The tag endpoint can omit drafts. Find one left behind by a partial publish.
    for (let page = 1; ; page++) {
      const releases = await request(`${base}/releases?per_page=100&page=${page}`);
      const draft = releases.find(({ tag_name }) => tag_name === tag);
      if (draft || releases.length < 100) return draft;
    }
  }

  const download = (asset) => request(`${base}/releases/assets/${asset.id}`, { binary: true });
  const assetRequest = (asset, options) => request(`${base}/releases/assets/${asset.id}`, options);
  async function upload(release, name, data) {
    const uploadUrl = new URL(release.upload_url.replace(/\{.*$/, ""));
    if (![new URL(api).origin, "https://uploads.github.com"].includes(uploadUrl.origin)) {
      throw new Error("Unexpected GitHub asset upload URL.");
    }
    uploadUrl.searchParams.set("name", name);
    const asset = await request(uploadUrl, { method: "POST", body: data });
    if (sha256(await download(asset)) !== sha256(data)) throw new Error(`GitHub download checksum mismatch: ${name}`);
    return asset;
  }

  const previewTitle = "Desktop app · Preview";
  const prefix = prerelease ? `preview-${runNumber}-${commit.slice(0, 12)}-` : "";
  const notes = desktopNotes({ repository, githubTag, buildVersion, commit, prefix, payloads });
  const previewMarker = /<!-- tauri-preview (preview-([1-9]\d*)-[a-f0-9]{12}-)(?: (preview-[1-9]\d*-[a-f0-9]{12}-))? -->/;
  const stableSection = "\n\n<!-- tauri-stable -->\n";

  async function getRelease(tag, title, body, isPreview) {
    return await releaseForTag(tag) ?? await request(`${base}/releases`, {
      method: "POST", body: {
        tag_name: tag, target_commitish: commit, name: title, body,
        draft: true, prerelease: isPreview, make_latest: "false",
      },
    });
  }
  async function edit(release, body) {
    return request(`${base}/releases/${release.id}`, {
      method: "PATCH", body: { ...body, make_latest: "false" },
    });
  }

  let release = await getRelease(githubTag, prerelease ? previewTitle : `Desktop app ${buildVersion}`, notes, prerelease);
  const previousBuild = release.body?.match(previewMarker);
  if (prerelease && previousBuild && Number(previousBuild[2]) > Number(runNumber)) {
    console.log(`Newer preview already public. Kept ${buildVersion} in Gitea.`);
    return release;
  }
  if (prerelease && release.immutable) throw new Error(`GitHub release ${feedTag} must allow asset replacement.`);

  const existing = new Map(release.assets.map((asset) => [asset.name, asset]));
  if (prerelease && existing.has("dev.json")) {
    const current = JSON.parse(await download(existing.get("dev.json")));
    if (channelOrder(current, buildVersion, runNumber) < 0) {
      console.log(`Dev channel is newer. Kept ${buildVersion} in Gitea.`);
      return release;
    }
  }
  for (const [name, data] of payloads) {
    const asset = existing.get(prefix + name);
    if (asset && sha256(await download(asset)) !== sha256(data)) {
      throw new Error(`Immutable GitHub asset conflict: ${asset.name}`);
    }
  }
  for (const [name, data] of payloads) {
    const publicName = prefix + name;
    if (!existing.has(publicName)) existing.set(publicName, await upload(release, publicName, data));
  }
  if (release.draft) release = await edit(release, { draft: false, prerelease });

  // Asset URLs returned while the release was a draft can contain a temporary tag.
  const publishedAssets = new Map(release.assets.map((asset) => [asset.name, asset]));
  const platforms = Object.fromEntries([...targets].map(([target, { name, signature }]) => {
    const publicName = prefix + name;
    const url = (publishedAssets.get(publicName) ?? existing.get(publicName))?.browser_download_url;
    const expected = `https://github.com/${repository}/releases/download/${githubTag}/${publicName}`;
    if (url?.toLowerCase() !== expected.toLowerCase()) throw new Error(`Unexpected download URL for ${name}.`);
    return [target, { url, signature }];
  }));
  // A rolling release has one publication date for its whole lifetime.
  const date = prerelease ? existing.get(prefix + "BUILD-MANIFEST.json").created_at : release.published_at;
  const feedRelease = prerelease ? release : await getRelease(feedTag, previewTitle,
    "Desktop previews will appear here after a main build.", true);
  if (feedRelease.immutable) throw new Error(`GitHub release ${feedTag} must allow asset replacement.`);
  const feedAssets = new Map(feedRelease.assets.map((asset) => [asset.name, asset]));
  const stableFeed = feedAssets.has("stable.json") && JSON.parse(await download(feedAssets.get("stable.json")));
  let stableVersion = stableFeed?.version;
  // Re-delivering the same official tag in a new workflow run does not make it
  // newer than a preview shipped since the original stable release.
  const channelRun = !prerelease && stableVersion === buildVersion ? stableFeed.gitea_run ?? "0" : runNumber;
  const feed = Buffer.from(JSON.stringify({
    version: buildVersion, notes, pub_date: new Date(date).toISOString(), platforms,
    ...(channelRun && { gitea_run: channelRun }),
  }, null, 2) + "\n");
  for (const name of prerelease ? ["dev.json"] : ["stable.json", "dev.json"]) {
    const rename = (asset, to) => assetRequest(asset, { method: "PATCH", body: { name: to } });
    const backupName = `${name}.previous`;
    const backup = feedAssets.get(backupName);
    let prior = feedAssets.get(name);
    if (backup) {
      if (prior) await assetRequest(backup, { method: "DELETE" });
      else prior = await rename(backup, name);
    }
    const stagedName = `${name}.pending`;
    let staged = feedAssets.get(stagedName);
    const priorData = prior && await download(prior);
    const stagedData = staged && await download(staged);
    // A retry can arrive after a later run, or after the old name was removed.
    // Never replace a newer live (or pending-only) channel with this build.
    let channel = priorData && JSON.parse(priorData);
    if (!channel && stagedData) {
      // A failed first upload can leave an incomplete pending asset.
      try { channel = JSON.parse(stagedData); } catch { /* Replace it below. */ }
    }
    if (channel && channelOrder(channel, buildVersion, channelRun ?? 0) < 0) {
      if (!prior && staged) {
        await rename(staged, name);
      }
      if (name === "stable.json") stableVersion = channel.version;
      if (prerelease) return release;
      continue;
    }
    if (name === "stable.json") stableVersion = buildVersion;
    if (priorData?.equals(feed)) {
      if (staged) await assetRequest(staged, { method: "DELETE" });
      continue;
    }
    if (staged && !stagedData.equals(feed)) {
      await assetRequest(staged, { method: "DELETE" });
      staged = undefined;
    }
    staged ??= await upload(feedRelease, stagedName, feed);
    if (prior) await rename(prior, backupName);
    try {
      await rename(staged, name);
    } catch (error) {
      if (prior) await rename(prior, name);
      throw error;
    }
    if (prior) await assetRequest(prior, { method: "DELETE" });
  }

  // Only advertise verified batches. Keep the preceding advertised batch as
  // well, so clients that just fetched its manifest can finish downloading.
  const previousPrefix = previousBuild?.[1] === prefix ? previousBuild[3] : previousBuild?.[1];
  let page = prerelease ? notes + `\n\n<!-- tauri-preview ${[prefix, previousPrefix].filter(Boolean).join(" ")} -->`
    : feedRelease.body.split(stableSection)[0];
  page += stableSection + (stableVersion
    ? `[Stable desktop ${stableVersion}](https://github.com/${repository}/releases/tag/tauri-v${stableVersion})`
    : "The first stable desktop release is pending.");
  if (feedRelease.draft || feedRelease.name !== previewTitle || feedRelease.body !== page) {
    const published = await edit(feedRelease, { name: previewTitle, body: page, draft: false, prerelease: true });
    if (prerelease) release = published;
  }
  if (prerelease) {
    for (const asset of existing.values()) {
      const batch = /^(preview-([1-9]\d*)-[a-f0-9]{12}-)/.exec(asset.name);
      if (batch && Number(batch[2]) < Number(runNumber) && batch[1] !== previousPrefix) {
        await assetRequest(asset, { method: "DELETE" });
      }
    }
  }
  return release;
}

export async function publishTauriDesktop(artifactsDir, {
  env = process.env, desktopDir, githubApi = "https://api.github.com",
} = {}) {
  const {
    GITEA_SERVER_URL, GITEA_REPOSITORY, GITEA_REF, GITEA_SHA, TAURI_BUILD_VERSION,
    GITEA_PACKAGES_TOKEN, GH_TOKEN, GH_RELEASE_REPOSITORY = "Erhao/AgentBridgeLens",
  } = env;
  const githubRepository = repositoryParts(GH_RELEASE_REPOSITORY, "GH_RELEASE_REPOSITORY").join("/");
  if (!GITEA_PACKAGES_TOKEN?.trim()) throw new Error("GITEA_PACKAGES_TOKEN is required.");
  if (!GH_TOKEN?.trim()) throw new Error("GH_TOKEN is required.");

  if (!TAURI_BUILD_VERSION) throw new Error("TAURI_BUILD_VERSION is required.");
  const version = await releaseVersion({ ref: GITEA_REF, sha: GITEA_SHA, buildVersion: TAURI_BUILD_VERSION, desktopDir });
  const devRun = version.prerelease ? version.buildVersion.split("-dev.")[1] : undefined;
  const runNumber = env.GITEA_RUN_NUMBER ?? devRun;
  if ((runNumber !== undefined && (!/^[1-9]\d*$/.test(runNumber) || !Number.isSafeInteger(Number(runNumber)))) ||
      (devRun && runNumber !== devRun)) throw new Error("GITEA_RUN_NUMBER does not match the desktop build.");
  const { payloads, targets } = await collectArtifacts(artifactsDir, { repository: GITEA_REPOSITORY, ...version });
  await publishGitea({
    serverUrl: GITEA_SERVER_URL, repository: GITEA_REPOSITORY, packageName, token: GITEA_PACKAGES_TOKEN,
    version: version.registryVersion, payloads,
  });
  console.log(`Verified Gitea package ${packageName}@${version.registryVersion}`);
  const release = await publishGitHub({
    api: githubApi, repository: githubRepository, token: GH_TOKEN, ...version, runNumber, payloads, targets,
  });
  console.log(`Verified GitHub release: ${release.html_url}`);
  return release;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    if (["--check-version", "--build-version"].includes(process.argv[2])) {
      const { appVersion, buildVersion, githubTag } = await releaseVersion({
        ref: process.env.GITEA_REF, sha: process.env.GITEA_SHA, runNumber: process.env.GITEA_RUN_NUMBER,
      });
      console.log(process.argv[2] === "--build-version" ? buildVersion : `Verified app version ${appVersion} for ${githubTag}`);
    } else {
      await publishTauriDesktop(resolve(process.argv[2] ?? "artifacts"));
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
