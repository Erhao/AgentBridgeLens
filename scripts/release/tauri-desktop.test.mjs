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
const payloadCount = files.length + 3;
const publishedAt = "2026-12-01T09:00:00Z";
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
  const tag = `tauri-v${appVersion}`;
  const registry = {
    files: new Map(), version, downloads: [], requests: [], repository: null, links: 0,
  };
  const github = {
    uploads: new Map(), downloads: [], requests: [], edits: [], ref: null,
  };
  const devIndex = new Map();
  const registryUrl = await serve(t, (req, { pathname }, data, reply, res) => {
    assert.equal(req.headers.authorization, "token registry-test-token");
    registry.requests.push(`${req.method} ${pathname}`);
    if (registry.redirect) {
      res.writeHead(302, { Location: new URL(githubApi).href }).end();
    } else if (pathname === `/api/packages/xinyu/generic/agentbridgelens-tauri-dev/${env.TAURI_BUILD_VERSION}/updater.json`) {
      assert.equal(registry.repository, repo);
      assert.equal(new Set(registry.downloads).size, github.expectedPayloadCount ?? payloadCount);
      if (req.method === "PUT") {
        if (devIndex.has(env.TAURI_BUILD_VERSION)) return reply(409);
        assert.deepEqual(data, registry.files.get("updater.json"));
        devIndex.set(env.TAURI_BUILD_VERSION, data);
        reply(201);
      } else reply(200, devIndex.get(env.TAURI_BUILD_VERSION));
    } else if (pathname === `/api/v1/packages/xinyu/generic/agentbridgelens-tauri-dev/${env.TAURI_BUILD_VERSION}`) {
      reply(200, { repository: { full_name: repo } });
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
    if (route === "/git/ref/heads/desktop-updates") {
      assert.equal(github.release.draft, false);
      reply(github.indexBranch ? 200 : 404, github.indexBranch);
    } else if (route === "/git/refs" && JSON.parse(data).ref === "refs/heads/desktop-updates") {
      assert.equal(JSON.parse(data).sha, env.GITEA_SHA);
      github.indexBranch = { object: { type: "commit", sha: env.GITEA_SHA } };
      reply(201, github.indexBranch);
    } else if (route === "/contents/stable.json" && req.method === "GET") {
      assert.equal(searchParams.get("ref"), "desktop-updates");
      reply(github.indexFile ? 200 : 404, github.indexFile);
    } else if (route === "/contents/stable.json" && req.method === "PUT") {
      const body = JSON.parse(data);
      assert.equal(body.branch, "desktop-updates");
      assert.equal(body.sha, github.indexFile?.sha);
      if (github.indexWriteFails) return reply(503);
      if (github.concurrentIndex) {
        github.indexFile = github.concurrentIndex;
        delete github.concurrentIndex;
        return reply(409);
      }
      github.indexFile = { content: body.content, sha: digest(data).slice(0, 40) };
      reply(201, { content: github.indexFile });
    } else if (route === `/git/ref/tags/${tag}`) {
      reply(github.ref ? 200 : 404, github.ref);
    } else if (route === "/git/refs" && req.method === "POST") {
      assert.deepEqual(JSON.parse(data), { ref: `refs/tags/${tag}`, sha: env.GITEA_SHA });
      github.ref = { object: { type: "commit", sha: env.GITEA_SHA } };
      reply(201, github.ref);
    } else if (route === `/releases/tags/${tag}`) {
      reply(github.release && !github.release.draft ? 200 : 404, github.release);
    } else if (route === "/releases" && req.method === "GET") {
      reply(200, github.release ? [github.release] : []);
    } else if (route === "/releases" && req.method === "POST") {
      const body = JSON.parse(data);
      assert.equal(body.tag_name, tag);
      assert.equal(body.prerelease, false);
      assert.equal(registry.files.size, github.expectedPayloadCount ?? payloadCount);
      assert.equal(new Set(registry.downloads).size, github.expectedPayloadCount ?? payloadCount);
      assert.equal(registry.repository, repo);
      assert.ok(!github.release);
      github.creation = body;
      github.release = makeRelease(1, tag, body, "upload");
      reply(201, github.release);
    } else if (route === "/upload" && req.method === "POST") {
      const name = searchParams.get("name");
      assert.equal(req.headers["content-type"], "application/octet-stream");
      assert.ok(!github.uploads.has(name), `Tried to overwrite ${name}`);
      assert.deepEqual(data, registry.files.get(name));
      const asset = uploadAsset(github.release, github.release.assets.length + 1, name);
      github.uploads.set(name, data);
      reply(201, asset);
    } else if (route.startsWith("/releases/assets/") && req.method === "GET") {
      const id = Number(route.split("/").at(-1));
      const { name } = github.release.assets.find((asset) => asset.id === id);
      assert.equal(req.headers.accept, "application/octet-stream");
      github.downloads.push(name);
      reply(200, github.corrupt === name ? Buffer.from("different bytes") : github.uploads.get(name));
    } else if (route === "/releases/1" && req.method === "PATCH") {
      const target = github.release;
      assert.equal(new Set(github.downloads).size, github.expectedPayloadCount ?? payloadCount);
      const edit = JSON.parse(data);
      github.edits.push(edit);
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
    TAURI_GITEA_PUBLIC_URL: "https://gitea.example.test",
    GITEA_REPOSITORY: repo,
    GITEA_REF: stable ? `refs/tags/${tag}` : "refs/heads/main",
    GITEA_SHA: commit,
    GITEA_RUN_NUMBER: "289",
    TAURI_BUILD_VERSION: stable ? appVersion : buildPreviewVersion,
    GITEA_PACKAGES_TOKEN: "registry-test-token",
    GH_TOKEN: "github-test-token",
  };
  return {
    artifacts, desktopDir, env, registry, github, version, tag, devIndex,
    publish: () => publishTauriDesktop(artifacts, { env, desktopDir, githubApi }),
  };
}

for (const stable of [false, true]) {
  test(`verifies the Gitea archive and ${stable ? "publishes one formal release" : "announces dev only on Gitea"} on retries`, async (t) => {
    const { artifacts, env, registry, github, publish, version, tag, devIndex } = await setup(t, { stable });
    const buildVersion = stable ? appVersion : buildPreviewVersion;
    if (!stable) {
      delete env.GH_TOKEN;
      env.GH_RELEASE_REPOSITORY = "invalid-and-unused";
    }
    const release = await publish();
    const download = stable ? `https://github.com/Erhao/AgentBridgeLens/releases/download/${tag}/`
      : `https://gitea.example.test/api/packages/xinyu/generic/agentbridgelens-tauri/${version}/`;
    if (stable) {
      assert.equal(release.tag_name, tag);
      assert.equal(release.name, `Desktop MCP Bridge ${buildVersion}`);
      assert.ok(release.body.startsWith(`**${release.name}**`));
      assert.equal(release.draft, false);
      assert.equal(release.prerelease, false);
      assert.equal(release.make_latest, "false");
      assert.equal(github.creation.target_commitish, commit);
      assert.equal(github.creation.draft, true);
      assert.deepEqual(JSON.parse(Buffer.from(github.indexFile.content, "base64")), { version: buildVersion });
      assert.match(release.body, /xattr -dr com\.apple\.quarantine/);
      for (const name of ["desktop.msi", "desktop-setup.exe", "desktop.dmg", "desktop.deb", "desktop.AppImage", "SHA256SUMS", "BUILD-MANIFEST.json"]) {
        assert.ok(release.body.includes(`(${download}${name})`), name);
      }
      assert.equal(devIndex.size, 0);
      assert.deepEqual(github.uploads, registry.files);
    } else {
      assert.equal(release, undefined);
      assert.deepEqual(devIndex.get(buildVersion), registry.files.get("updater.json"));
      assert.deepEqual(github.requests, []);
    }
    const feed = JSON.parse(registry.files.get("updater.json"));
    assert.equal(feed.version, buildVersion);
    assert.deepEqual(feed.platforms, Object.fromEntries(Object.entries({ ...signedTargets, "windows-x86_64-msi": "desktop.msi" })
      .map(([target, name]) => [target, { url: download + name, signature: signatureContent(name) }])));
    const manifest = JSON.parse(await readFile(join(artifacts, "BUILD-MANIFEST.json")));
    assert.deepEqual(manifest, {
      package: "agentbridgelens-tauri", version, appVersion, buildVersion,
      source: { repository: repo, commit },
      files: [...files.slice().sort(), "updater.json"].map((name) => {
        const data = registry.files.get(name);
        return { name, bytes: data.length, sha256: digest(data) };
      }),
    });
    const expectedSums = [...files, "updater.json", "BUILD-MANIFEST.json"].map((name) => `${digest(registry.files.get(name))}  ${name}`).sort();
    assert.deepEqual(registry.files.get("SHA256SUMS").toString().trimEnd().split("\n").sort(), expectedSums);
    await publish();
    assert.equal(registry.links, 1);
    assert.equal(registry.downloads.length, 2 * payloadCount);
    if (stable) {
      assert.equal(github.edits.length, 1);
      assert.equal(github.downloads.length, 2 * payloadCount);
    } else assert.deepEqual(github.requests, []);
  });
}

test("advances older stable pointers and preserves a newer concurrent publication on retry", async (t) => {
  const { github, publish } = await setup(t, { stable: true });
  const file = (version) => ({ sha: digest(version).slice(0, 40), content: Buffer.from(JSON.stringify({ version })).toString("base64") });
  github.indexFile = file("1.2.2");
  await publish();
  assert.deepEqual(JSON.parse(Buffer.from(github.indexFile.content, "base64")), { version: appVersion });
  github.indexFile = file("1.2.2");
  github.concurrentIndex = file("1.10.0");
  await publish();
  assert.deepEqual(github.indexFile, file("1.10.0"));
});

test("repairs the stable index after a failed write following publication", async (t) => {
  const { github, publish } = await setup(t, { stable: true });
  github.indexWriteFails = true;
  await assert.rejects(publish, /stable\.json failed \(HTTP 503\)/);
  assert.equal(github.release.draft, false);
  assert.equal(github.indexFile, undefined);
  const uploaded = github.release.assets.map(asset => asset.id);
  github.indexWriteFails = false;
  const release = await publish();
  assert.deepEqual(release.assets.map(asset => asset.id), uploaded);
  assert.deepEqual(JSON.parse(Buffer.from(github.indexFile.content, "base64")), { version: appVersion });
});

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
    TAURI_GITEA_PUBLIC_URL: "http://insecure.test",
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

test("stable delivery validates GitHub configuration before contacting Gitea", async (t) => {
  const { env, publish, registry } = await setup(t, { stable: true });
  env.GH_TOKEN = "";
  await assert.rejects(publish, /GH_TOKEN/);
  env.GH_TOKEN = "test";
  env.GH_RELEASE_REPOSITORY = "bad";
  await assert.rejects(publish, /GH_RELEASE_REPOSITORY/);
  assert.deepEqual(registry.requests, []);
});

test("tag globs and manual dispatch cannot publish an RC, a build tag or a bare version", async (t) => {
  const { env, registry, github, publish } = await setup(t, { stable: true });
  for (const tag of ["tauri-v1.2.3-rc.1", "tauri-v1.2.3+build.5", "tauri-build-1.2.3-dev.289", "v1.2.3"]) {
    env.GITEA_REF = `refs/tags/${tag}`;
    await assert.rejects(publish, /Expected refs\/heads\/main or refs\/tags\/tauri-v1\.2\.3/);
  }
  assert.deepEqual(registry.requests, []);
  assert.deepEqual(github.requests, []);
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
  const { artifacts, github, registry, publish } = await setup(t);
  await rm(join(artifacts, "desktop.msi.sig"));
  github.expectedPayloadCount = payloadCount - 1;
  await publish();
  const { platforms } = JSON.parse(registry.files.get("updater.json"));
  assert.deepEqual(Object.keys(platforms).sort(), Object.keys(signedTargets).sort());
  assert.equal(registry.files.has("desktop.msi"), true);
  assert.equal(registry.files.has("desktop.msi.sig"), false);
});
