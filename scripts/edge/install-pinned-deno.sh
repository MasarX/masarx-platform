#!/usr/bin/env bash
set -euo pipefail

sha256=394f07f4da2bebe6ce6f1e7ce0fa16429b29b08c35e3fac3fe25972676dff4b2
if [[ "${1:-}" == '--print-sha256' ]]; then
  printf '%s\n' "$sha256"
  exit 0
fi

mkdir -p "$RUNNER_TEMP/edge-tools"
archive="$RUNNER_TEMP/deno.zip"
verify_archive() {
  printf '%s  %s\n' "$sha256" "$archive" | sha256sum --check
}

if [[ -L "$archive" || ! -f "$archive" ]] || ! verify_archive; then
  rm -f -- "$archive"
  curl --fail --silent --show-error --location https://github.com/denoland/deno/releases/download/v2.9.6/deno-x86_64-unknown-linux-gnu.zip --output "$archive"
  verify_archive
fi
unzip -q "$archive" deno -d "$RUNNER_TEMP/edge-tools"
printf '%s\n' "$RUNNER_TEMP/edge-tools" >> "$GITHUB_PATH"
