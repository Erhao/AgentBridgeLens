#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/../.."
version=$(node -p 'require("./package.json").packageManager.split("@")[1].split("+")[0]')
if ! command -v pnpm >/dev/null || [[ $(pnpm --version) != "$version" ]]; then
  # Use a cached copy when available. A runner can lose its registry connection
  # before TLS negotiation, especially while several platform builds download.
  npm install --global --prefer-offline --fetch-retries=5 \
    --fetch-retry-mintimeout=2000 --fetch-retry-maxtimeout=20000 "pnpm@$version"
fi
[[ $(pnpm --version) == "$version" ]]
