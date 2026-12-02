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
    version="${GITHUB_REF_NAME%-rc.*}"
    number='(0|[1-9][0-9]*)'
    releases="$(git tag --merged HEAD --sort=-version:refname --list 'v*')"
    main_history="$(git rev-list --first-parent HEAD)"
    while IFS= read -r tag; do
      [[ "$tag" =~ ^v$number\.$number\.$number$ && "$tag" != "$version" ]] || continue
      [[ "$(printf '%s\n%s\n' "$tag" "$version" | sort -V | head -n 1)" == "$tag" ]] || continue
      [[ "$(git cat-file -t "refs/tags/$tag")" == tag ]] || fail 'previous tag admission'
      sha="$(git rev-parse --verify "refs/tags/$tag^{commit}")"
      grep -Fxq "$sha" <<< "$main_history" || fail 'previous tag first-parent admission'
      [[ -z "$(git diff --name-only --diff-filter=CDMRTUXB --no-renames "$sha" HEAD -- supabase/migrations)" ]] ||
        fail 'previous migration history comparison'
      mkdir "$previous"
      git archive "$sha" supabase/migrations | tar -x -C "$previous"
      cp supabase/config.toml "$previous/supabase/config.toml"
      printf 'Previous release baseline: %s (%s)\n\n' "$tag" "$sha" >> "$GITHUB_STEP_SUMMARY"
      exit 0
    done <<< "$releases"
    printf 'Previous release baseline: zero migrations\n\n' >> "$GITHUB_STEP_SUMMARY"
    ;;
  reset|wipe)
    [[ -n "${SUPABASE_DB_PASSWORD:-}" ]] || fail 'database password configuration'
    node scripts/deploy/stg-database.cjs verify
    printf '::add-mask::%s\n' "$SUPABASE_PROJECT_REF"
    "$cli" link --project-ref "$SUPABASE_PROJECT_REF" --yes >/dev/null 2>&1 || fail 'link'
    shopt -s nullglob
    migrations=(supabase/migrations/*.sql)
    (( ${#migrations[@]} > 0 )) || fail 'migration inventory'
    printf 'started=true\n' >> "$GITHUB_OUTPUT"
    # Skipping the entire migration inventory leaves only the managed baseline.
    "$cli" db reset --linked --last "${#migrations[@]}" --no-seed --yes >/dev/null 2>&1 || fail "$1"
    node scripts/deploy/stg-database.cjs clean
    ;;
  replay)
    [[ -d "$previous" ]] || exit 0
    [[ -n "${SUPABASE_DB_PASSWORD:-}" ]] || fail 'database password configuration'
    node scripts/deploy/stg-database.cjs verify
    printf '::add-mask::%s\n' "$SUPABASE_PROJECT_REF"
    "$cli" --workdir "$previous" link --project-ref "$SUPABASE_PROJECT_REF" --yes >/dev/null 2>&1 || fail 'replay link'
    "$cli" --workdir "$previous" db push --linked --yes || fail 'previous release migration replay'
    ;;
  *)
    fail 'operation selection'
    ;;
esac
