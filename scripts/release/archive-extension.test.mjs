import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { prepare } from "./archive-extension.mjs";

test("archives the exact extension release files and blocks delivery on identity or checksum conflicts", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "abl-archive-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const output = join(cwd, "release");
  await mkdir(output);
  const version = "1.2.3", commit = "a".repeat(40), repository = "owner/repo";
  const extension = `agentbridgelens-extension-${version}.zip`;
  const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
  for (const name of [extension, "agentbridgelens-updater.zip"]) {
    await writeFile(join(output, name), name);
    await writeFile(join(output, name + ".sha256"), `${hash(name)}  ${name}\n`);
  }
  const files = new Map();
  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== "token fixture") return res.writeHead(401).end();
    if (req.url === `/api/v1/packages/owner/generic/agentbridgelens-extension/${version}`)
      return res.end(JSON.stringify({ repository: { full_name: repository } }));
    const prefix = `/api/packages/owner/generic/agentbridgelens-extension/${version}/`;
    if (!req.url.startsWith(prefix)) return res.writeHead(404).end();
    const name = req.url.slice(prefix.length);
    if (req.method === "GET") return res.end(files.get(name));
    if (files.has(name)) return res.writeHead(409).end();
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    files.set(name, Buffer.concat(chunks));
    res.writeHead(201).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const env = { GITEA_REF: "refs/heads/main", GITEA_SHA: commit, GITEA_REPOSITORY: repository,
    GITEA_SERVER_URL: `http://127.0.0.1:${server.address().port}`, GITEA_PACKAGES_TOKEN: "fixture" };
  const nextRelease = { version, gitHead: commit, gitTag: `extension-v${version}` };
  const archive = () => prepare({}, { cwd, env, nextRelease });
  await assert.rejects(prepare({}, { cwd, env, nextRelease: { ...nextRelease, gitHead: "b".repeat(40) } }), /main commit/);
  assert.equal(files.size, 0);
  await archive();
  await archive();
  assert.equal(files.size, 6);
  for (const [name, bytes] of files) assert.deepEqual(bytes, await readFile(join(output, name)));
  assert.deepEqual(JSON.parse(files.get("BUILD-MANIFEST.json")).source, { repository, commit });
  assert.ok(files.get("SHA256SUMS").toString().includes(hash(files.get("BUILD-MANIFEST.json"))));
  files.set(extension, Buffer.from("different registry build"));
  await assert.rejects(archive, /Immutable Gitea package conflict/);
  await writeFile(join(output, extension + ".sha256"), "wrong checksum");
  await assert.rejects(archive, /Extension release checksum mismatch/);
});
