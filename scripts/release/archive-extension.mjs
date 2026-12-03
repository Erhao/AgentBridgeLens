import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { validateVersion } from "./extension.mjs";
import { publishGitea } from "./gitea-generic.mjs";

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");

// Runs after the versioned ZIP is prepared and before semantic-release tags it.
export async function prepare(_config, { cwd, env, nextRelease }) {
  const version = validateVersion(nextRelease.version);
  const commit = env.GITEA_SHA;
  if (env.GITEA_REF !== "refs/heads/main" || !/^[a-f0-9]{40}$/.test(commit ?? "") ||
      commit !== nextRelease.gitHead || nextRelease.gitTag !== `extension-v${version}`) {
    throw new Error("The extension release must match the Gitea main commit and version.");
  }
  const output = join(cwd, "release");
  const packageName = "agentbridgelens-extension";
  const payloads = new Map();
  for (const name of [`${packageName}-${version}.zip`, "agentbridgelens-updater.zip"]) {
    const bytes = await readFile(join(output, name));
    const checksum = await readFile(join(output, name + ".sha256"));
    if (!bytes.length || checksum.toString() !== `${hash(bytes)}  ${name}\n`) {
      throw new Error(`Extension release checksum mismatch: ${name}`);
    }
    payloads.set(name, bytes);
    payloads.set(name + ".sha256", checksum);
  }
  const manifest = {
    package: packageName, version, source: { repository: env.GITEA_REPOSITORY, commit },
    files: [...payloads].map(([name, bytes]) => ({ name, bytes: bytes.length, sha256: hash(bytes) })),
  };
  payloads.set("BUILD-MANIFEST.json", Buffer.from(JSON.stringify(manifest, null, 2) + "\n"));
  payloads.set("SHA256SUMS", Buffer.from([...payloads].map(([name, bytes]) => `${hash(bytes)}  ${name}\n`).join("")));
  for (const name of ["BUILD-MANIFEST.json", "SHA256SUMS"]) await writeFile(join(output, name), payloads.get(name));
  await publishGitea({ serverUrl: env.GITEA_SERVER_URL, repository: env.GITEA_REPOSITORY, packageName,
    version, token: env.GITEA_PACKAGES_TOKEN, payloads });
}
