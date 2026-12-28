#!/usr/bin/env bash
set -euo pipefail

if [[ "${GITHUB_EVENT_NAME:-}" == workflow_dispatch && -n "${EXPECTED_SHA:-}" ]]; then
  expected="${EXPECTED_SHA:-}"
  if [[ ! "$expected" =~ ^[0-9a-f]{40}$ || "$expected" != "$GITHUB_SHA" ||
        "$(git rev-parse HEAD)" != "$expected" ]]; then
    echo '::error::Manual staging dispatch requires expected_sha to match the selected commit.'
    exit 1
  fi
  if ! git rev-list --first-parent refs/remotes/origin/main | grep -Fx "$expected" > /dev/null; then
    echo "::error::Manual staging commit $expected is not on the first-parent history of origin/main."
    exit 1
  fi
  bash scripts/deploy/require-ci-gate.sh "$GITHUB_REPOSITORY" "$expected" "${GH_CLI:-gh}"
  printf 'sha=%s\nkind=dispatch\n' "$expected" >> "$GITHUB_OUTPUT"
  exit 0
fi

if [[ "$GITHUB_REF" != refs/tags/v* || "$GITHUB_REF_NAME" == */* ]]; then
  echo '::error::Release requires a v* tag ref.'
  exit 1
fi
number='(0|[1-9][0-9]*)'
if [[ "$GITHUB_REF" != "refs/tags/$GITHUB_REF_NAME" ||
      ! "$GITHUB_REF_NAME" =~ ^v${number}\.${number}\.${number}(-rc\.[1-9][0-9]*)?$ ]]; then
  echo '::error::Release requires a version tag or a numbered release-candidate tag.'
  exit 1
fi
if [[ "$(git cat-file -t "$GITHUB_REF" 2>/dev/null)" != tag ]]; then
  echo '::error::Release requires an annotated tag.'
  exit 1
fi
if ! tag_name="$(git cat-file tag "$GITHUB_REF" | sed -n '1,/^$/{s/^tag //p;}')" ||
   [[ "$tag_name" != "$GITHUB_REF_NAME" ]]; then
  echo '::error::Annotated tag name must match the tag ref.'
  exit 1
fi
kind=version
if [[ "$GITHUB_REF_NAME" == *-rc.* ]]; then kind=rc; fi
if [[ "$CANDIDATE_ONLY" == true && "$kind" != rc ]]; then
  echo '::error::Staging requires a numbered release-candidate tag.'
  exit 1
fi
if ! sha="$(git rev-parse --verify "$GITHUB_REF^{commit}")" ||
   [[ "$sha" != "$(git rev-parse HEAD)" ]]; then
  echo '::error::Release tag does not resolve to the commit that triggered this run.'
  exit 1
fi
if ! git rev-list --first-parent refs/remotes/origin/main | grep -Fx "$sha" > /dev/null; then
  echo "::error::Release commit $sha is not on the first-parent history of origin/main."
  exit 1
fi

bash scripts/deploy/require-ci-gate.sh "$GITHUB_REPOSITORY" "$sha" "${GH_CLI:-gh}"
printf 'sha=%s\n' "$sha" >> "$GITHUB_OUTPUT"
printf 'kind=%s\n' "$kind" >> "$GITHUB_OUTPUT"
