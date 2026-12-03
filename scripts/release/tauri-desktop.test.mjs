import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { publishTauriDesktop, releaseVersion } from "./tauri-desktop.mjs";

const commit = "1234567890abcdef".repeat(2) + "12345678";
const repo = "xinyu/AgentBridgeLens";
const appVersion = "1.2.3";
const previewVersion = "1.2.3-dev.1234567890ab";
const buildPreviewVersion = "1.2.3-dev.289";
const signedTargets = {
  "darwin-aarch64": "AgentBridgeLens.app.tar.gz",
  "linux-x86_64": "desktop.AppImage",
  "windows-x86_64": "desktop-setup.exe",
};
const signatureContent = (name) => Buffer.from(`fixture signature for ${name}`).toString("base64");
const files = [
  "desktop.msi", "desktop.msi.sig", "desktop.dmg", "desktop.deb",
  ...Object.values(signedTargets).flatMap((name) => [name, name + ".sig"]),
];
const payloadCount = files.length + 2;
const publishedAt = "2026-12-01T09:00:00Z";
const feedTag = "tauri-update-feed";
const firstPrefix = "preview-289-1234567890ab-";
const oldDev = JSON.stringify({ version: "1.2.2-dev.275", platforms: {} });
const oldStable = JSON.stringify({ version: "1.2.2", platforms: {} });
const packagePath = "/api/packages/xinyu/generic/agentbridgelens-tauri/";
const packageApi = "/api/v1/packages/xinyu/generic/agentbridgelens-tauri/";
const githubPath = "/repos/Erhao/AgentBridgeLens";
const digest = (data) => createHash("sha256").update(data).digest("hex");

async function serve(t, handler) {
  const errors = [];
  const server = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const url = new URL(req.url, "http://localhost");
      const reply = (status, data) => {
        res.writeHead(status, { "Content-Type": Buffer.isBuffer(data) ? "application/octet-stream" : "application/json" });
        res.end(Buffer.isBuffer(data) ? data : JSON.stringify(data));
      };
      await handler(req, url, Buffer.concat(chunks), reply, res);
    } catch (error) {
      errors.push(error);
      res.writeHead(500).end();
    }
  });
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    assert.deepEqual(errors, []);
  });
  return `http://127.0.0.1:${server.address().port}`;
}

