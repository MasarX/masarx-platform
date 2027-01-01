#!/usr/bin/env bash
set -euo pipefail
# Actions string equality ignores case. Only emit canonical routes from this DEV environment.
shopt -u nocasematch
if [[ "${DEV_TARGET_FALLBACK:-}" != false ]]; then
  echo '::error::Define DEV_DEPLOY_TARGET only in the dev environment. Check for repository or organization overrides.'
  exit 1
fi
case "${DEV_DEPLOY_TARGET:-}" in
  managed) target=managed ;;
  self-hosted)
    if [[ "$LANE" == train ]]; then
      target=self-hosted
    elif [[ "$GITHUB_EVENT_NAME" == schedule && "$LANE" == dev-database-size ]]; then
      echo '::notice::Skipping the managed DEV database size report because DEV_DEPLOY_TARGET is self-hosted.'
      exit 0
    else
      echo '::error::This operation requires DEV_DEPLOY_TARGET=managed. Use the corresponding self-hosted procedure instead.'
      exit 1
    fi ;;
  *)
    echo '::error::Set DEV_DEPLOY_TARGET in the dev environment to exactly managed or self-hosted.'
    exit 1 ;;
esac
# A partial rerun must never inherit a different attempt's target.
printf 'route=%s:%s\n' "$target" "${GITHUB_RUN_ATTEMPT:?}" >> "$GITHUB_OUTPUT"
