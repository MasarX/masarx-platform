# Workflow: Load & Performance Validation

## Hosted runs

[Load performance](../../../.github/workflows/load-performance.yml) runs daily
on the default branch and via **Run workflow**. For a release candidate, select
its branch or tag in the manual dispatch. The [full hosted CI suite](../../../DELIVERY.md#checks)
runs these scenarios in the existing database-build job, including on merge groups.

The hosted job starts a disposable Supabase stack from the tested commit,
verifies loopback bindings and generates fixtures for the SQL, webhook, gateway,
onboarding and label-rendering scenarios. The k6 PostgreSQL driver uses the
disposable stack's plain loopback database connection. The API gateway scenario
measures the accepted response using a reserved upstream domain. The
[performance profile](../../../config/ci/load-performance.json) pins the k6
and PostgreSQL extension releases and defines the fixed iteration, concurrency
and HTTP rate budgets. The runner checks release module checksums before building
and verifies the linked modules against those pins. Before the build, the
[k6 Go modules action](../../../.github/actions/k6-go-modules/action.yml)
restores the Go module cache for those pins. Only the `main`
[cache warmer](../../../.github/workflows/warm-ci-npm-cache.yml) saves it, and
it checks for the exact cache key and reads back its stored size. The load
performance job checks a restore offline. Go recomputes each pinned archive
checksum in a fresh module cache and checks the separately cached `go.mod`
against the copy in the verified archive. A failed check clears the restore.
The build downloads and verifies the modules before use ([#2147](https://github.com/MasarX/masarx-platform/issues/2147)).

The profile records the p95 ceilings in milliseconds. The k6 scripts also
enforce their own thresholds, including their p99 limits where declared. The
hosted comparison requires every iteration to complete and every assertion to
pass. Download the commit-bound `load-performance-*` artifact for the observed
p95 values, the configured ceilings and the failure list for each scenario.
Webhook ingest and optional Day 1 tenant teardown remove the provider and
plugin resources created by the test tenant's onboarding. Cleanup removes the
routes identified by that tenant's plugin bindings and their empty route packs
before removing the providers and the tenant.
Record the first successful run and its measurements in
[#135](https://github.com/MasarX/masarx-platform/issues/135) before the first
production release.

## Operator runs


Validate partition routing and core write performance under realistic load, with
thresholds driven by environment and Supabase tier. Defaults target a "strict"
profile; free-tier runs can relax via env without changing code.

## Command

```bash
node scripts/data/seed-test-data.js 10000  # ensures realistic dataset
npm run test:load:cloud                   # Docker/xk6 based load test (cloud DB)
```

## What the Script Does

1. Builds a k6 binary with the `xk6-sql` core + Postgres driver inside Docker.
   - If Docker is unavailable, falls back to a local xk6 build (Go required).
   - Docker check/run timeouts are env-driven so local runs fail fast when Docker
     is offline.
2. Resolves a DATABASE_URL for load tests:
   - Uses `LOADTEST_DATABASE_URL` if set.
   - Else derives a DSN from `SUPABASE_PROJECT_ID`, `SUPABASE_DB_PASSWORD`,
     `SUPABASE_POOLER_HOST`, `SUPABASE_POOLER_PORT` (transactional pooler).
   - Falls back to `DATABASE_URL` only if no pooler env is present.
3. Launches `tests/load/partition-performance.js`, which:
   - Picks a pool of existing clients/organizations from seeded data.
   - Runs concurrent shipment inserts and optional geocoding cache inserts.
   - Logs partition name distribution to confirm hash-based spreading.
4. Reports the summary and threshold evaluation in the k6 CLI output.

## Configuration (env-driven)

`tests/load/partition-performance.js` is fully driven by environment:

- `PARTITION_VUS`
  - Virtual users (concurrent connections).
  - Default: `10` in code; override in `.env.cloud` (e.g. `2` for CI smoke, `10` for free tier).

- `PARTITION_DURATION`
  - Test duration string (`30s`, `1m`, etc.).
  - Default: `1m`.

- `PARTITION_P95_MS`
  - Target `iteration_duration p(95)` in milliseconds.
  - Default: `3000` (strict baseline).
  - Free-tier example: `15000` to tolerate cold starts and shared tenancy.

- `PARTITION_CHECK_RATE`
  - Minimum acceptable `checks` success ratio.
  - Default: `0.99` (99%).
  - Free-tier example: `0.95` to allow occasional timeouts under noisy neighbors.

- `PARTITION_CLEANUP`
  - Controls whether the teardown deletes the inserted `LOAD-<run_id>-*` shipments.
  - Default: enabled (teardown cleans up).
  - Set to `0` to preserve rows for debugging (be deliberate; prefer scripted cleanup over manual SQL).

All of these are read from `__ENV` at runtime; nothing is hardcoded per project
or tier. Adjust them via `path/to/cloud-config` instead of editing tests.

Optional load-test runner controls:

- `LOAD_TEST_DOCKER_CHECK_TIMEOUT_MS`
  - Max time to wait for `docker info` before failing over to local xk6.
  - Default: `10000` (10s).

- `LOAD_TEST_DOCKER_TIMEOUT_MS`
  - Max time for the Docker-based xk6 run before falling back.
  - Default: `600000` (10m).

Example free-tier profile in `.env.cloud`:

```dotenv
PARTITION_VUS=10
PARTITION_DURATION=1m
PARTITION_P95_MS=15000
PARTITION_CHECK_RATE=0.95
```

## Pass Criteria

Given the env above, the load test passes when:

- `checks` rate = `PARTITION_CHECK_RATE`.
- `iteration_duration p(95)` < `PARTITION_P95_MS`.
- No systemic connection errors (e.g. DNS failures, pooler auth errors).

## Post-Run Spot Checks

```sql
SELECT count(*) FROM webhook_inbox WHERE created_at > now() - interval '5 minutes';
SELECT response_outcome, count(*) FROM webhook_response_events GROUP BY response_outcome;
```