async function setup(t, { stable = false } = {}) {
  const artifacts = await mkdtemp(join(tmpdir(), "tauri-artifacts-"));
  const desktopDir = await mkdtemp(join(tmpdir(), "tauri-desktop-"));
  t.after(() => Promise.all([artifacts, desktopDir].map((path) => rm(path, { recursive: true, force: true }))));
  await Promise.all([
    writeFile(join(desktopDir, "Cargo.toml"), `[workspace]\n[package] # comment\nversion = "${appVersion}"\n[dependencies]\nversion = "9.9.9"\n`),
    writeFile(join(desktopDir, "tauri.conf.json"), JSON.stringify({ version: appVersion })),
    ...files.map((file) => writeFile(join(artifacts, file), file.endsWith(".sig")
      ? `  ${signatureContent(file.slice(0, -4))}\r\n` : `fixture contents for ${file}\n`)),
  ]);

  const version = stable ? appVersion : previewVersion;
  const stableTag = `tauri-v${appVersion}`;
  const tag = stable ? stableTag : feedTag;
  const registry = {
    batches: new Map(), downloads: [], requests: [], repository: null, links: 0,
    get version() { return env.GITEA_REF === "refs/heads/main" ? `${appVersion}-dev.${env.GITEA_SHA.slice(0, 12)}` : appVersion; },
    get files() {
      if (!this.batches.has(this.version)) this.batches.set(this.version, new Map());
      return this.batches.get(this.version);
    },
  };
  const github = {
    uploads: new Map(), downloads: [], requests: [], edits: [], ref: null,
    feedUploads: new Map(), feedWrites: [], feedEdits: [],
  };
  let nextFeedAssetId = 100;
  const registryUrl = await serve(t, (req, { pathname }, data, reply, res) => {
    assert.equal(req.headers.authorization, "token registry-test-token");
    registry.requests.push(`${req.method} ${pathname}`);
    if (registry.redirect) {
      res.writeHead(302, { Location: new URL(githubApi).href }).end();
    } else if (pathname === packageApi + registry.version && req.method === "GET") {
      reply(200, { repository: registry.repository && { full_name: registry.repository } });
    } else if (pathname === packageApi + "-/link/AgentBridgeLens" && req.method === "POST") {
      registry.links++;
      registry.repository = repo;
      reply(201);
    } else if (pathname.startsWith(`${packagePath}${registry.version}/`)) {
      const file = pathname.split("/").at(-1);
      if (req.method === "GET") {
        registry.downloads.push(file);
        reply(registry.files.has(file) ? 200 : 404, registry.files.get(file));
      } else {
        assert.equal(req.method, "PUT");
        assert.equal(req.headers["content-type"], "application/octet-stream");
        if (registry.files.has(file)) {
          reply(409);
        } else {
          registry.files.set(file, data);
          reply(201);
        }
      }
    } else {
      assert.fail(`Unexpected registry request ${req.method} ${pathname}`);
    }
  });

  function makeRelease(id, releaseTag, body, uploadPath) {
    return {
      body: "", ...body, id, assets: [], published_at: null,
      upload_url: `${githubApi}${githubPath}/${uploadPath}{?name,label}`,
      html_url: `https://github.com${githubPath.slice(6)}/releases/tag/${releaseTag}`,
    };
  }

  function uploadAsset(release, id, name) {
    const asset = {
      id, name, created_at: publishedAt,
      browser_download_url: `https://github.com${githubPath.slice(6)}/releases/download/${release.draft ? "untagged-draft" : release.tag_name}/${name}`,
    };
    release.assets.push(asset);
    return asset;
  }

  const githubApi = await serve(t, (req, { pathname, searchParams }, data, reply) => {
    assert.equal(req.headers.authorization, "Bearer github-test-token");
    github.requests.push(`${req.method} ${pathname}`);
    const route = pathname.slice(githubPath.length);
    assert.ok(pathname.startsWith(githubPath));
    if (route === `/git/ref/tags/${stableTag}`) {
      reply(github.ref ? 200 : 404, github.ref);
    } else if (route === "/git/refs" && req.method === "POST") {
      assert.deepEqual(JSON.parse(data), { ref: `refs/tags/${stableTag}`, sha: env.GITEA_SHA });
      github.ref = { object: { type: "commit", sha: env.GITEA_SHA } };
      reply(201, github.ref);
    } else if (route === `/releases/tags/${stableTag}`) {
      reply(github.release && !github.release.draft ? 200 : 404, github.release);
    } else if (route === "/releases/tags/tauri-update-feed") {
      reply(github.feed && !github.feed.draft ? 200 : 404, github.feed);
    } else if (route === "/releases" && req.method === "GET") {
      reply(200, [github.release, github.feed].filter(Boolean));
    } else if (route === "/releases" && req.method === "POST") {
      const body = JSON.parse(data);
      if (body.tag_name === "tauri-update-feed") {
        if (github.release) assert.equal(github.release.draft, false);
        assert.ok(!github.feed);
        github.feedCreation = body;
        github.feed = makeRelease(2, body.tag_name, body, "feed-upload");
        reply(201, github.feed);
        return;
      }
      assert.equal(registry.files.size, github.expectedPayloadCount ?? payloadCount);
      assert.equal(new Set(registry.downloads).size, github.expectedPayloadCount ?? payloadCount);
      assert.equal(registry.repository, repo);
      assert.ok(!github.release);
      github.creation = body;
      github.release = makeRelease(1, stableTag, body, "upload");
      reply(201, github.release);
    } else if (route === "/upload" && req.method === "POST") {
      const name = searchParams.get("name");
      assert.equal(req.headers["content-type"], "application/octet-stream");
      assert.ok(!github.uploads.has(name), `Tried to overwrite ${name}`);
      assert.deepEqual(data, registry.files.get(name));
      const asset = uploadAsset(github.release, github.release.assets.length + 1, name);
      github.uploads.set(name, data);
      reply(201, asset);
    } else if (route === "/feed-upload" && req.method === "POST") {
      const name = searchParams.get("name");
      assert.equal(req.headers["content-type"], "application/octet-stream");
      assert.ok(!github.feedUploads.has(name));
      if (name.startsWith("preview-")) {
        const sourceName = name.replace(/^preview-[1-9]\d*-[a-f0-9]{12}-/, "");
        assert.deepEqual(data, registry.files.get(sourceName));
        assert.equal(registry.repository, repo);
      }
      github.feedWrites.push(`upload ${name}`);
      github.feedUploads.set(name, data);
      reply(201, uploadAsset(github.feed, nextFeedAssetId++, name));
    } else if (route.startsWith("/releases/assets/")) {
      const id = Number(route.split("/").at(-1));
      const release = id >= 100 ? github.feed : github.release;
      const assets = id >= 100 ? github.feedUploads : github.uploads;
      const asset = release.assets.find((asset) => asset.id === id);
      const { name } = asset;
      if (req.method === "GET") {
        assert.equal(req.headers.accept, "application/octet-stream");
        if (release === github.release) github.downloads.push(name);
        reply(200, github.corrupt === name ? Buffer.from("different bytes") : assets.get(name));
      } else if (req.method === "DELETE") {
        assert.equal(release, github.feed);
        github.feedWrites.push(`delete ${name}`);
        release.assets = release.assets.filter((item) => item !== asset);
        assets.delete(name);
        reply(204);
      } else {
        assert.equal(req.method, "PATCH");
        assert.equal(release, github.feed);
        const next = JSON.parse(data).name;
        assert.ok(!assets.has(next));
        if (github.failSwap && name === "dev.json.pending" && next === "dev.json") return reply(503);
        github.feedWrites.push(`rename ${name} ${next}`);
        assets.set(next, assets.get(name));
        assets.delete(name);
        asset.name = next;
        reply(200, asset);
      }
    } else if (["/releases/1", "/releases/2"].includes(route) && req.method === "PATCH") {
      const target = route.endsWith("/1") ? github.release : github.feed;
      if (target === github.release) assert.equal(new Set(github.downloads).size, github.expectedPayloadCount ?? payloadCount);
      const edit = JSON.parse(data);
      (target === github.release ? github.edits : github.feedEdits).push(edit);
      Object.assign(target, edit, { published_at: publishedAt });
      for (const asset of target.assets) {
        asset.browser_download_url = `https://github.com${githubPath.slice(6)}/releases/download/${target.tag_name}/${asset.name}`;
      }
      reply(200, target);
    } else {
      assert.fail(`Unexpected GitHub request ${req.method} ${pathname}`);
    }
  });

  const env = {
    GITEA_SERVER_URL: registryUrl,
    GITEA_REPOSITORY: repo,
    GITEA_REF: stable ? `refs/tags/${tag}` : "refs/heads/main",
    GITEA_SHA: commit,
    GITEA_RUN_NUMBER: "289",
    TAURI_BUILD_VERSION: stable ? appVersion : buildPreviewVersion,
    GITEA_PACKAGES_TOKEN: "registry-test-token",
    GH_TOKEN: "github-test-token",
  };
  return {
    artifacts, desktopDir, env, registry, github, version, tag,
    seedFeed(feeds) {
      github.feed = makeRelease(2, "tauri-update-feed", { tag_name: "tauri-update-feed", draft: false }, "feed-upload");
      for (const [name, contents] of Object.entries(feeds)) {
        github.feedUploads.set(name, Buffer.from(contents));
        uploadAsset(github.feed, nextFeedAssetId++, name);
      }
    },
    publish: () => publishTauriDesktop(artifacts, { env, desktopDir, githubApi }),
  };
}

