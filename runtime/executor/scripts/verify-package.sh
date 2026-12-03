#!/usr/bin/env bash
set -euo pipefail

root=$(git rev-parse --show-toplevel)
output=$(realpath -m "${1:-$root/artifacts}")
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
mkdir -p "$output"
cd "$root"
name=$(npm pack --json --pack-destination "$scratch" | node -pe 'JSON.parse(require("node:fs").readFileSync(0, "utf8"))[0].filename')
archive="$scratch/$name"
tar -tzf "$archive" | node scripts/check-package.mjs

npm install --prefix "$scratch/smoke" --ignore-scripts --no-audit --no-fund "$archive"
"$scratch/smoke/node_modules/.bin/issue-relay" --help | grep -F 'Usage: issue-relay'
ISSUE_RELAY_CONFIG="$root/examples/config.example.json" "$scratch/smoke/node_modules/.bin/issue-relay" status > "$scratch/status.json"
node -e 'const state = require(process.argv[1]); if (state.upstream !== "example-org/example-project") process.exit(1)' "$scratch/status.json"

cp -- "$archive" "$output/$name"
cd "$output"
sha256sum "$name" > SHA256SUMS.txt
printf '%s\n' "${GITHUB_SHA:-$(git -C "$root" rev-parse HEAD)}" > SOURCE_SHA.txt
