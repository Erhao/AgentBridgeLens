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
const files = ["desktop.msi", "desktop.exe", "desktop.dmg", "desktop.deb", "desktop.AppImage"];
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
    ...files.map((file) => writeFile(join(artifacts, file), `fixture contents for ${file}\n`)),
  ]);

  const version = stable ? appVersion : previewVersion;
  const tag = stable ? `tauri-v${version}` : `tauri-build-${version}`;
  const registry = { files: new Map(), downloads: [], requests: [], repository: null, links: 0 };
  const github = { uploads: new Map(), downloads: [], requests: [], edits: [], ref: null };
  const registryUrl = await serve(t, (req, { pathname }, data, reply, res) => {
    assert.equal(req.headers.authorization, "token registry-test-token");
    registry.requests.push(`${req.method} ${pathname}`);
    if (registry.redirect) {
      res.writeHead(302, { Location: new URL(githubApi).href }).end();
    } else if (pathname === packageApi + version && req.method === "GET") {
      reply(200, { repository: registry.repository && { full_name: registry.repository } });
    } else if (pathname === packageApi + "-/link/AgentBridgeLens" && req.method === "POST") {
      registry.links++;
      registry.repository = repo;
      reply(201);
    } else if (pathname.startsWith(`${packagePath}${version}/`)) {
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

  const githubApi = await serve(t, (req, { pathname, searchParams }, data, reply) => {
    assert.equal(req.headers.authorization, "Bearer github-test-token");
    github.requests.push(`${req.method} ${pathname}`);
    const route = pathname.slice(githubPath.length);
    assert.ok(pathname.startsWith(githubPath));
    if (route === `/git/ref/tags/${tag}`) {
      reply(github.ref ? 200 : 404, github.ref);
    } else if (route === "/git/refs" && req.method === "POST") {
      assert.deepEqual(JSON.parse(data), { ref: `refs/tags/${tag}`, sha: commit });
      github.ref = { object: { type: "commit", sha: commit } };
      reply(201, github.ref);
    } else if (route === `/releases/tags/${tag}`) {
      reply(github.release && !github.release.draft ? 200 : 404, github.release);
    } else if (route === "/releases" && req.method === "GET") {
      reply(200, github.release ? [github.release] : []);
    } else if (route === "/releases" && req.method === "POST") {
      assert.equal(registry.files.size, 7);
      assert.equal(registry.downloads.length, 7);
      assert.equal(registry.repository, repo);
      assert.ok(!github.release);
      github.creation = JSON.parse(data);
      github.release = {
        id: 1, tag_name: tag, draft: true, assets: [],
        upload_url: `${githubApi}${githubPath}/upload{?name,label}`,
        html_url: `https://github.com${githubPath.slice(6)}/releases/tag/${tag}`,
      };
      reply(201, github.release);
    } else if (route === "/upload" && req.method === "POST") {
      const name = searchParams.get("name");
      assert.equal(req.headers["content-type"], "application/octet-stream");
      assert.ok(!github.uploads.has(name), `Tried to overwrite ${name}`);
      assert.deepEqual(data, registry.files.get(name));
      const asset = { id: github.release.assets.length + 1, name };
      github.release.assets.push(asset);
      github.uploads.set(name, data);
      reply(201, asset);
    } else if (route.startsWith("/releases/assets/") && req.method === "GET") {
      assert.equal(req.headers.accept, "application/octet-stream");
      const { name } = github.release.assets.find(({ id }) => route.endsWith(`/${id}`));
      github.downloads.push(name);
      reply(200, github.corrupt === name ? Buffer.from("different bytes") : github.uploads.get(name));
    } else if (route === "/releases/1" && req.method === "PATCH") {
      assert.equal(new Set(github.downloads).size, 7);
      const edit = JSON.parse(data);
      github.edits.push(edit);
      Object.assign(github.release, edit);
      reply(200, github.release);
    } else {
      assert.fail(`Unexpected GitHub request ${req.method} ${pathname}`);
    }
  });

  const env = {
    GITEA_SERVER_URL: registryUrl,
    GITEA_REPOSITORY: repo,
    GITEA_REF: stable ? `refs/tags/${tag}` : "refs/heads/main",
    GITEA_SHA: commit,
    GITEA_PACKAGES_TOKEN: "registry-test-token",
    GH_TOKEN: "github-test-token",
  };
  return {
    artifacts, desktopDir, env, registry, github, version, tag,
    publish: () => publishTauriDesktop(artifacts, { env, desktopDir, githubApi }),
  };
}

for (const stable of [false, true]) {
  test(`publishes and verifies a ${stable ? "stable release" : "main prerelease"} and safely reruns`, async (t) => {
    const { artifacts, registry, github, publish, version, tag } = await setup(t, { stable });
    const release = await publish();
    assert.equal(release.tag_name, tag);
    assert.equal(release.draft, false);
    assert.equal(github.creation.target_commitish, commit);
    assert.equal(github.creation.draft, true);
    assert.equal(github.creation.prerelease, !stable);
    assert.equal(github.creation.make_latest, "false");
    assert.deepEqual(github.edits, [{ draft: false, prerelease: !stable, make_latest: "false" }]);

    const manifest = await readFile(join(artifacts, "BUILD-MANIFEST.json"));
    assert.deepEqual(JSON.parse(manifest), {
      package: "agentbridgelens-tauri",
      version,
      appVersion,
      source: { repository: repo, commit },
      files: files.slice().sort().map((name) => {
        const data = registry.files.get(name);
        return { name, bytes: data.length, sha256: digest(data) };
      }),
    });
    const expectedSums = [...files, "BUILD-MANIFEST.json"].slice().sort()
      .map((name) => `${digest(registry.files.get(name))}  ${name}`);
    assert.deepEqual(registry.files.get("SHA256SUMS").toString().trimEnd().split("\n").sort(), expectedSums.sort());
    assert.deepEqual(registry.files, github.uploads);

    await publish();
    assert.equal(registry.links, 1);
    assert.equal(github.edits.length, 1);
    assert.equal(registry.downloads.length, 14);
    assert.equal(github.downloads.length, 14);
  });
}

test("rejects missing, empty, unsafe or non-regular installers before contacting either service", async (t) => {
  const { artifacts, publish, registry, github } = await setup(t);
  const dmg = join(artifacts, "desktop.dmg");
  await rm(dmg);
  await assert.rejects(publish, /Missing installers: \.dmg/);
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
  registry.files.set("desktop.AppImage", original);
  await assert.rejects(publish, /Immutable Gitea package conflict.*desktop\.AppImage/);
  assert.deepEqual(registry.files, new Map([["desktop.AppImage", original]]));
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
  const { github, publish } = await setup(t);
  github.corrupt = "desktop.AppImage";
  await assert.rejects(publish, /GitHub download checksum mismatch.*desktop\.AppImage/);
  assert.equal(github.release.draft, true);
  assert.equal(github.uploads.size, 1);
  await assert.rejects(publish, /Immutable GitHub asset conflict.*desktop\.AppImage/);
  assert.equal(github.uploads.size, 1);
  github.corrupt = null;
  const release = await publish();
  assert.equal(release.draft, false);
  assert.equal(github.uploads.size, 7);
  assert.equal(github.edits.length, 1);
});