for (const stable of [false, true]) {
  test(`publishes and verifies a ${stable ? "stable release" : "main prerelease"} and safely reruns`, async (t) => {
    const { artifacts, registry, github, publish, version, tag } = await setup(t, { stable });
    const release = await publish();
    assert.equal(release.tag_name, tag);
    assert.equal(release.draft, false);
    const created = stable ? github.creation : github.feedCreation;
    assert.equal(created.target_commitish, commit);
    assert.equal(created.draft, true);
    assert.equal(created.prerelease, !stable);
    assert.equal(created.make_latest, "false");
    assert.match(release.body, /xattr -dr com\.apple\.quarantine/);
    const prefix = stable ? "" : firstPrefix;
    const download = `https://github.com/Erhao/AgentBridgeLens/releases/download/${tag}/${prefix}`;
    for (const name of ["desktop.msi", "desktop-setup.exe", "desktop.dmg", "desktop.deb", "desktop.AppImage", "SHA256SUMS", "BUILD-MANIFEST.json"]) {
      assert.ok(release.body.includes(`(${download}${name})`), name);
    }
    assert.equal(github.feed.name, "Desktop app · Preview");
    assert.equal(github.feed.prerelease, true);
    assert.equal(github.feed.make_latest, "false");
    if (!stable) {
      assert.equal(github.release, undefined);
      assert.equal(github.ref, null);
      assert.match(github.feed.body, /first stable desktop release is pending/);
      assert.equal(github.feedUploads.has("stable.json"), false);
    } else assert.ok(github.feed.body.includes(`/releases/tag/${tag}`));
    for (const name of stable ? ["dev.json", "stable.json"] : ["dev.json"]) {
      const feed = JSON.parse(github.feedUploads.get(name));
      assert.equal(feed.version, stable ? appVersion : buildPreviewVersion);
      assert.equal(feed.gitea_run, "289");
      assert.equal(feed.pub_date, new Date(publishedAt).toISOString());
      assert.deepEqual(feed.platforms, Object.fromEntries(Object.entries({ ...signedTargets, "windows-x86_64-msi": "desktop.msi" })
        .map(([target, name]) => [target, { url: download + name, signature: signatureContent(name) }])));
    }

    const manifest = await readFile(join(artifacts, "BUILD-MANIFEST.json"));
    assert.deepEqual(JSON.parse(manifest), {
      package: "agentbridgelens-tauri",
      version,
      appVersion,
      buildVersion: stable ? appVersion : buildPreviewVersion,
      source: { repository: repo, commit },
      files: files.slice().sort().map((name) => {
        const data = registry.files.get(name);
        return { name, bytes: data.length, sha256: digest(data) };
      }),
    });
    const expectedSums = [...files, "BUILD-MANIFEST.json"].slice().sort()
      .map((name) => `${digest(registry.files.get(name))}  ${name}`);
    assert.deepEqual(registry.files.get("SHA256SUMS").toString().trimEnd().split("\n").sort(), expectedSums.sort());
    for (const [name, data] of registry.files) {
      assert.deepEqual((stable ? github.uploads : github.feedUploads).get(prefix + name), data);
    }
    const edits = github.feedEdits.length;

    const feedWrites = github.feedWrites.length;
    await publish();
    assert.equal(github.feedWrites.length, feedWrites);
    assert.equal(registry.links, 1);
    assert.equal(github.edits.length, stable ? 1 : 0);
    assert.equal(github.feedEdits.length, edits);
    assert.equal(registry.downloads.length, 2 * payloadCount);
    if (stable) assert.equal(github.downloads.length, 2 * payloadCount);
  });
}

