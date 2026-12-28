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

# Pull-request CI may skip jobs and can use a workflow changed by the PR.
if ! suites="$("${gh_cli[@]}" api --paginate --slurp \
  "repos/$repo/actions/workflows/public-ci.yml/runs?head_sha=$sha&per_page=100" \
  | jq -c --arg sha "$sha" '[.[].workflow_runs[]
    | select(.head_sha == $sha and (.check_suite_id | type == "number"))
    | select((.event == "merge_group" and (.head_branch // "" | startswith("gh-readonly-queue/main/")))
      or ((.event | IN("push", "schedule", "workflow_dispatch")) and .head_branch == "main"))
    | .check_suite_id]')" ||
   ! tier3_suites="$("${gh_cli[@]}" api --paginate --slurp \
  "repos/$repo/actions/workflows/nightly.yml/runs?head_sha=$sha&per_page=100" \
  | jq -c --arg sha "$sha" '[.[].workflow_runs[]
    | select(.head_sha == $sha and (.check_suite_id | type == "number"))
    | select((.event | IN("schedule", "workflow_dispatch")) and .head_branch == "main")
    | .check_suite_id]')" ||
   ! checks="$("${gh_cli[@]}" api --paginate --slurp \
  "repos/$repo/commits/$sha/check-runs?check_name=ci-gate&filter=all&per_page=100")" ||
   ! tier3_checks="$("${gh_cli[@]}" api --paginate --slurp \
  "repos/$repo/commits/$sha/check-runs?filter=all&per_page=100")"; then
  printf '%s\n' 'Could not read CI check evidence for the release commit.' >&2
  exit 1
fi

# The main delivery train is the admitted producer for continuous promotion.
# Keep the query optional for repositories that have not adopted that workflow.
main_suites='[]'
if main_suites="$(${gh_cli[@]} api --paginate --slurp \
  "repos/$repo/actions/workflows/main.yml/runs?head_sha=$sha&per_page=100" \
  | jq -c --arg sha "$sha" '[.[].workflow_runs[]
    | select(.head_sha == $sha and (.check_suite_id | type == "number"))
    | select((.event | IN("push", "workflow_dispatch")) and .head_branch == "main")
    | .check_suite_id]')"; then
  :
else
  main_suites='[]'
fi

if ! jq -se --arg sha "$sha" --argjson suites "$suites" --argjson tier3_suites "$tier3_suites" --argjson main_suites "$main_suites" '
  def evidence($names; $suites):
    .[].check_runs[]
    | select((.name as $name | $names | index($name)) != null
      and .head_sha == $sha and .app.slug == "github-actions")
    | select(.check_suite.id as $suite | $suites | index($suite));
  def latest_passed: max_by(.id) | .status == "completed" and .conclusion == "success";
  # Nightly check suites belong to the caller. nightly-gate requires the reusable CI, extended tests and code-scanning-gate.
  [ .[1] | evidence(["nightly-gate", "tier3 / nightly-gate"]; $tier3_suites) ] as $tier3
  | [ .[1] | evidence(["code-scanning-gate", "tier3 / code-scanning-gate"]; $tier3_suites) ] as $scan
  | [ .[1] | evidence(["verification", "Main delivery train / verification"]; $main_suites) ] as $main_verification
  | [ .[1] | evidence(["nightly-gate", "Main delivery train / nightly-gate", "tier3 / nightly-gate"]; $main_suites) ] as $main_nightly
  | ($main_verification + $main_nightly) as $main
  | ([ .[0] | evidence(["ci-gate"]; $suites) ] + $tier3 + $main | latest_passed)
    and ($tier3 | length == 0 or latest_passed)
    and ($scan | length == 0 or latest_passed)
    and (($main_suites | length) == 0 or ((($main_verification | length) > 0)
      and ($main_verification | latest_passed)
      and (($main_nightly | length) > 0)
      and ($main_nightly | latest_passed)))
' <<< "$checks"$'\n'"$tier3_checks" > /dev/null; then
  printf '%s\n' 'Release requires a successful ci-gate or nightly-gate from the latest qualifying check on the exact SHA, and a successful latest Tier 3 nightly-gate and code-scanning-gate when present.' >&2
  exit 1
fi
