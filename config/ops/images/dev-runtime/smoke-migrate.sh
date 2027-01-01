#!/usr/bin/env bash
set -euo pipefail
umask 077

image=${1:?migration image is required}
sha=${2:?source SHA is required}
inventory="sha256:$(sha256sum config/edge/functions.json | cut -d ' ' -f 1)"
rehearsal=${3:-}
[[ -z "$rehearsal" || "$rehearsal" == --rehearse-recovery ]]
network= db= edge= bundles= interrupted= data=
volumes=()
volume_owner_label=io.masarx.smoke.migration
cleanup() {
  local status=$? cleanup_error=0 container volume
  for container in "$interrupted" "$edge" "$db"; do
    if [[ -n "$container" ]]; then docker rm -f -v "$container" >/dev/null || cleanup_error=$?; fi
  done
  for volume in "${volumes[@]}"; do
    if owns_volume "$volume"; then
      docker volume rm "$volume" >/dev/null || cleanup_error=$?
    else
      printf '%s\n' 'Could not verify ownership of a migration smoke volume.' >&2
      cleanup_error=1
    fi
  done
  if [[ -n "$network" ]]; then docker network rm "$network" >/dev/null || cleanup_error=$?; fi
  if (( status != 0 )); then
    if [[ -n "$rehearsal" ]]; then printf 'Recovery rehearsal failed at %s.\n' "${recovery_stage:-candidate smoke}" >&2; fi
    exit "$status"
  fi
  exit "$cleanup_error"
}
owns_volume() {
  local owner
  owner="$(docker volume inspect --format "{{ index .Labels \"$volume_owner_label\" }}" "$1")" &&
    [[ "$owner" == "$MASARX_SLOT_ID" ]]
}
# Let the daemon allocate names. A supplied name can resolve to an existing volume.
new_volume() {
  local created
  created="$(docker volume create --label "$volume_owner_label=$MASARX_SLOT_ID")"
  volumes+=("$created")
  printf -v "$1" '%s' "$created"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

export PGHOST=db PGPORT=5432 PGDATABASE=postgres PGUSER=supabase_admin
export PGPASSWORD="$(openssl rand -hex 32)" JWT_SECRET="$(openssl rand -hex 32)"
export POSTGRES_PASSWORD="$PGPASSWORD"
export MASARX_DEPLOY_TARGET=dev-runtime MASARX_RELEASE_SHA="$sha" EDGE_FUNCTIONS_SHA256="$inventory"
export MASARX_SLOT_ID="$(node -p 'crypto.randomUUID()')"
export EDGE_ENVIRONMENT=dev EDGE_REQUIRE_DB_JWT=1 EDGE_ALLOW_SERVICE_ROLE_FALLBACK=0
export EDGE_INTERNAL_CALLER_ROLES=edge_api_caller_role
export MASARX_EDGE_FUNCTIONS_MANIFEST=/run/masarx/edge-functions.json MASARX_EDGE_FUNCTIONS_SHA256="$inventory"
database_image="$(node -p 'const pin = require("./config/ci/hosted-supabase-images.json").find(p => p.role === "database"); "ghcr.io/" + pin.image + "@" + pin.digest')"
cli_version="$(docker run --rm --network none "$image" supabase --version)"
[[ "$cli_version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
edge_image="$(node -e '
  const { resolveEdgeRuntimeCacheImage } = require("./scripts/edge/runtime-image-contract.cjs");
  const spec = resolveEdgeRuntimeCacheImage(process.cwd(), { SUPABASE_CLI_VERSION: process.argv[1] }, require("node:fs"));
  process.stdout.write(spec.replace(/^public\.ecr\.aws\/(.+?):[^@]+@/, "ghcr.io/$1@"));
' "$cli_version")"

created="$(docker network create --internal "dev-container-images-$MASARX_SLOT_ID")"
network="$created"
psql_args=(sh -ec 'PGPASSWORD="$POSTGRES_PASSWORD" exec psql -h 127.0.0.1 -XAtq -v ON_ERROR_STOP=1 -U supabase_admin -d postgres -c "$1"' sh)
db_query() {
  docker exec "$db" "${psql_args[@]}" "$1"
}
start_database() {
  local created
  local mount=()
  if [[ -n "$data" ]]; then
    mount=(--mount "type=volume,source=$data,target=/var/lib/postgresql/data,volume-nocopy")
  fi
  created="$(docker create --network "$network" --network-alias db "${mount[@]}" \
    -e POSTGRES_PASSWORD -e JWT_SECRET "$database_image" postgres -c config_file=/etc/postgresql/postgresql.conf)"
  db="$created"
  docker start "$db" >/dev/null
  identifier=
  for _ in {1..60}; do
    if identifier="$(db_query 'SELECT system_identifier FROM pg_control_system()' 2>/dev/null)"; then break; fi
    # observable-polling -- Check for a database system identifier on each of 60 attempts.
    sleep 2
  done
  [[ "$identifier" =~ ^[0-9]+$ ]]
  common=(--rm "${migration_args[@]}" --mount "type=volume,source=$bundles,target=/app/edge-releases")
}

migration_args=(--network "$network" -e PGHOST -e PGPORT -e PGDATABASE -e PGUSER -e PGPASSWORD \
  -e MASARX_DEPLOY_TARGET -e MASARX_RELEASE_SHA -e EDGE_FUNCTIONS_SHA256)
new_volume bundles
if [[ -n "$rehearsal" ]]; then new_volume data; fi
start_database
export MASARX_PG_SYSTEM_IDENTIFIER="$identifier"
if docker run "${common[@]}" "$image"; then
  printf '%s\n' 'An unenrolled database accepted release writes.' >&2
  exit 1
fi
proof_password="$(openssl rand -hex 32)"
printf '%s\n' "$proof_password" | docker run -i "${common[@]}" -e MASARX_PG_SYSTEM_IDENTIFIER -e MASARX_SLOT_ID \
  "$image" /usr/local/bin/masarx-migrate enroll
docker run "${common[@]}" "$image"
# A same-release replay skips receipt preflight. Check the CLI-created receipt with the packaged preflight too.
docker run --rm --network "$network" -e PGPASSWORD -e MASARX_RUN_MIGRATION_ENTRYPOINT=0 "$image" \
  node -e 'require("./migrate.cjs").verifyExecutorReceipt(process.env.PGPASSWORD)'
docker run "${common[@]}" "$image"
[[ "$(db_query 'SELECT slot_id FROM masarx_dev_slot.identity')" == "$MASARX_SLOT_ID" ]]
[[ "$(db_query 'SHOW cron.launch_active_jobs')" == on ]]
[[ "$(db_query 'SELECT count(*) FROM masarx_dev_slot.cron_pause')" == 0 ]]
# Only the migration login reaches the marker: no API role, and not the proof login.
[[ "$(db_query "SELECT bool_or(has_schema_privilege(r, 'masarx_dev_slot', 'USAGE') AND r <> 'masarx_dev_proof'
  OR has_table_privilege(r, 'masarx_dev_slot.cron_pause', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER'))
  FROM unnest(ARRAY['anon', 'authenticated', 'masarx_dev_proof']) AS roles(r)")" == f ]]
[[ "$(db_query "SELECT count(*) FROM storage.buckets WHERE id IN ('labels','label-render-assets','fieldops-evidence') AND NOT public")" == 3 ]]
[[ "$(db_query 'SELECT count(*) FROM supabase_migrations.schema_migrations')" == \
   "$(find supabase/migrations -maxdepth 1 -type f -name '*.sql' | wc -l | tr -d ' ')" ]]

smoke_edge() {
  local created
  # Bind the registry from the checkout and exercise the native worker over the isolated network.
  created="$(docker create --network "$network" --network-alias edge \
    -e MASARX_RELEASE_SHA -e MASARX_EDGE_FUNCTIONS_MANIFEST -e MASARX_EDGE_FUNCTIONS_SHA256 \
    -e JWT_SECRET -e EDGE_ENVIRONMENT -e EDGE_REQUIRE_DB_JWT -e EDGE_ALLOW_SERVICE_ROLE_FALLBACK \
    -e EDGE_INTERNAL_CALLER_ROLES \
    --mount "type=bind,source=$PWD/config/edge/functions.json,target=$MASARX_EDGE_FUNCTIONS_MANIFEST,readonly" \
    --mount "type=volume,source=$bundles,target=/app/edge-releases,readonly" \
    "$edge_image" start --main-service "/app/edge-releases/$sha/main" --port 9000)"
  edge="$created"
  docker start "$edge" >/dev/null

  docker run --rm -i --network "$network" -e JWT_SECRET -e MASARX_RELEASE_SHA --entrypoint node "$image" - <<'NODE'
const assert = require('node:assert/strict');
const { createHmac, randomUUID } = require('node:crypto');
const { dev_smoke } = require('./edge-bundle/functions.json');
const gateway = 'http://edge:9000';
let stage = 'dispatcher startup';

async function assertMissingBearer(response) {
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: 'Invalid JWT' });
}

async function main() {
  const path = gateway + '/functions/v1/release-info';
  const req = (url, options) => fetch(url, { ...options, signal: AbortSignal.timeout(5000) });
  let up = false;
  for (let attempt = 0; attempt < 30 && !up; attempt++) {
    try { up = (await req(gateway + '/_edge_health')).ok; } catch { /* startup */ }
    if (!up) await new Promise(resolve => setTimeout(resolve, 1000));
  }
  assert.ok(up, 'Edge dispatcher failed to start');
  stage = 'release-info without bearer';
  await assertMissingBearer(await req(path));
  stage = 'signed release-info';
  const now = Math.floor(Date.now() / 1000);
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const token = claims => {
    const body = [encode({ alg: 'HS256', typ: 'JWT' }), encode({
      iss: 'supabase', exp: now + 60, ...claims,
    })].join('.');
    return body + '.' + createHmac('sha256', process.env.JWT_SECRET).update(body).digest('base64url');
  };
  const jwt = token({ role: 'edge_api_caller_role', aud: 'authenticated', sub: 'edge-function' });
  const reply = await req(path, { headers: { Authorization: 'Bearer ' + jwt } });
  assert.equal(reply.status, 200);
  assert.equal(reply.headers.get('Cache-Control'), 'no-store');
  assert.deepEqual(await reply.json(), { commit: process.env.MASARX_RELEASE_SHA, api_caller_egress_mode: 'dev_direct' });
  stage = 'outbound probe';
  assert.equal((await req(gateway + '/outbound-probe-ack')).status, 200);

  stage = 'api-caller smoke registry';
  const smoke = dev_smoke['api-caller'];
  assert.equal(smoke.method, 'POST');
  assert.equal(smoke.field, 'error.code');
  assert.equal(smoke.status, 403);
  const call = (bearer, id) => req(gateway + '/functions/v1/api-caller', {
    method: smoke.method,
    headers: { 'Content-Type': 'application/json', 'x-request-id': id, ...(bearer && { Authorization: 'Bearer ' + bearer }) },
    body: '{}',
  });
  stage = 'api-caller without bearer';
  await assertMissingBearer(await call(undefined, randomUUID()));

  const anonymous = token({ role: 'anon', aud: 'anon' });
  for (const [bearer, status, code] of [
    [anonymous, smoke.status, smoke.value],
    [jwt, 422, 'invalid_invocation'],
  ]) {
    const id = randomUUID();
    const trace = id.replaceAll('-', '');
    stage = `api-caller expected HTTP ${status}`;
    const result = await call(bearer, id);
    stage += `, received HTTP ${result.status}`;
    assert.equal(result.status, status);
    stage = `api-caller HTTP ${status} response headers`;
    assert.equal(result.headers.get('x-request-id'), id);
    assert.equal(result.headers.get('x-correlation-id'), id);
    assert.match(result.headers.get('traceparent'), new RegExp(`^00-${trace}-(?!0{16})[a-f0-9]{16}-01$`));
    stage = `api-caller HTTP ${status} error envelope`;
    assert.deepEqual(await result.json(), {
      ok: false, error: { code }, request_id: id, correlation_id: id, trace_id: trace,
    });
  }
}
// Assertion diffs and JSON parse errors can include untrusted response data.
main().catch(() => { console.error('Edge smoke failed at ' + stage); process.exitCode = 1; });
NODE
}

smoke_edge
if [[ -n "$rehearsal" ]]; then
  docker rm -f -v "$edge" >/dev/null
  edge=
  source config/ops/images/dev-runtime/rehearse-recovery.sh
  rehearse_recovery
  recovery_stage='restored Edge smoke'
  smoke_edge
  printf '%s\n' 'Recovered the matched synthetic candidate and verified the isolated Edge API.'
fi