test("rejects missing, empty, unsafe or non-regular installers before contacting either service", async (t) => {
  const { artifacts, publish, registry, github } = await setup(t);
  const dmg = join(artifacts, "desktop.dmg");
  await rm(dmg);
  await assert.rejects(publish, /Missing installers or updater artifacts: \.dmg/);
  await writeFile(dmg, "");
  await assert.rejects(publish, /Empty installer: desktop\.dmg/);
  await rm(dmg);
  const unsafe = join(artifacts, "desktop build.dmg");
  await writeFile(unsafe, "unsafe filename");
  await assert.rejects(publish, /Unsafe installer filename/);
  await rm(unsafe);
  await symlink(join(artifacts, "desktop.msi"), dmg);
  await assert.rejects(publish, /Installer must be a regular file: desktop\.dmg/);
  assert.deepEqual(registry.requests, []);
  assert.deepEqual(github.requests, []);
});

test("validates repository, tokens, URL, commit and source version before publishing", async (t) => {
  const { desktopDir, env, publish, registry } = await setup(t);
  for (const [name, badValue] of Object.entries({
    GITEA_SERVER_URL: "http://user:secret@example.com/",
    GITEA_REPOSITORY: "../repo",
    GITEA_PACKAGES_TOKEN: "",
    GH_TOKEN: " ",
    GH_RELEASE_REPOSITORY: "bad",
    GITEA_SHA: commit.slice(0, 12),
    TAURI_BUILD_VERSION: "1.2.3-dev.01",
  })) {
    const original = env[name];
    env[name] = badValue;
    await assert.rejects(publish, new RegExp(name));
    if (original === undefined) delete env[name];
    else env[name] = original;
  }
  await assert.rejects(releaseVersion({ ref: "refs/tags/tauri-v9.9.9", sha: commit, desktopDir }), /tauri-v1\.2\.3/);
  await assert.rejects(releaseVersion({ ref: "refs/heads/feature", sha: commit, desktopDir }), /refs\/heads\/main/);
  await writeFile(join(desktopDir, "tauri.conf.json"), '{"version":"1.2.4"}');
  await assert.rejects(publish, /matching X\.Y\.Z versions/);
  assert.deepEqual(registry.requests, []);
});

