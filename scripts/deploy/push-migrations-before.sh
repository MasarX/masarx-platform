#!/usr/bin/env bash
set -euo pipefail

# Apply the pending migrations that sort before a version, and leave the rest for a later push.
version=$1
cli=$2
output=$3

export NO_COLOR=1
shopt -s nullglob
held="$(mktemp -d)"
restore() {
  local files=("$held"/*.sql)
  (( ${#files[@]} == 0 )) || mv "${files[@]}" supabase/migrations/
}
# The next push reads its own errors from the shared log, so hand over only this push's progress.
trap 'grep "^Applying migration " "$held/push.log" >> "$output" || true
  rm -f "$held/push.log"; restore; rmdir "$held"' EXIT
for file in supabase/migrations/*.sql; do
  prefix=${file##*/}
  [[ "${prefix%%_*}" < "$version" ]] || mv "$file" "$held/"
done
"$cli" db push --linked --yes 2>&1 | tee "$held/push.log" ||
  bash scripts/deploy/supabase-db-push.sh "$cli" "$held/push.log" "${PIPESTATUS[@]}" 2>&1 | tee -a "$held/push.log"
