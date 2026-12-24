#!/usr/bin/env bash
# The full suite on main needs a stored signed FieldOps test build, and that build needs a passing
# full suite. Once every stored build expires neither can run. Only then, a manual run may accept the
# required ci-gate of the merged pull request behind the commit. The full suite still tests the build.
set -euo pipefail

refuse() { printf '::error::No FieldOps test build bootstrap: %s\n' "$1" >&2; exit 1; }
repo=${1:?repository}
commit=${2:?commit}
[[ "$commit" =~ ^[a-f0-9]{40}$ ]] || refuse 'invalid commit.'
[[ "${GITHUB_EVENT_NAME:-}" == workflow_dispatch && "${GITHUB_REF:-}" == refs/heads/main ]] ||
  refuse 'it needs a manual run on main.'

# Look at the same runs the smoke job selects its build from.
runs=$(gh api "repos/$repo/actions/workflows/fieldops-android-ci.yml/runs?branch=main&status=success&per_page=20" \
  --jq '.workflow_runs[].id') || refuse 'could not read earlier builds.'
for run in $runs; do
  usable=$(gh api "repos/$repo/actions/runs/$run/artifacts?per_page=100" \
    --jq '[.artifacts[] | select((.name | startswith("fieldops-android-ci-")) and .expired == false)] | length') ||
    refuse 'could not read stored builds.'
  [[ "$usable" == 0 ]] || refuse "run $run still has a usable build, so the full suite can run."
done

head=$(gh api "repos/$repo/commits/$commit/pulls" \
  | jq -r --arg sha "$commit" '[.[] | select(.merged_at != null and .merge_commit_sha == $sha and .base.ref == "main")]
      | if length == 1 then .[0].head.sha else empty end') || refuse 'could not read the merged pull request.'
[[ "$head" =~ ^[a-f0-9]{40}$ ]] || refuse 'the commit is not exactly one pull request merged to main.'

gh api "repos/$repo/commits/$head/check-runs?check_name=ci-gate&filter=latest&per_page=100" \
  | jq -e --arg sha "$head" '[.check_runs[] | select(.name == "ci-gate" and .head_sha == $sha and .app.slug == "github-actions")]
      | length > 0 and (max_by(.id) | .status == "completed" and .conclusion == "success")' >/dev/null ||
  refuse 'the merged pull request has no passing ci-gate.'
printf 'No stored FieldOps test build. Accepted ci-gate of the merged pull request head %s.\n' "$head"