test("refuses Gitea redirects", async (t) => {
  const { registry, github, publish } = await setup(t);
  registry.redirect = true;
  await assert.rejects(publish, /Gitea PUT refused redirect/);
  assert.deepEqual(github.requests, []);
});

test("refuses to overwrite an existing registry installer and never starts GitHub delivery", async (t) => {
  const { registry, github, publish } = await setup(t);
  const original = Buffer.from("different file");
  registry.files.set("AgentBridgeLens.app.tar.gz", original);
  await assert.rejects(publish, /Immutable Gitea package conflict.*AgentBridgeLens\.app\.tar\.gz/);
  assert.deepEqual(registry.files, new Map([["AgentBridgeLens.app.tar.gz", original]]));
  assert.deepEqual(github.requests, []);
});

test("refuses delivery when the GitHub tag points to a different commit", async (t) => {
  const { github, publish } = await setup(t, { stable: true });
  github.ref = { object: { type: "commit", sha: "a".repeat(40) } };
  await assert.rejects(publish, /GitHub tag .* points to a different commit/);
  assert.equal(github.requests.length, 1);
  assert.equal(github.uploads.size, 0);
});

test("retains an unpublished draft on a bad download and resumes missing uploads on retry", async (t) => {
  const { github, publish } = await setup(t, { stable: true });
  github.corrupt = "AgentBridgeLens.app.tar.gz";
  await assert.rejects(publish, /GitHub download checksum mismatch.*AgentBridgeLens\.app\.tar\.gz/);
  assert.equal(github.release.draft, true);
  assert.equal(github.uploads.size, 1);
  await assert.rejects(publish, /Immutable GitHub asset conflict.*AgentBridgeLens\.app\.tar\.gz/);
  assert.equal(github.uploads.size, 1);
  github.corrupt = null;
  const release = await publish();
  assert.equal(release.draft, false);
  assert.equal(github.uploads.size, payloadCount);
  assert.equal(github.edits.length, 1);
});

