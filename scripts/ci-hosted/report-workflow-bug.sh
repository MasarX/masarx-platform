#!/usr/bin/env bash
set -euo pipefail

[[ "$RUN_ID" =~ ^[1-9][0-9]*$ && "$RUN_ATTEMPT" =~ ^[1-9][0-9]*$ ]]
repo="repos/$GITHUB_REPOSITORY"
run="$GITHUB_SERVER_URL/$GITHUB_REPOSITORY/actions/runs/$RUN_ID/attempts/$RUN_ATTEMPT"
jobs_endpoint="$repo/actions/runs/$RUN_ID/attempts/$RUN_ATTEMPT/jobs?per_page=100"
if ! jobs="$(timeout 20s bash -c 'gh "$@"' _ api --paginate --slurp "$jobs_endpoint")"; then
  # The completed workflow event confirms failure even if GitHub cannot list jobs.
  jobs='[]'
fi

case "${1:-}" in
  dev-deploy)
    title='Dev deployment failed'
    marker='<!-- masarx-dev-deploy-failure -->'
    owner='MasarX Delivery'
    cancellation_details=
    timeout_job_id=
    if [[ "${RUN_CONCLUSION:-}" == cancelled ]]; then
      if ! reportable="$(jq -er '
        if type == "array" and length > 0 and all(.[]; (.jobs | type) == "array")
          and all(.[].jobs[]; (.conclusion | type) == "string")
        then
          any(.[].jobs[]; .conclusion == "timed_out" or (.name == "dev-health" and .conclusion == "failure"))
          | tostring
        else empty end
      ' <<< "$jobs")"; then
        cancellation_details='Cancellation cause unavailable: could not read workflow job conclusions.'
      elif [[ "$reportable" == false ]]; then
        # GitHub can mark a timed-out job cancelled and record the reason on its check run.
        cancelled_ids="$(jq -r '.[].jobs[] | select(.conclusion == "cancelled") | .id | @json' <<< "$jobs")"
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
    fi

    if [[ -n "$cancellation_details" ]]; then
      failures="$cancellation_details"
    else
      failures="$(jq -r --arg timeout_job_id "$timeout_job_id" '
        .[].jobs[]
        | select(.conclusion == "failure" or .conclusion == "timed_out" or (.id | tostring) == $timeout_job_id)
        | select(.name | IN("database","label-render-probe","console","console-v2","portal","landing","ingress","dev-health","api-caller-proof","summary","e2e-report","signed-in-journeys"))
        | .name as $job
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
    failures="$(jq -r '
      .[].jobs[] | select(.conclusion | IN("failure", "timed_out", "cancelled"))
      | (if (.name | test("^[A-Za-z0-9 _(),/-]{1,160}$")) then .name else "Job #\(.id)" end) as $job
      | "- `\($job)` (\(.conclusion))"
    ' <<< "$jobs")" || failures=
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
