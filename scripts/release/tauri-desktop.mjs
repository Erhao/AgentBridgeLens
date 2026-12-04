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
const devIndex = "agentbridgelens-tauri-dev";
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
  if (!appVersion || appVersion.split(".").some((part) => part.length > 1 && part.startsWith("0")) ||
      JSON.parse(tauri).version !== appVersion) {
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
  return { appVersion, buildVersion, commit, registryVersion, githubTag: null, prerelease: true };
}

async function collectArtifacts(directory, { repository, appVersion, buildVersion, commit, registryVersion, downloadBase }) {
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

  const feed = Buffer.from(JSON.stringify({
    version: buildVersion,
    notes: `AgentBridgeLens Desktop ${buildVersion}`,
    platforms: Object.fromEntries([...targets].map(([target, { name, signature }]) =>
      [target, { signature, url: `${downloadBase}/${name}` }])),
  }, null, 2) + "\n");
  files.push({ name: "updater.json", bytes: feed.length, sha256: sha256(feed) });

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
  for (const [name, data] of [["updater.json", feed], ["BUILD-MANIFEST.json", manifest], ["SHA256SUMS", sums]]) {
    await writeFile(join(directory, name), data, { flag: "wx" }).catch(async (error) => {
      if (error.code !== "EEXIST") throw error;
      const path = join(directory, name);
      if (!(await lstat(path)).isFile()) throw new Error(`Output must be a regular file: ${name}`);
      await writeFile(path, data);
    });
    payloads.set(name, data);
  }
  return payloads;
}

function desktopNotes({ repository, githubTag, releaseName, commit, payloads }) {
  const download = (name) => `https://github.com/${repository}/releases/download/${githubTag}/${name}`;
  const links = (suffix, label) => [...payloads.keys()].filter((name) => name.endsWith(suffix))
    .map((name) => `[${label}](${download(name)})`).join(" · ");
  return [
    `**${releaseName}** · [Source \`${commit.slice(0, 12)}\`](https://github.com/${repository}/commit/${commit})`,
    [
      "| System | Install |", "| --- | --- |",
      `| Windows x64 | ${links("-setup.exe", "Installer (.exe)")} · ${links(".msi", "MSI")} |`,
      `| macOS Apple silicon | ${links(".dmg", "Disk image (.dmg)")} |`,
      `| Ubuntu / Linux x64 | ${links(".deb", "Debian package")} · ${links(".AppImage", "AppImage")} |`,
    ].join("\n"),
    `[SHA256SUMS](${download("SHA256SUMS")}) · [Build manifest](${download("BUILD-MANIFEST.json")}) · [Other downloads](https://github.com/${repository}#downloads)`,
    "On macOS, if Gatekeeper blocks the first launch after copying the app to Applications, verify the checksum, then run:",
    '```sh\nxattr -dr com.apple.quarantine "/Applications/AgentBridgeLens.app"\n```',
  ].join("\n\n");
}

async function publishStableIndex({ base, request, commit, buildVersion }) {
  const branch = "desktop-updates";
  const refUrl = `${base}/git/ref/heads/${branch}`;
  if (!await request(refUrl, { allow: [404] })) {
    await request(`${base}/git/refs`, {
      method: "POST", body: { ref: `refs/heads/${branch}`, sha: commit }, allow: [422],
    }) ?? await request(refUrl);
  }

  const file = `${base}/contents/stable.json`;
  const content = Buffer.from(JSON.stringify({ version: buildVersion }) + "\n").toString("base64");
  for (let attempt = 0; attempt < 3; attempt++) {
    const current = await request(`${file}?ref=${branch}`, { allow: [404] });
    if (current) {
      const { version } = JSON.parse(Buffer.from(current.content, "base64").toString("utf8"));
      if (typeof version !== "string" || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)) {
        throw new Error("Invalid version in the published desktop stable index.");
      }
      if (version.localeCompare(buildVersion, "en", { numeric: true }) >= 0) return;
    }
    // Match the previous blob so a concurrent release cannot overwrite a newer version.
    const written = await request(file, {
      method: "PUT", allow: [409, 422],
      body: { branch, message: `Publish Desktop MCP Bridge ${buildVersion}`, content, ...(current && { sha: current.sha }) },
    });
    if (written) return;
  }
  throw new Error("Could not advance the desktop stable index. Retry the publish job.");
}

