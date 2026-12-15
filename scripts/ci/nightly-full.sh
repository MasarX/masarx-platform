#!/usr/bin/env bash
set -euo pipefail
umask 077

cd -- "$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)"
hosted=0
extended_shard=all
docker_host="unix:///run/user/$(id -u)/docker.sock"
expected_sha=
if [[ $# -ne 0 ]]; then
  shopt -u nocasematch
  if [[ $# -eq 1 && $1 == --hosted-extended ]]; then
    extended_shard=all
  elif [[ $# -eq 1 && $1 == --hosted-extended=* ]]; then
    extended_shard=${1#--hosted-extended=}
    case "$extended_shard" in
      console|portal-a11y-shared|fieldops-console-v2) ;;
      *)
        echo "Extended tests received an unknown shard: $extended_shard" >&2
        exit 1
        ;;
    esac
  else
    echo 'Extended tests require a commit-bound GitHub-hosted branch run.' >&2
    exit 1
  fi
  if [[ ${GITHUB_ACTIONS:-} != true ||
        ${RUNNER_ENVIRONMENT:-} != github-hosted || ${GITHUB_REF:-} != refs/heads/?* ||
        ! ${GITHUB_SHA:-} =~ ^[0-9a-f]{40}$ ]]; then
    echo 'Extended tests require a commit-bound GitHub-hosted branch run.' >&2
    exit 1
  fi
  if [[ $GITHUB_REF != refs/heads/main ]] &&
     [[ ${GITHUB_EVENT_NAME:-} != workflow_dispatch || ${NIGHTLY_DISPATCH_SHA:-} != "$GITHUB_SHA" ]]; then
    echo 'Extended tests off main require a manual dispatch pinned to the branch commit.' >&2
    exit 1
  fi
  hosted=1
  docker_host=unix:///var/run/docker.sock
  expected_sha=$GITHUB_SHA
fi
job=$(mktemp -d "$PWD/.nightly-XXXXXXXX")
mkdir -p "$job/home" "$job/tmp" "$job/cache" "$job/config" "$job/data" "$job/npm/bin"
workspace_cached=${NIGHTLY_WORKSPACE_CACHED:-0}
browsers_path="$job/cache/playwright"
if [[ $hosted == 1 && $workspace_cached == 1 && -n ${PLAYWRIGHT_BROWSERS_PATH:-} && -d ${PLAYWRIGHT_BROWSERS_PATH:-} ]]; then
  browsers_path=$PLAYWRIGHT_BROWSERS_PATH
fi
exec env -i PATH="$job/npm/bin:$PATH" LANG="${LANG:-C.UTF-8}" TZ=UTC HOME="$job/home" \
  TMPDIR="$job/tmp" XDG_CACHE_HOME="$job/cache" XDG_CONFIG_HOME="$job/config" XDG_DATA_HOME="$job/data" \
  NPM_CONFIG_CACHE="$job/cache/npm" NPM_CONFIG_PREFIX="$job/npm" PLAYWRIGHT_BROWSERS_PATH="$browsers_path" \
  GIT_TERMINAL_PROMPT=0 GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null \
  DOCKER_HOST="$docker_host" NIGHTLY_JOB="$job" NIGHTLY_HOSTED_EXTENDED="$hosted" \
  NIGHTLY_EXTENDED_SHARD="$extended_shard" \
  NIGHTLY_EXPECTED_SHA="$expected_sha" NIGHTLY_WORKSPACE_CACHED="$workspace_cached" \
  bash --noprofile --norc scripts/ci/nightly-suites.sh
