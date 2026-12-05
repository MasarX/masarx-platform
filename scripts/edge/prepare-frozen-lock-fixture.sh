#!/usr/bin/env bash
set -euo pipefail

# Match the esbuild service version required by the pinned Linux x64 Deno.
version=0.25.5
sha512=ba18fc376a1b29313aa5267e68c51baaafb59d7c4d8d92088c28c62dfb16bd5a72ee028238beabb18d4c85187dccbb54b4023bbe980b30ae83c633bc426f6527
archive_dir=${RUNNER_TEMP:-}
if [[ -z $archive_dir ]]; then archive_dir=$(mktemp -d); fi
archive="$archive_dir/edge-lock-esbuild.tgz"
registry=$(npm config get registry)
curl --fail --silent --show-error --proto '=https' --max-time 30 \
  "${registry%/}/@esbuild/linux-x64/-/linux-x64-$version.tgz" --output "$archive"
printf '%s  %s\n' "$sha512" "$archive" | sha512sum --check >&2
if [[ -n ${GITHUB_ENV:-} ]]; then
  printf 'EDGE_LOCK_ESBUILD_ARCHIVE=%s\n' "$archive" >> "$GITHUB_ENV"
else
  printf 'export EDGE_LOCK_ESBUILD_ARCHIVE=%q\n' "$archive"
fi
