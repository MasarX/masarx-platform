#!/usr/bin/env bash
set -euo pipefail
umask 077

fail() {
  printf '::error::Staging database %s failed.\n' "$1" >&2
  exit 1
}

cli="$RUNNER_TEMP/stg-deploy-tools/supabase"
previous="$RUNNER_TEMP/stg-previous-release"

case "$1" in
  install)
    asset="$(node scripts/ops/ci/supabase-cli-asset.js --version 2.116.0)"
    mkdir -p "$(dirname "$cli")"
    archive="$cli.tar.gz"
    curl --fail --silent --show-error --location "$(jq -er .download_url <<< "$asset")" --output "$archive"
    printf '%s  %s\n' "$(jq -er .sha256 <<< "$asset")" "$archive" | sha256sum --check
    tar -xzf "$archive" -C "$(dirname "$cli")" supabase
    ;;
  previous)
    sha="${STG_BASELINE_SHA:-}"
    if [[ -z "$sha" ]]; then
      sha=none
      version="${GITHUB_REF_NAME:-}"
      number='(0|[1-9][0-9]*)'
      releases="$(git tag --merged HEAD --sort=-version:refname --list 'v*')"
      main_history="$(git rev-list --first-parent HEAD)"
      while IFS= read -r tag; do
        [[ "$tag" =~ ^v$number\.$number\.$number$ && "$tag" != "$version" ]] || continue
        if [[ "$version" =~ ^v$number\.$number\.$number-rc\.[1-9][0-9]*$ ]]; then
          [[ "$(printf '%s\n%s\n' "$tag" "${version%-rc.*}" | sort -V | head -n 1)" == "$tag" ]] || continue
        fi
        [[ "$(git cat-file -t "refs/tags/$tag")" == tag ]] || fail 'previous tag admission'
        sha="$(git rev-parse --verify "refs/tags/$tag^{commit}")"
        grep -Fxq "$sha" <<< "$main_history" || fail 'previous tag first-parent admission'
        printf 'Previous release baseline: %s (%s)\n\n' "$tag" "$sha" >> "$GITHUB_STEP_SUMMARY"
        break
      done <<< "$releases"
      if [[ "$sha" == none ]]; then
        printf 'Previous release baseline: zero migrations\n\n' >> "$GITHUB_STEP_SUMMARY"
      fi
      printf 'sha=%s\n' "$sha" >> "$GITHUB_OUTPUT"
    fi
    [[ "$sha" != none ]] || exit 0
    [[ "$sha" =~ ^[a-f0-9]{40}$ ]] || fail 'previous release binding'
    differences="$(git diff --name-only --diff-filter=CDMRTUXB --no-renames "$sha" HEAD -- supabase/migrations)"
    [[ -z "$differences" ]] || fail 'previous migration history comparison'
    mkdir "$previous"
    git archive HEAD supabase/config.toml supabase/templates | tar -x -C "$previous"
    git archive "$sha" supabase/migrations | tar -x -C "$previous"
    ;;
  prepare)
    [[ -n "${SUPABASE_DB_PASSWORD:-}" ]] || fail 'database password configuration'
    node scripts/deploy/stg-database.cjs verify
    printf '::add-mask::%s\n' "$SUPABASE_PROJECT_REF"
    "$cli" link --project-ref "$SUPABASE_PROJECT_REF" --yes >/dev/null 2>&1 || fail 'candidate configuration or link'
    if [[ -d "$previous" ]]; then
      "$cli" --workdir "$previous" link --project-ref "$SUPABASE_PROJECT_REF" --yes >/dev/null 2>&1 ||
        fail 'previous release configuration or link'
      "$cli" --workdir "$previous" migration list --linked >/dev/null 2>&1 ||
        fail 'previous release migration preflight'
    fi
    ;;
  preflight)
    # The pinned push loader reads Auth templates before it plans against the current inventory.
    "$cli" db push --dry-run --linked --yes >/dev/null 2>&1 || fail 'candidate migration input preflight'
    ;;
  reset|wipe)
    if [[ "$1" == reset ]]; then
      node scripts/deploy/stg-database.cjs start
    else
      outcome="$(node scripts/deploy/stg-database.cjs wipe-storage)"
      if [[ "$outcome" == untouched ]]; then
        node scripts/deploy/stg-database.cjs close
        printf 'Database mutation was never authorized. Staging was left untouched.\n' >> "$GITHUB_STEP_SUMMARY"
        exit 0
      fi
      [[ "$outcome" == required ]] || fail 'cleanup authorization'
    fi
    shopt -s nullglob
    migrations=(supabase/migrations/*.sql)
    (( ${#migrations[@]} > 0 )) || fail 'migration inventory'
    # Skipping the entire migration inventory leaves only the managed baseline.
    "$cli" db reset --linked --last "${#migrations[@]}" --no-seed --yes >/dev/null 2>&1 || fail "$1"
    node scripts/deploy/stg-database.cjs clean
    if [[ "$1" == wipe ]]; then
      node scripts/deploy/stg-database.cjs close
    fi
    ;;
  replay)
    [[ -d "$previous" ]] || exit 0
    node scripts/deploy/stg-database.cjs verify
    "$cli" --workdir "$previous" db push --linked --yes || fail 'previous release migration replay'
    ;;
  *)
    fail 'operation selection'
    ;;
esac
