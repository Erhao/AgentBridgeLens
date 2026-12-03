import { execFileSync } from "node:child_process";
import { analyzeCommits as analyze } from "@semantic-release/commit-analyzer";
import { generateNotes as notes } from "@semantic-release/release-notes-generator";

// Shared inputs can change during an explicitly scoped native/Bridge release.
export const releaseRules = [
  "bridge", "desktop", "tauri", "macos", "windows", "linux", "protocol", "runtime", "platforms",
].map(scope => ({scope, release:false}));

function extensionContext(context) {
  const end = context.nextRelease?.gitHead ?? "HEAD";
  const from = context.lastRelease?.gitHead;
  const hashes = execFileSync("git", [
    "log", "--format=%H", from ? `${from}..${end}` : end, "--",
    "packages/extension", "packages/protocol", "scripts/update",
    "scripts/release/extension.mjs", "scripts/release/updater-package.mjs",
    "package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "tsconfig.base.json", ".npmrc",
  ], { cwd: context.cwd, encoding: "utf8" });
  const changed = new Set(hashes.trim().split("\n"));
  return { ...context, commits: context.commits.filter(({ hash }) => changed.has(hash)) };
}

export function analyzeCommits(config, context) {
  return analyze({ ...config, releaseRules }, extensionContext(context));
}

export function generateNotes(config, context) {
  return notes(config, extensionContext(context));
}
