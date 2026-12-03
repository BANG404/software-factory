#!/usr/bin/env bash
set -euo pipefail

gitleaks_bin=${GITLEAKS_BIN:-}
if [[ -z "$gitleaks_bin" ]]; then
  scratch=$(mktemp -d)
  trap 'rm -rf -- "$scratch"' EXIT
  archive=gitleaks_8.30.1_linux_x64.tar.gz
  curl --fail --silent --show-error --location \
    "https://github.com/gitleaks/gitleaks/releases/download/v8.30.1/$archive" --output "$scratch/$archive"
  (
    cd "$scratch"
    printf '%s  %s\n' 551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb "$archive" | sha256sum --check
    tar -xzf "$archive" gitleaks
  )
  gitleaks_bin="$scratch/gitleaks"
fi

"$gitleaks_bin" git --redact=100 --no-banner .