async function publishGitHub({ api, repository, token, commit, githubTag, buildVersion, payloads }) {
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

  const releaseName = `Desktop MCP Bridge ${buildVersion}`;
  let release = await releaseForTag(githubTag) ?? await request(`${base}/releases`, {
    method: "POST", body: {
      tag_name: githubTag, target_commitish: commit, name: releaseName,
      body: desktopNotes({ repository, githubTag, releaseName, commit, payloads }),
      draft: true, prerelease: false, make_latest: "false",
    },
  });
  if (release.prerelease) throw new Error(`Expected a formal GitHub release for ${githubTag}.`);
  const existing = new Map(release.assets.map((asset) => [asset.name, asset]));
  for (const [name, data] of payloads) {
    const asset = existing.get(name);
    if (asset && sha256(await download(asset)) !== sha256(data)) {
      throw new Error(`Immutable GitHub asset conflict: ${name}`);
    }
  }
  for (const [name, data] of payloads) {
    if (!existing.has(name)) await upload(release, name, data);
  }
  if (release.draft) release = await request(`${base}/releases/${release.id}`, {
    method: "PATCH", body: { draft: false, prerelease: false, make_latest: "false" },
  });
  await publishStableIndex({ base, request, commit, buildVersion });
  return release;
}

export async function publishTauriDesktop(artifactsDir, {
  env = process.env, desktopDir, githubApi = "https://api.github.com",
} = {}) {
  const {
    GITEA_SERVER_URL, GITEA_REPOSITORY, GITEA_REF, GITEA_SHA, TAURI_BUILD_VERSION,
    GITEA_PACKAGES_TOKEN, GH_TOKEN, GH_RELEASE_REPOSITORY = "Erhao/AgentBridgeLens",
  } = env;
  if (!GITEA_PACKAGES_TOKEN?.trim()) throw new Error("GITEA_PACKAGES_TOKEN is required.");

  if (!TAURI_BUILD_VERSION) throw new Error("TAURI_BUILD_VERSION is required.");
  const version = await releaseVersion({ ref: GITEA_REF, sha: GITEA_SHA, buildVersion: TAURI_BUILD_VERSION, desktopDir });
  const devRun = version.prerelease ? version.buildVersion.split("-dev.")[1] : undefined;
  const runNumber = env.GITEA_RUN_NUMBER ?? devRun;
  if ((runNumber !== undefined && (!/^[1-9]\d*$/.test(runNumber) || !Number.isSafeInteger(Number(runNumber)))) ||
      (devRun && runNumber !== devRun)) throw new Error("GITEA_RUN_NUMBER does not match the desktop build.");
  const [owner] = repositoryParts(GITEA_REPOSITORY, "GITEA_REPOSITORY");
  const registry = { serverUrl: GITEA_SERVER_URL, repository: GITEA_REPOSITORY, token: GITEA_PACKAGES_TOKEN };
  let downloadBase;
  let githubRepository;
  if (version.prerelease) {
    const publicUrl = URL.parse(env.TAURI_GITEA_PUBLIC_URL);
    if (publicUrl?.protocol !== "https:" || publicUrl.username || publicUrl.password || publicUrl.search || publicUrl.hash) {
      throw new Error("TAURI_GITEA_PUBLIC_URL must be an HTTPS Gitea URL.");
    }
    downloadBase = `${publicUrl.href.replace(/\/$/, "")}/api/packages/${owner}/generic/${packageName}/${version.registryVersion}`;
  } else {
    if (!GH_TOKEN?.trim()) throw new Error("GH_TOKEN is required for an official tag.");
    githubRepository = repositoryParts(GH_RELEASE_REPOSITORY, "GH_RELEASE_REPOSITORY").join("/");
    downloadBase = `https://github.com/${githubRepository}/releases/download/${version.githubTag}`;
  }
  const payloads = await collectArtifacts(artifactsDir, { repository: GITEA_REPOSITORY, ...version, downloadBase });
  await publishGitea({ ...registry, packageName, version: version.registryVersion, payloads });
  console.log(`Verified Gitea package ${packageName}@${version.registryVersion}`);
  if (version.prerelease) {
    // Index by the installed SemVer only after the entire per-commit archive is verified.
    await publishGitea({ ...registry, packageName: devIndex, version: version.buildVersion,
      payloads: new Map([["updater.json", payloads.get("updater.json")]]) });
    console.log(`Verified Gitea dev update ${version.buildVersion}. No GitHub delivery for main.`);
    return;
  }
  const release = await publishGitHub({ api: githubApi, repository: githubRepository, token: GH_TOKEN, ...version, payloads });
  console.log(`Verified GitHub release: ${release.html_url}`);
  return release;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    if (["--check-version", "--build-version"].includes(process.argv[2])) {
      const { appVersion, buildVersion, githubTag } = await releaseVersion({
        ref: process.env.GITEA_REF, sha: process.env.GITEA_SHA, runNumber: process.env.GITEA_RUN_NUMBER,
      });
      console.log(process.argv[2] === "--build-version" ? buildVersion : `Verified app version ${appVersion} for ${githubTag ?? "Gitea main archive"}`);
    } else {
      await publishTauriDesktop(resolve(process.argv[2] ?? "artifacts"));
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
