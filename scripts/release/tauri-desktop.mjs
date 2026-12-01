import { createHash } from "node:crypto";
import { lstat, readdir, readFile, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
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
  return { appVersion, buildVersion, commit, registryVersion, githubTag: `tauri-build-${registryVersion}`, prerelease: true };
}

function repositoryParts(repository, variable) {
  const parts = repository?.split("/") ?? [];
  if (parts.length !== 2 || parts.some((part) => !/^[\w.-]+$/.test(part) || /^\.{1,2}$/.test(part))) {
    throw new Error(`${variable} must be an owner/repository pair.`);
  }
  return parts;
}

function giteaBaseUrl(value) {
  const url = URL.parse(value);
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("Invalid GITEA_SERVER_URL.");
  }
  return url.href.replace(/\/$/, "");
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

// A one-use direct Agent keeps Gitea traffic off the GitHub proxy.
// node:http does not follow redirects.
async function requestGitea(url, token, method = "GET", body) {
  const headers = { Authorization: `token ${token}` };
  if (body) {
    headers["Content-Type"] = "application/octet-stream";
    headers["Content-Length"] = body.length;
  }
  const request = url.startsWith("https:") ? httpsRequest : httpRequest;
  const response = await new Promise((resolve, reject) => {
    const req = request(url, { method, headers, agent: false, signal: timeout() }, resolve);
    req.on("error", reject);
    req.end(body);
  });
  const chunks = [];
  for await (const chunk of response) chunks.push(chunk);
  if (response.statusCode >= 300 && response.statusCode < 400) {
    throw new Error(`Gitea ${method} refused redirect (HTTP ${response.statusCode}).`);
  }
  return { status: response.statusCode, data: Buffer.concat(chunks) };
}

async function publishGitea({ base, repository, owner, repo, token, version, payloads }) {
  const path = `${encodeURIComponent(owner)}/generic/${packageName}`;
  const packageUrl = `${base}/api/packages/${path}/${version}`;
  for (const [name, data] of payloads) {
    const url = `${packageUrl}/${encodeURIComponent(name)}`;
    const upload = await requestGitea(url, token, "PUT", data);
    if (![201, 409].includes(upload.status)) throw new Error(`Gitea upload ${name} failed (HTTP ${upload.status}).`);
    const download = await requestGitea(url, token);
    if (download.status !== 200) throw new Error(`Gitea download ${name} failed (HTTP ${download.status}).`);
    if (sha256(download.data) !== sha256(data)) throw new Error(`Immutable Gitea package conflict or checksum mismatch: ${name}`);
  }

  const metadataUrl = `${base}/api/v1/packages/${path}/${version}`;
  async function linkedRepo() {
    const { status, data } = await requestGitea(metadataUrl, token);
    if (status !== 200) throw new Error(`Read Gitea package association failed (HTTP ${status}).`);
    return JSON.parse(data).repository?.full_name;
  }

  const linked = await linkedRepo();
  if (linked === repository) return;
  if (linked) throw new Error(`Gitea package is already linked to ${linked}.`);
  const { status } = await requestGitea(
    `${base}/api/v1/packages/${path}/-/link/${encodeURIComponent(repo)}`, token, "POST",
  );
  if (![201, 400, 409].includes(status) || await linkedRepo() !== repository) {
    throw new Error(`Gitea package association was not verified (link HTTP ${status}).`);
  }
}

