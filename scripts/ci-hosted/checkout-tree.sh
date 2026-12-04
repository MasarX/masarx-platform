#!/usr/bin/env bash
set -euo pipefail

[[ "$GITHUB_EVENT_NAME" == pull_request ]] || exit 0
mode=$1
shift
[[ $# -gt 0 ]]

guard_dir="$RUNNER_TEMP/checkout-tree"

snapshot() {
  local repo=$1 log
  git -C "$repo" rev-parse --verify HEAD || return
  log=$(git -C "$repo" rev-parse --path-format=absolute --git-path logs/HEAD) || return
  [[ -s "$log" ]] || return 1
  sha256sum < "$log"
}

case "$mode" in
  record)
    mkdir -p "$guard_dir"
    # Use the original guard even if a later step replaces the workspace copy.
    if [[ ! -f "$guard_dir/guard.sh" ]]; then cp -- "$0" "$guard_dir/guard.sh"; fi
    for directory in "$@"; do
      mkdir -p "$guard_dir/$directory"
      snapshot "$GITHUB_WORKSPACE/$directory" > "$guard_dir/$directory/checkout"
    done
    ;;
  verify)
    for directory in "$@"; do
      repo="$GITHUB_WORKSPACE/$directory"
      if ! snapshot "$repo" | cmp -s - "$guard_dir/$directory/checkout"; then
        printf '::error::Checkout HEAD or its reflog changed in %s\n' "$directory" >&2
        exit 1
      fi
      if ! git -C "$repo" -c core.fsmonitor=false diff --quiet --no-ext-diff --no-textconv HEAD -- ||
         ! git -C "$repo" -c core.fsmonitor=false diff --cached --quiet --no-ext-diff --no-textconv HEAD --; then
        printf '::error::Tracked files or the index changed in %s\n' "$directory" >&2
        exit 1
      fi
    done
    ;;
  *) exit 2 ;;
esac