test("only writes the selected feeds, stages replacements, and keeps stable.json on main", async (t) => {
  for (const stable of [false, true]) {
    await t.test(stable ? "tag replaces both" : "main replaces dev", async (t) => {
      const { github, publish, seedFeed } = await setup(t, { stable });
      seedFeed({ "dev.json": oldDev, "stable.json": oldStable });
      await publish();
      const channels = stable ? ["stable.json", "dev.json"] : ["dev.json"];
      assert.deepEqual(github.feedWrites.filter((op) => !op.startsWith("upload preview-")), channels.flatMap((name) => [
        `upload ${name}.pending`, `rename ${name} ${name}.previous`, `rename ${name}.pending ${name}`, `delete ${name}.previous`,
      ]));
      assert.equal(github.feedEdits.at(-1).make_latest, "false");
      assert.equal(JSON.parse(github.feedUploads.get("dev.json")).version, stable ? appVersion : buildPreviewVersion);
      if (stable) assert.deepEqual(github.feedUploads.get("stable.json"), github.feedUploads.get("dev.json"));
      else assert.equal(github.feedUploads.get("stable.json").toString(), oldStable);
    });
  }
});

test("keeps the live feed when a staged replacement fails verification", async (t) => {
  const { github, publish, seedFeed } = await setup(t);
  seedFeed({ "dev.json": oldDev });
  github.corrupt = "dev.json.pending";
  await assert.rejects(publish, /GitHub download checksum mismatch: dev.json.pending/);
  assert.equal(github.feedUploads.get("dev.json").toString(), oldDev);
  github.corrupt = null;
  github.failSwap = true;
  await assert.rejects(publish, /HTTP 503/);
  assert.equal(github.feedUploads.get("dev.json").toString(), oldDev);
  github.failSwap = false;
  await publish();
  assert.equal(JSON.parse(github.feedUploads.get("dev.json")).version, buildPreviewVersion);
  assert.equal(github.feedUploads.has("dev.json.pending"), false);
});

test("migrates the existing feed in place and keeps two verified previews across failures and stale retries", async (t) => {
  const { env, github, registry, publish, seedFeed } = await setup(t);
  seedFeed({ "dev.json": oldDev, "stable.json": oldStable, "operator.txt": "keep" });
  const build = (sha, run) => Object.assign(env, { GITEA_SHA: sha,
    GITEA_RUN_NUMBER: String(run), TAURI_BUILD_VERSION: `${appVersion}-dev.${run}` });
  await publish();
  const second = "preview-290-bbbbbbbbbbbb-";
  const third = "preview-291-cccccccccccc-";
  const firstBody = github.feed.body;
  const firstFeed = github.feedUploads.get("dev.json");
  build("b".repeat(40), 290);
  github.corrupt = second + "desktop.dmg";
  await assert.rejects(publish, /download checksum mismatch/);
  assert.equal(github.feed.body, firstBody);
  assert.deepEqual(github.feedUploads.get("dev.json"), firstFeed);
  github.corrupt = null;
  await publish();
  build("c".repeat(40), 291);
  await publish();
  assert.equal(github.creation, undefined);
  assert.equal(github.feedCreation, undefined);
  assert.equal(registry.batches.size, 3);
  assert.ok(registry.batches.get(previewVersion).has("SHA256SUMS"));
  for (const file of [...files, "BUILD-MANIFEST.json", "SHA256SUMS"]) {
    assert.equal(github.feedUploads.has(firstPrefix + file), false);
    assert.equal(github.feedUploads.has(second + file), true);
    assert.equal(github.feedUploads.has(third + file), true);
  }
  assert.equal(github.feedUploads.get("operator.txt").toString(), "keep");
  assert.equal(github.feedUploads.get("stable.json").toString(), oldStable);
  const currentBody = github.feed.body;
  assert.ok(currentBody.includes(third + "desktop.dmg"));
  const currentFeed = github.feedUploads.get("dev.json");
  const writes = github.feedWrites.length;
  build(commit, 289);
  await publish();
  assert.equal(github.feed.body, currentBody);
  assert.deepEqual(github.feedUploads.get("dev.json"), currentFeed);
  assert.equal(github.feedWrites.length, writes);
});

