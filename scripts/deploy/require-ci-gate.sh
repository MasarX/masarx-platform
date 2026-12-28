#!/usr/bin/env bash
set -euo pipefail

if [[ $# -lt 3 || ! $1 =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ || ! $2 =~ ^[a-f0-9]{40}$ ]]; then
  printf '%s\n' 'Usage: require-ci-gate.sh <repo> <sha> <gh command...>' >&2
  exit 1
fi
repo=$1
sha=$2
shift 2
gh_cli=("$@")

suites() {
  "${gh_cli[@]}" api --paginate --slurp "repos/$repo/actions/workflows/$1/runs?head_sha=$sha&per_page=100" \
    | jq -c --arg sha "$sha" '[.[].workflow_runs[]
      | select(.head_sha == $sha and (.check_suite_id | type == "number"))
      | select((.event | IN("push", "schedule", "workflow_dispatch")) and .head_branch == "main")
      | .check_suite_id]'
}

# Pull request CI skips jobs and can use a workflow changed by the PR, so only runs on main count.
if ! main_suites="$(suites main.yml)" || ! scan_suites="$(suites scheduled-security-health.yml)" ||
   ! checks="$("${gh_cli[@]}" api --paginate --slurp \
  "repos/$repo/commits/$sha/check-runs?filter=all&per_page=100")"; then
  printf '%s\n' 'Could not read CI check evidence for the release commit.' >&2
  exit 1
fi

if ! jq -e --arg sha "$sha" --argjson main "$main_suites" --argjson scan "$scan_suites" '
  # A skipped check belongs to a lane that does not run the suite. It is not evidence either way.
  def evidence($name; $suites):
    [ .[].check_runs[]
      | select(.name == $name and .head_sha == $sha and .app.slug == "github-actions" and .conclusion != "skipped")
      | select(.check_suite.id as $suite | $suites | index($suite)) ];
  def latest_passed: max_by(.id) | .status == "completed" and .conclusion == "success";
  evidence("code-scanning-gate"; $scan) as $scanned
  | (evidence("main-gate"; $main) | latest_passed) and ($scanned | length == 0 or latest_passed)
' <<< "$checks" > /dev/null; then
  printf '%s\n' 'Release requires a successful latest main-gate on the exact SHA, and a successful latest code-scanning-gate when present.' >&2
  exit 1
fi
