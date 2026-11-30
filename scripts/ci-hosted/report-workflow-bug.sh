#!/usr/bin/env bash
set -euo pipefail

[[ "$RUN_ID" =~ ^[1-9][0-9]*$ && "$RUN_ATTEMPT" =~ ^[1-9][0-9]*$ ]]
repo="repos/$GITHUB_REPOSITORY"
run="$GITHUB_SERVER_URL/$GITHUB_REPOSITORY/actions/runs/$RUN_ID/attempts/$RUN_ATTEMPT"
jobs="$(gh api --paginate --slurp "$repo/actions/runs/$RUN_ID/attempts/$RUN_ATTEMPT/jobs?per_page=100")"

case "${1:-}" in
  dev-deploy)
    title='Dev deployment failed'
    marker='<!-- masarx-dev-deploy-failure -->'
    owner='MasarX Delivery'
    failures="$(jq -r '
      .[].jobs[]
      | select(.conclusion == "failure" or .conclusion == "timed_out")
      | select(.name | IN("database","label-render-probe","console","console-v2","portal","landing","ingress","dev-health","summary"))
      | .name as $job
      | [.steps[]? | select(.conclusion == "failure" or .conclusion == "timed_out")] as $steps
      | if ($steps | length) == 0 then "- `\($job)` / step unavailable"
        else $steps[] | "- `\($job)` / step \(.number)" +
          (if (.name | test("^[A-Za-z0-9 ()_-]{1,100}$")) then " (\(.name))" else "" end)
        end
    ' <<< "$jobs")"
    ;;
  nightly)
    case "${WORKFLOW_RUN_PATH:-}" in
      .github/workflows/nightly.yml)
        title='Nightly full suite failed'
        marker='<!-- masarx-nightly-full-suite-failure -->'
        ;;
      .github/workflows/renderer-upgrade-rehearsal.yml)
        title='Renderer upgrade rehearsal failed'
        marker='<!-- masarx-renderer-upgrade-rehearsal-failure -->'
        ;;
      *) exit 2 ;;
    esac
    owner='MasarX QA'
    [[ "${RUN_CREATED_AT:-}" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]]
    failures="$(jq -r '
      .[].jobs[] | select(.conclusion | IN("failure", "timed_out", "cancelled"))
      | (if (.name | test("^[A-Za-z0-9 _(),/-]{1,160}$")) then .name else "Job #\(.id)" end) as $job
      | "- `\($job)` (\(.conclusion))"
    ' <<< "$jobs")"
    ;;
  *) exit 2 ;;
esac

body="$(printf 'Owner: %s\n\nRun: %s\n\n%s\n' "$owner" "$run" "${failures:-Failure details unavailable in Actions}")"
if [[ $1 == nightly ]]; then
  body="$(printf 'Date: %s UTC\n\n%s\n' "${RUN_CREATED_AT%%T*}" "$body")"
fi

number="$(gh api --paginate --slurp "$repo/issues?state=open&labels=bug&per_page=100" |
  jq -r --arg marker "$marker" '
    [ .[][] | select(.pull_request == null and .user.login == "github-actions[bot]")
      | select((.body // "") | contains($marker)) | .number ] | first // empty
  ')"
if [[ -z "$number" ]]; then
  gh api "$repo/issues" -f title="$title" -f body="$marker"$'\n\n'"$body" -f 'labels[]=bug' --silent
else
  gh api "$repo/issues/$number/comments" -f body="$body" --silent
fi