test("stable and dev alternate on the same app version without an old tag retry moving dev backward", async (t) => {
  const { env, github, publish } = await setup(t);
  await publish();
  const stable = { GITEA_REF: `refs/tags/tauri-v${appVersion}`, TAURI_BUILD_VERSION: appVersion, GITEA_RUN_NUMBER: "290", GITEA_SHA: commit };
  Object.assign(env, stable);
  await publish();
  assert.deepEqual(github.feedUploads.get("dev.json"), github.feedUploads.get("stable.json"));
  assert.ok(github.feed.body.includes(firstPrefix + "desktop.dmg"));
  assert.ok(github.feed.body.includes("/releases/tag/tauri-v1.2.3"));
  Object.assign(env, { GITEA_REF: "refs/heads/main", GITEA_SHA: "d".repeat(40),
    GITEA_RUN_NUMBER: "291", TAURI_BUILD_VERSION: `${appVersion}-dev.291` });
  await publish();
  const dev = github.feedUploads.get("dev.json");
  assert.equal(JSON.parse(dev).version, `${appVersion}-dev.291`);
  const page = github.feed.body;
  Object.assign(env, stable, { GITEA_RUN_NUMBER: "292" });
  await publish();
  assert.deepEqual(github.feedUploads.get("dev.json"), dev);
  assert.equal(JSON.parse(github.feedUploads.get("stable.json")).version, appVersion);
  assert.equal(github.feed.body, page);
});

test("rejects missing, blank, unmatched or ambiguous updater artifacts before publishing", async (t) => {
  const { artifacts, publish, registry, github } = await setup(t);
  const mac = join(artifacts, signedTargets["darwin-aarch64"]);
  const signature = mac + ".sig";
  await rm(mac);
  await assert.rejects(publish, /Missing installers or updater artifacts: .app.tar.gz/);
  await writeFile(mac, "app archive");
  await rm(signature);
  await assert.rejects(publish, /Missing or blank updater signature: AgentBridgeLens.app.tar.gz.sig/);
  await writeFile(signature, " \r\n");
  await assert.rejects(publish, /Missing or blank updater signature/);
  await writeFile(signature, "signature");
  await writeFile(join(artifacts, "orphan.msi.sig"), "signature");
  await assert.rejects(publish, /Signature has no matching artifact: orphan.msi.sig/);
  await rm(join(artifacts, "orphan.msi.sig"));
  await writeFile(join(artifacts, "other.AppImage"), "other app");
  await assert.rejects(publish, /Expected one updater artifact ending in .AppImage/);
  assert.deepEqual(registry.requests, []);
  assert.deepEqual(github.requests, []);
});

test("computes the application version from a numeric Gitea run and validates stable builds", async (t) => {
  const { desktopDir } = await setup(t);
  const main = { ref: "refs/heads/main", sha: commit, desktopDir };
  assert.equal((await releaseVersion({ ...main, runNumber: "289" })).buildVersion, buildPreviewVersion);
  for (const runNumber of ["", "0", "01", "dev.1", "-1", "1.2"]) {
    await assert.rejects(releaseVersion({ ...main, runNumber }), /GITEA_RUN_NUMBER/);
  }
  const tag = { ...main, ref: `refs/tags/tauri-v${appVersion}` };
  assert.equal((await releaseVersion(tag)).buildVersion, appVersion);
  await assert.rejects(releaseVersion({ ...tag, buildVersion: buildPreviewVersion }), /TAURI_BUILD_VERSION/);
});

test("publishes the NSIS fallback when the optional MSI signature is absent", async (t) => {
  const { artifacts, github, publish } = await setup(t);
  await rm(join(artifacts, "desktop.msi.sig"));
  github.expectedPayloadCount = payloadCount - 1;
  await publish();
  const { platforms } = JSON.parse(github.feedUploads.get("dev.json"));
  assert.deepEqual(Object.keys(platforms).sort(), Object.keys(signedTargets).sort());
  assert.equal(github.feedUploads.has(firstPrefix + "desktop.msi"), true);
  assert.equal(github.feedUploads.has(firstPrefix + "desktop.msi.sig"), false);
});
