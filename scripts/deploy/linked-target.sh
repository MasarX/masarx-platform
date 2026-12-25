# Source from the repository root. Defines target_psql for the linked project.
# The caller defines refuse, which prints the reason and exits.
pooler="$(node scripts/utils/supabase-pooler.js linked)" || refuse 'could not verify the linked target.'
ca_file=config/certs/supabase-prod-ca-2021.crt
printf '700723581420dd1ac98fd7e9ac529f0ef210eadcaf87fc868a3ad7d114c2f3b7  %s\n' "$ca_file" |
  sha256sum --check --status 2>/dev/null || refuse 'could not verify the database CA.'

target_psql() {
  PGHOST="$pooler" PGPORT=5432 PGDATABASE=postgres PGUSER="postgres.$SUPABASE_PROJECT_REF" \
    PGPASSWORD="$SUPABASE_DB_PASSWORD" PGSSLMODE=verify-full PGSSLROOTCERT="$ca_file" \
    PGGSSENCMODE=disable PGCONNECT_TIMEOUT=8 \
    timeout 60s psql -X -w -A -q -t -v ON_ERROR_STOP=1 "$@" 2>/dev/null
}
