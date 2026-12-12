#!/usr/bin/env bash
set -euo pipefail
umask 077

cd -- "$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)"
suite="$PWD/scripts/ci/nightly-suites.sh"
hosted=0
docker_host="unix:///run/user/$(id -u)/docker.sock"
expected_sha=
workflow_sha=
topic_ref=
if [[ $# -ne 0 ]]; then
  shopt -u nocasematch
  if [[ $# -ne 1 || ( $1 != --hosted-extended && $1 != --hosted-topic ) || ${GITHUB_ACTIONS:-} != true ||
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
  if [[ $1 == --hosted-topic ]]; then
    [[ $GITHUB_REF == refs/heads/main && ${GITHUB_EVENT_NAME:-} == workflow_dispatch ]]
    [[ ${NIGHTLY_TOPIC_REF:-} == refs/heads/?* && $NIGHTLY_TOPIC_REF != refs/heads/main ]]
    [[ ${NIGHTLY_DISPATCH_SHA:-} =~ ^[0-9a-f]{40}$ && $(git rev-parse HEAD) == "$GITHUB_SHA" ]]
    cd ../candidate
    expected_sha=$NIGHTLY_DISPATCH_SHA
    workflow_sha=$GITHUB_SHA
    topic_ref=$NIGHTLY_TOPIC_REF
    [[ $(git rev-parse HEAD) == "$expected_sha" ]]
  fi
fi
job=$(mktemp -d "$PWD/.nightly-XXXXXXXX")
mkdir -p "$job/home" "$job/tmp" "$job/cache" "$job/config" "$job/data" "$job/npm/bin"
exec env -i PATH="$job/npm/bin:$PATH" LANG="${LANG:-C.UTF-8}" TZ=UTC HOME="$job/home" \
  TMPDIR="$job/tmp" XDG_CACHE_HOME="$job/cache" XDG_CONFIG_HOME="$job/config" XDG_DATA_HOME="$job/data" \
  NPM_CONFIG_CACHE="$job/cache/npm" NPM_CONFIG_PREFIX="$job/npm" PLAYWRIGHT_BROWSERS_PATH="$job/cache/playwright" \
  GIT_TERMINAL_PROMPT=0 GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null \
  DOCKER_HOST="$docker_host" NIGHTLY_JOB="$job" NIGHTLY_HOSTED_EXTENDED="$hosted" NIGHTLY_EXPECTED_SHA="$expected_sha" \
  NIGHTLY_WORKFLOW_SHA="$workflow_sha" NIGHTLY_TOPIC_REF="$topic_ref" \
  bash --noprofile --norc "$suite"
