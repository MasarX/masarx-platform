#!/usr/bin/env bash
set -euo pipefail

[[ "$RUN_ID" =~ ^[1-9][0-9]*$ && "$RUN_ATTEMPT" =~ ^[1-9][0-9]*$ ]]
repo="repos/$GITHUB_REPOSITORY"
run="$GITHUB_SERVER_URL/$GITHUB_REPOSITORY/actions/runs/$RUN_ID/attempts/$RUN_ATTEMPT"
jobs_endpoint="$repo/actions/runs/$RUN_ID/attempts/$RUN_ATTEMPT/jobs?per_page=100"
dev_prefix='promote-dev / '
dev_suite_prefix="tier3 / $dev_prefix"
if ! jobs="$(timeout 20s bash -c 'gh "$@"' _ api --paginate --slurp "$jobs_endpoint" | jq -ce '
  if type == "array" and length > 0 and all(.[]; (.jobs | type) == "array")
    and all(.[].jobs[]; (.name | type) == "string" and (.conclusion | type) == "string")
  then [.[].jobs[]]
  else empty end
')"; then
  jobs=
fi

case "${1:-}" in
  dev-deploy)
    title='Dev deployment failed'
    marker='<!-- masarx-dev-deploy-failure -->'
    owner='MasarX Delivery'
    if [[ -z "$jobs" ]]; then
      printf '%s\n' 'Could not determine whether DEV promotion failed from the workflow job list.' >&2
      exit 1
    fi
    jobs="$(jq -c --arg prefix "$dev_prefix" --arg suite_prefix "$dev_suite_prefix" '
      map(select(.name | startswith($prefix) or startswith($suite_prefix)))
    ' <<< "$jobs")"
    cancellation_details=
    timeout_job_id=
    if [[ "${RUN_CONCLUSION:-}" == cancelled ]]; then
      if ! jq -e --arg health "${dev_prefix}dev-health" --arg suite_health "${dev_suite_prefix}dev-health" '
        any(.[]; .conclusion == "timed_out" or ((.name | IN($health, $suite_health)) and .conclusion == "failure"))
      ' <<< "$jobs" > /dev/null; then
        # GitHub can mark a timed-out job cancelled and record the reason on its check run.
        cancelled_ids="$(jq -r '.[] | select(.conclusion == "cancelled") | .id | @json' <<< "$jobs")"
        while IFS= read -r job_id && [[ -n "$job_id" ]]; do
          if [[ ! "$job_id" =~ ^[1-9][0-9]*$ ]] ||
            ! timed_out="$(gh api --paginate --slurp "$repo/check-runs/$job_id/annotations?per_page=100" |
              jq -er '
                if type == "array" and length > 0 and all(.[]; type == "array") then
                  any(.[][]; .path == ".github" and .start_line == 1 and .annotation_level == "failure"
                    and (.message | startswith("The job has exceeded the maximum execution time of ")))
                  | tostring
                else empty end
              ')"; then
            cancellation_details='Cancellation cause unavailable: could not read check-run annotations.'
            break
          fi
          if [[ "$timed_out" == true ]]; then
            timeout_job_id="$job_id"
            break
          fi
        done <<< "$cancelled_ids"
        [[ -n "$timeout_job_id$cancellation_details" ]] || exit 0
      fi
    elif ! jq -e 'any(.[]; .conclusion | IN("failure", "timed_out"))' <<< "$jobs" > /dev/null; then
      exit 0
    fi

    if [[ -n "$cancellation_details" ]]; then
      failures="$cancellation_details"
    else
      failures="$(jq -r --arg timeout_job_id "$timeout_job_id" '
        .[]
        | select(.conclusion == "failure" or .conclusion == "timed_out" or (.id | tostring) == $timeout_job_id)
        | (if (.name | test("^[A-Za-z0-9 _(),/-]{1,160}$")) then .name else "DEV promotion job" end) as $job
        | [.steps[]? | select(.conclusion == "failure" or .conclusion == "timed_out")] as $steps
        | if (.id | tostring) == $timeout_job_id then "- `\($job)` / job timed out"
          elif ($steps | length) == 0 then "- `\($job)` / step unavailable"
          else $steps[] | "- `\($job)` / step \(.number)" +
            (if (.name | test("^[A-Za-z0-9 ()_-]{1,100}$")) then " (\(.name))" else "" end)
          end
      ' <<< "$jobs")" || failures=
    fi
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
      .github/workflows/load-performance.yml)
        title='Load performance failed'
        marker='<!-- masarx-load-performance-failure -->'
        ;;
      *) exit 2 ;;
    esac
    owner='MasarX QA'
    [[ "${RUN_CREATED_AT:-}" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]]
    if [[ -n "$jobs" ]]; then
      failures="$(jq -r --arg prefix "$dev_prefix" --arg suite_prefix "$dev_suite_prefix" --arg workflow "$WORKFLOW_RUN_PATH" '
        map(select(.conclusion | IN("failure", "timed_out", "cancelled"))) |
        if length == 0 then "Failure details unavailable in Actions"
        else
          .[]
          | select($workflow != ".github/workflows/nightly.yml" or (.name | (startswith($prefix) or startswith($suite_prefix)) | not))
          | (if (.name | test("^[A-Za-z0-9 _(),/-]{1,160}$")) then .name else "Job #\(.id)" end) as $job
          | "- `\($job)` (\(.conclusion))"
        end
      ' <<< "$jobs")"
      [[ -n "$failures" ]] || exit 0
    else
      failures=
    fi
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
