#!/usr/bin/env bash
# Print the main.yml run that built the release bundle for a commit and deployed it to DEV.
# main.yml also runs lanes that never deploy, so a successful run alone proves nothing.
set -euo pipefail

if [[ $# -ne 2 || ! $1 =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ || ! $2 =~ ^[a-f0-9]{40}$ ]]; then
  printf '%s\n' 'Usage: select-main-release.sh <repo> <sha>' >&2
  exit 1
fi
actions="repos/$1/actions"
sha=$2
refuse() { printf '::error::%s\n' "$1" >&2; exit 1; }

runs=$(gh api --paginate --slurp "$actions/workflows/main.yml/runs?branch=main&head_sha=$sha&per_page=100" |
  jq -r --arg sha "$sha" '[.[].workflow_runs[]
    | select(.head_sha == $sha and .head_branch == "main" and (.event | IN("push", "workflow_dispatch")))]
    | sort_by(.id) | reverse[] | [.id, .status, .conclusion // "none"] | @tsv') ||
  refuse 'Could not read the main runs for the release commit.'

while IFS=$'\t' read -r run status conclusion; do
  [[ -n "$run" ]] || continue
  [[ "$run" =~ ^[1-9][0-9]*$ ]] || refuse 'Invalid main run ID.'
  jobs=$(gh api --paginate --slurp "$actions/runs/$run/jobs?per_page=100" | jq -c '[.[].jobs[]]') ||
    refuse "Could not read the jobs of main run $run."
  # The newest run that tried to deploy decides. An older success must not hide a later failure.
  jq -e 'any(.[]; .name == "database" and .conclusion != "skipped")' <<< "$jobs" > /dev/null || continue
  [[ "$status" == completed && "$conclusion" == success ]] &&
    jq -e 'def passed($name): any(.[]; .name == $name and .conclusion == "success");
      passed("main-gate") and passed("Build and attest immutable release bundle") and
      passed("database") and passed("dev-health")' <<< "$jobs" > /dev/null ||
    refuse "The newest main deploy for this commit (run $run) did not pass on DEV."
  printf 'id=%s\n' "$run"
  exit 0
done <<< "$runs"
refuse 'No main run deployed this commit to DEV.'