async function publishGitHub({ api, repository, token, commit, githubTag, prerelease, buildVersion, payloads, targets }) {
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

  let release = await releaseForTag(githubTag);
  if (!release) {
    release = await request(`${base}/releases`, {
      method: "POST",
      body: {
        tag_name: githubTag,
        target_commitish: commit,
        name: `AgentBridgeLens Desktop ${githubTag}`,
        body: [
          `Built by Gitea from commit ${commit}. Verify the installers using SHA256SUMS.`,
          "On macOS, if Gatekeeper blocks the first launch after copying the app to Applications, run:",
          '```sh\nxattr -dr com.apple.quarantine "/Applications/AgentBridgeLens.app"\n```',
        ].join("\n\n"),
        draft: true,
        prerelease,
        make_latest: "false",
      },
    });
  }

  const existing = new Map(release.assets.map((asset) => [asset.name, asset]));
  for (const [name, data] of payloads) {
    const asset = existing.get(name);
    if (asset && sha256(await download(asset)) !== sha256(data)) {
      throw new Error(`Immutable GitHub asset conflict: ${name}`);
    }
  }
  for (const [name, data] of payloads) {
    if (existing.has(name)) continue;
    existing.set(name, await upload(release, name, data));
  }
  if (release.draft) {
    release = await request(`${base}/releases/${release.id}`, {
      method: "PATCH", body: { draft: false, prerelease, make_latest: "false" },
    });
  }
  const publishedAssets = new Map((release.assets ?? []).map((asset) => [asset.name, asset]));
  const platforms = Object.fromEntries([...targets].map(([target, { name, signature }]) => {
    const url = (publishedAssets.get(name) ?? existing.get(name))?.browser_download_url;
    const expected = `https://github.com/${repository}/releases/download/${githubTag}/${name}`;
    if (url?.toLowerCase() !== expected.toLowerCase()) throw new Error(`Unexpected download URL for ${name}.`);
    return [target, { url, signature }];
  }));
  if (!release.published_at) throw new Error(`GitHub release ${githubTag} is missing its publication date.`);
  const feed = Buffer.from(JSON.stringify({
    version: buildVersion,
    notes: release.body,
    pub_date: new Date(release.published_at).toISOString(),
    platforms,
  }, null, 2) + "\n");

  let feedRelease = await releaseForTag(feedTag);
  if (!feedRelease) {
    feedRelease = await request(`${base}/releases`, {
      method: "POST",
      body: {
        tag_name: feedTag, target_commitish: commit, name: "AgentBridgeLens Desktop Update Feed",
        body: "Update manifests for AgentBridgeLens Desktop.", draft: true, prerelease: true, make_latest: "false",
      },
    });
  }
  if (feedRelease.immutable) throw new Error(`GitHub release ${feedTag} must allow asset replacement.`);
  const feedAssets = new Map(feedRelease.assets.map((asset) => [asset.name, asset]));
  for (const name of prerelease ? ["dev.json"] : ["stable.json", "dev.json"]) {
    const prior = feedAssets.get(name);
    const stagedName = `${name}.pending`;
    let staged = feedAssets.get(stagedName);
    if (prior && (await download(prior)).equals(feed)) {
      if (staged) await assetRequest(staged, { method: "DELETE" });
      continue;
    }

    // Verify the replacement while the current feed is still available.
    if (staged && !(await download(staged)).equals(feed)) {
      await assetRequest(staged, { method: "DELETE" });
      staged = undefined;
    }
    staged ??= await upload(feedRelease, stagedName, feed);
    if (prior) await assetRequest(prior, { method: "DELETE" });
    await assetRequest(staged, { method: "PATCH", body: { name } });
  }
  await request(`${base}/releases/${feedRelease.id}`, {
    method: "PATCH", body: { draft: false, prerelease: true, make_latest: "false" },
  });
  return release;
}

export async function publishTauriDesktop(artifactsDir, {
  env = process.env, desktopDir, githubApi = "https://api.github.com",
} = {}) {
  const {
    GITEA_SERVER_URL, GITEA_REPOSITORY, GITEA_REF, GITEA_SHA, TAURI_BUILD_VERSION,
    GITEA_PACKAGES_TOKEN, GH_TOKEN, GH_RELEASE_REPOSITORY = "Erhao/AgentBridgeLens",
  } = env;
  const base = giteaBaseUrl(GITEA_SERVER_URL);
  const [owner, repo] = repositoryParts(GITEA_REPOSITORY, "GITEA_REPOSITORY");
  const githubRepository = repositoryParts(GH_RELEASE_REPOSITORY, "GH_RELEASE_REPOSITORY").join("/");
  if (!GITEA_PACKAGES_TOKEN?.trim()) throw new Error("GITEA_PACKAGES_TOKEN is required.");
  if (!GH_TOKEN?.trim()) throw new Error("GH_TOKEN is required.");

  if (!TAURI_BUILD_VERSION) throw new Error("TAURI_BUILD_VERSION is required.");
  const version = await releaseVersion({ ref: GITEA_REF, sha: GITEA_SHA, buildVersion: TAURI_BUILD_VERSION, desktopDir });
  const { payloads, targets } = await collectArtifacts(artifactsDir, { repository: GITEA_REPOSITORY, ...version });
  await publishGitea({
    base, repository: GITEA_REPOSITORY, owner, repo, token: GITEA_PACKAGES_TOKEN,
    version: version.registryVersion, payloads,
  });
  console.log(`Verified Gitea package ${packageName}@${version.registryVersion}`);
  const release = await publishGitHub({
    api: githubApi, repository: githubRepository, token: GH_TOKEN, ...version, payloads, targets,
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
