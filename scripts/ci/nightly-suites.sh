#!/usr/bin/env bash
set -euo pipefail
umask 077

cd "$(git rev-parse --show-toplevel)"
sha=$(git rev-parse HEAD)
hosted=${NIGHTLY_HOSTED_EXTENDED:-0}
extended_shard=${NIGHTLY_EXTENDED_SHARD:-all}
case "$extended_shard" in
  all|console|portal-fieldops-v2) ;;
  *)
    echo "Extended tests received an unknown shard: $extended_shard" >&2
    exit 1
    ;;
esac
workspace_cached=${NIGHTLY_WORKSPACE_CACHED:-0}

shard_includes() {
  [[ $extended_shard == all || $extended_shard == "$1" ]]
}
if [[ -e result.json || -L result.json || -e nightly.log || -L nightly.log ]]; then
  echo 'Nightly evidence already exists in this checkout.' >&2
  exit 1
fi
started=$(node -p 'new Date().toISOString()')
journal=$(mktemp)
result=0
stack=
network=
interrupted=0
browser_accounts=
diagnostics_dir=
step_output="$NIGHTLY_JOB/step-output"
# A signal trap can run while a shell function's stderr is still redirected.
exec {diagnostic_stderr}>&2

flush_step_output() {
  cat -- "$step_output" >> nightly.log && rm -- "$step_output"
}

report_step_failure() {
  local failure_log=
  if [[ -n $diagnostics_dir ]]; then failure_log="$diagnostics_dir/failure-tails.log"; fi
  node scripts/ci/nightly-result.cjs failure-output "$step_output" "$1" "$2" "$failure_log" "${3:-}" ||
    printf '[nightly] could not report output for %s\n' "$1" >&2
} 2>&"$diagnostic_stderr"

record_suite_summary() {
  if [[ -n $diagnostics_dir ]]; then
    node scripts/ci/nightly-result.cjs suite-outcome "$2" "$1" "$3" "$4"
  fi
}

finish() {
  local code=$?
  trap - EXIT
  if [[ -n $browser_accounts ]] && ! rm -f -- "$browser_accounts"; then
    code=1
  fi
  if [[ -n ${console_auth_manifest:-} ]] && ! rm -f -- "$console_auth_manifest" "$console_auth_manifest.event-id"; then
    code=1
  fi
  if [[ $interrupted -ne 0 && -f $step_output ]]; then
    report_step_failure 'Nightly interrupted' "$code"
    flush_step_output || printf '[nightly] could not preserve interrupted suite output\n' >&2
  fi
  if [[ -n $stack && -f $stack/supabase/config.toml ]] &&
     ! run_suite 'Stop local Supabase' error '' supabase stop --workdir "$stack" --no-backup; then
    code=1
  fi
  if [[ -n $network ]] && ! run_suite 'Remove local fixture network' error '' docker network rm "$network"; then
    code=1
  fi
  if [[ $interrupted -ne 0 ]]; then
    record_suite_summary error 'Nightly interrupted' "$code" interrupted
    node scripts/ci/nightly-result.cjs record "$journal" 'Nightly interrupted' error >/dev/null
  elif [[ $code -ne 0 && $result -eq 0 ]]; then
    record_suite_summary error 'Nightly setup' "$code" setup
    node scripts/ci/nightly-result.cjs record "$journal" 'Nightly setup' error >/dev/null
  fi
  node scripts/ci/nightly-result.cjs finish "$journal" "$sha" "$started" "$code"
  exit "$code"
}
trap finish EXIT
trap 'interrupted=1; exit 143' TERM
trap 'interrupted=1; exit 130' INT
export CI=true ENV_FILE=/dev/null ENV_FILE_APPEND=0 ENV_FILE_OVERRIDE=0
export NPM_CONFIG_IGNORE_SCRIPTS=true NPM_CONFIG_FETCH_RETRIES=0 NPM_CONFIG_UPDATE_NOTIFIER=false JEST_RETRY_TIMES=0
export EXPO_NO_DOTENV=1 EXPO_NO_TELEMETRY=1

run_suite() {
  local name=$1 status=$2 report=$3 code=0 phase=suite
  shift 3
  if [[ $status == error ]]; then phase=setup; fi
  printf '[nightly] start %s\n' "$name" >> nightly.log
  if "$@" > "$step_output" 2>&1; then
    status=green
  else
    code=$?
  fi
  if ! status=$(node scripts/ci/nightly-result.cjs record "$journal" "$name" "$status" "$report" "$code" "$phase"); then
    record_suite_summary error "$name" "$code" runner
    report_step_failure "$name" "$code"
    flush_step_output
    echo 'Nightly could not record suite status.' >&2
    exit 1
  fi
  if [[ $status != green ]]; then
    report_step_failure "$name" "$code" "$report"
  fi
  flush_step_output
  printf '[nightly] %s %s\n' "$status" "$name" | tee -a nightly.log
  if [[ $status != green ]]; then result=1; fi
  [[ $status == green ]]
}

check_targets() {
  node - <<'NODE'
const { assertLoopbackOnly } = require('./scripts/ops/ci/cloud-pool-db-local.js');
assertLoopbackOnly(process.env, 'nightly test environment');
for (const key of ['CONSOLE_BASE_URL', 'PORTAL_BASE_URL', 'FIELDOPS_BASE_URL',
  'FIELDOPS_MOBILE_BASE_URL', 'VERIFY_BASE', 'LANDING_BASE_URL']) {
  if (process.env[key]) assertLoopbackOnly({ SUPABASE_URL: process.env[key] }, key);
}
NODE
}

check_node_version() {
  node -e 'const fs = require("node:fs"); if (process.versions.node !== fs.readFileSync(".nvmrc", "utf8").trim()) throw new Error("Use the Node version in .nvmrc");'
}

create_fixture_network() {
  local name="${NIGHTLY_JOB##*/}"
  name=${name#.}
  command -v supabase >/dev/null && command -v docker >/dev/null || return 1
  if [[ $hosted != 1 ]]; then
    docker info --format '{{json .SecurityOptions}}' | grep -q 'name=rootless' || return 1
  fi
  docker network create --driver bridge -o com.docker.network.bridge.host_binding_ipv4=127.0.0.1 "$name" || return 1
  network=$name
  export NIGHTLY_DOCKER_NETWORK="$network"
}

start_local_stack() {
  local settings setting project ingress_origins
  # The isolated npm environment disables lifecycle hooks that copy shared Edge modules.
  npm run edge:sync-shared || return
  stack=$(mktemp -d) || return 1
  project=$(node scripts/ci/nightly-local.cjs prepare "$stack") || return 1
  node scripts/ci/nightly-local.cjs network "$network" || return 1
  ingress_origins=$(node - <<'NODE'
const fs = require('node:fs');
const config = fs.readFileSync('supabase/config.toml', 'utf8');
const port = Number(config.match(/^port = (\d+)$/m)?.[1]);
if (!Number.isInteger(port)) throw new Error('Missing local Supabase API port');
const integration = require('./scripts/ci-hosted/integration.cjs').integrationEdgeEnvironment(port)
  .vars.PUBLIC_INGRESS_LOCAL_CORS_ALLOW_ORIGINS.split(',');
const browserOrigins = [3002, 5175, 8081].map(browserPort => `http://127.0.0.1:${browserPort}`);
process.stdout.write([...new Set([...integration, ...browserOrigins])].join(','));
NODE
  ) || return 1
  export PUBLIC_INGRESS_LOCAL_CORS_ALLOW_ORIGINS="$ingress_origins"
  # Scheduled jobs start as soon as their migration lands, so one can deadlock with a later migration.
  # The CLI then rolls back and stops the stack. Build it again once, and only for that error.
  local code=0 start=(supabase --network-id "$network" start --workdir "$stack" -x studio,inbucket,logflare,vector)
  "${start[@]}" 2>&1 | tee "$stack/start.log" || code=$?
  if (( code != 0 )); then
    grep -q 'SQLSTATE 40P01' "$stack/start.log" || return "$code"
    supabase stop --workdir "$stack" --no-backup || return 1
    "${start[@]}" || return
  fi
  node scripts/ci/nightly-local.cjs bindings "$project" || return 1
  settings=$(supabase status --workdir "$stack" -o json | node scripts/ci/nightly-local.cjs env) || return 1
  while IFS= read -r setting; do export "$setting"; done <<< "$settings"
}

run_browser() {
  local name=$1 report="ci-reports/$2.json"
  shift 2
  local reporters=list,json
  if [[ $hosted == 1 ]]; then reporters+=",$PWD/scripts/ci/nightly-browser-reporter.cjs"; fi
  NIGHTLY_BROWSER_SUITE="$name" PLAYWRIGHT_JSON_OUTPUT_NAME="$PWD/$report" run_suite "$name" red "$report" "$@" \
    --forbid-only --retries=0 --reporter="$reporters"
}

record_browser_cases() {
  local report=$1 label=$2
  if [[ -n $diagnostics_dir && -s $report ]] &&
     ! node scripts/ci/nightly-result.cjs browser-cases "$report" >> "$diagnostics_dir/summary.txt" 2>/dev/null; then
    echo "[nightly] could not record $label browser case outcomes" >&2
  fi
}

console_v2() (
  local mode=$1 script=$2
  shift 2
  # objectives:allow LOCALHOST Justification: the Console V2 Playwright config uses this local Vite origin.
  export VERIFY_BASE=http://127.0.0.1:5175
  export VITE_USE_SEED="$mode"
  setsid npm run dev --workspace @masarx/console-v2 -- --host 127.0.0.1 --strictPort &
  local service=$!
  trap 'kill -- "-$service" 2>/dev/null || :; wait "$service" 2>/dev/null || :' EXIT
  node scripts/ci/nightly-local.cjs wait "$VERIFY_BASE" || return 1
  npm run "$script" --workspace @masarx/console-v2 "$@"
)

has_console_v2_visual_specs() {
  local first
  [[ -d apps/console-v2/tests/visual ]] || return 1
  first=$(find apps/console-v2/tests/visual -type f \( -iname '*.spec.*' -o -iname '*.test.*' \) -print -quit) || exit 1
  [[ -n $first ]]
}

database_provenance() {
  node - "$@" <<'NODE'
const { GITHUB_REPOSITORY: repo, GITHUB_SHA: sha, GITHUB_WORKFLOW_REF: workflow,
  GITHUB_WORKFLOW_SHA: workflow_sha, GITHUB_RUN_ID: run_id, GITHUB_RUN_ATTEMPT: run_attempt } = process.env;
const [producer_job, leg = ''] = process.argv.slice(2);
console.log(JSON.stringify({ schema: 1, repo, base_sha: sha, head_sha: sha, tested_sha: sha,
  workflow, workflow_sha, run_id, run_attempt, producer_job, leg }));
NODE
}

database_coverage() {
  local shard_count shard destination report build_result pgtap_result
  # The local runner verifies a fresh main checkout and starts a new run on every invocation.
  local -x GITHUB_REPOSITORY GITHUB_RUN_ID GITHUB_RUN_ATTEMPT=1 GITHUB_WORKFLOW_SHA="$sha"
  GITHUB_REPOSITORY=$(node -p "new URL(require('./config/ci/nightly-target.json').origin).pathname.slice(1).replace(/\.git$/, '')")
  GITHUB_RUN_ID=$(date +%s)$$
  local -x GITHUB_WORKFLOW_REF="$GITHUB_REPOSITORY/.github/workflows/main.yml@refs/heads/main"
  shard_count=$(node -p "require('./scripts/ci-hosted/database-result.cjs').PGTAP_SHARD_COUNT")
  local reports=ci-reports/database-result suffix="$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"
  local build_dir="$reports/build/backend-summary-$suffix"
  mkdir -p "$build_dir"
  build_result=failure
  if run_suite 'From-zero database build' red '' env \
    GATE_PROVENANCE="$(database_provenance database-build)" node scripts/ci-hosted/backend.cjs &&
    [[ -f ci-reports/backend.json ]]; then
    mv ci-reports/backend.json "$build_dir/"
    build_result=success
  fi
  pgtap_result=success
  for ((shard = 1; shard <= shard_count; shard++)); do
    destination="$reports/shards/pgtap-summary-$shard-$suffix"
    mkdir -p "$destination"
    if ! run_suite "pgTAP shard $shard of $shard_count" red ci-reports/pgtap-files.json env \
      GATE_PROVENANCE="$(database_provenance database-pgtap "$shard")" \
      PGTAP_SHARD="$shard/$shard_count" JOB_STARTED_AT="$(date +%s)" node scripts/ci-hosted/backend.cjs; then
      pgtap_result=failure
    fi
    for report in ci-reports/pgtap* ci-reports/postgres-server.log; do
      if [[ -f $report ]]; then mv -- "$report" "$destination/"; fi
    done
  done
  run_suite 'Complete database coverage' red '' env BUILD_RESULT="$build_result" DATABASE_PRESENT=true \
    GATE_PROVENANCE="$(database_provenance ci-gate)" PGTAP_RESULT="$pgtap_result" node scripts/ci-hosted/database-result.cjs || :
}

# Keep the log inside the job folder until the clean-checkout check completes.
if [[ $hosted == 1 ]]; then
  if [[ $sha != "$NIGHTLY_EXPECTED_SHA" ]]; then
    echo 'Extended tests checked out a different commit from the hosted run.' >&2
    exit 1
  fi
  diagnostics_dir=ci-reports/nightly-extended
  mkdir -p -- "$diagnostics_dir"
  export NIGHTLY_OUTCOMES_FILE="$PWD/$diagnostics_dir/outcomes.jsonl"
elif node scripts/ci/nightly-local.cjs fresh-main "$sha" > "$step_output" 2>&1; then
  rm -- "$step_output"
else
  report_step_failure 'Fresh public main checkout' "$?"
  node scripts/ci/nightly-result.cjs record "$journal" 'Fresh public main checkout' error >/dev/null
  printf '[nightly] error Fresh public main checkout\n' > nightly.log
  flush_step_output
  result=1
  exit 1
fi
export GITHUB_SHA="$sha"
if ! run_suite 'Pinned Node version' error '' check_node_version; then exit 1; fi
if ! run_suite 'Nightly suite inventory' error '' node scripts/ci/nightly-coverage.cjs; then exit 1; fi
if ! run_suite 'Empty known failure baseline' error '' test ! -e config/ci/known-failures.txt; then exit 1; fi
if ! run_suite 'Loopback fixture safety' error '' check_targets; then exit 1; fi
if ! run_suite 'Available local fixture ports' error '' node scripts/ci/nightly-local.cjs ports-free; then exit 1; fi
if [[ $hosted == 1 && $workspace_cached == 1 && -d node_modules ]]; then
  printf '[nightly] skip Locked dependency install (reusing cached locked workspace dependencies)\n' | tee -a nightly.log
  record_suite_summary skip 'Locked dependency install' 0 setup
else
  if ! run_suite 'Locked dependency install' error '' npm ci --ignore-scripts --no-audit --no-fund; then exit 1; fi
fi
mkdir -p ci-reports

if shard_includes portal-fieldops-v2; then
  property_seed=$((16#${sha:0:8}))
  property_runs=4096
  printf '[nightly] property settings PROPERTY_TEST_SEED=%s PROPERTY_TEST_RUNS=%s\n' "$property_seed" "$property_runs" | tee -a nightly.log
  run_suite 'Calendar properties and production contracts' red '' env \
    PROPERTY_TEST_SEED="$property_seed" PROPERTY_TEST_RUNS="$property_runs" \
    npm run test:unit -- --runInBand --reporters=default --runTestsByPath \
    tests/unit/ops/nightly-calendar-properties.test.js tests/unit/property-contracts.test.js || :
fi

if [[ $hosted == 1 ]]; then
  if ! run_suite 'Disposable loopback fixture network' error '' create_fixture_network; then exit 1; fi
else
edge_lock_env="$NIGHTLY_JOB/edge-lock.env"
if ! run_suite 'Frozen Edge lock fixture' error '' env \
  RUNNER_TEMP="$NIGHTLY_JOB/tmp" GITHUB_ENV="$edge_lock_env" \
  bash scripts/edge/prepare-frozen-lock-fixture.sh; then exit 1; fi
IFS= read -r edge_lock_setting < "$edge_lock_env"
export "$edge_lock_setting"

# nightly-covers: test:unit test:ui test:ui:fieldops
run_suite 'Jest unit' red ci-reports/jest-results.unit.json node scripts/ci-hosted/jest.cjs unit || :
run_suite 'Jest UI' red ci-reports/jest-results.ui.json node scripts/ci-hosted/jest.cjs ui || :
run_suite 'FieldOps Jest UI' red ci-reports/fieldops-jest.json npm run test:ui:fieldops -- --json --outputFile=ci-reports/fieldops-jest.json || :
run_suite 'Console V2 Vitest' red ci-reports/console-v2-vitest.json npm run test --workspace @masarx/console-v2 -- \
  --reporter=default --reporter=json --outputFile.json="$PWD/ci-reports/console-v2-vitest.json" || :

# nightly-covers: test:pgtap test:pgtap:local test:bootstrap:pgtap-fixtures
if run_suite 'Disposable loopback fixture network' error '' create_fixture_network; then
  database_coverage
else
  exit 1
fi
fi

stack_ready=0
# nightly-covers: test:integration test:bootstrap:integration-fixtures test:edge-smoke
if run_suite 'Start local Supabase' error '' start_local_stack &&
  run_suite 'Seed synthetic integration fixtures' error '' npm run test:bootstrap:integration-fixtures; then
  stack_ready=1
  if [[ $hosted != 1 ]]; then
    run_suite 'Jest integration' red ci-reports/jest-results.integration.json env RUN_LOCAL_EDGE_TESTS=true RUN_EDGE_E2E=true \
      RUN_RLS_INTEGRATION_TESTS=true RUN_MATRIX_E2E=true RUN_LABELS_WEBHOOK_TESTS=true \
      RUN_WEBHOOK_HTTP_TESTS=true RUN_API_GATEWAY_HTTP_TESTS=true \
      node scripts/ci-hosted/jest.cjs integration || :
  fi
  if shard_includes portal-fieldops-v2; then
    run_suite 'Edge smoke' red '' env RUN_LOCAL_EDGE_TESTS=true EDGE_SMOKE_REQUIRED=1 npm run test:edge-smoke || :
  fi
fi

playwright_install=(node -e 'require("node:child_process").execFileSync(process.execPath, [require.resolve("@playwright/test/cli"), "install", ...process.argv.slice(1)], { stdio: "inherit" })' --)
browser=("${playwright_install[@]}" chromium)
webkit=("${playwright_install[@]}" webkit)
if [[ $hosted == 1 ]]; then
  browser=(node scripts/ci-hosted/tasks.cjs browser-install)
  webkit=("${playwright_install[@]}" --with-deps webkit)
fi
chromium_ready=0
if [[ $hosted == 1 && $workspace_cached == 1 && -d "${PLAYWRIGHT_BROWSERS_PATH:-}" ]] &&
  [[ -n $(find "$PLAYWRIGHT_BROWSERS_PATH" -maxdepth 3 -name 'chrome' -type f -print -quit 2>/dev/null) ]]; then
  printf '[nightly] skip Install locked Chromium (reusing cached locked Chromium)\n' | tee -a nightly.log
  record_suite_summary skip 'Install locked Chromium' 0 setup
  chromium_ready=1
elif run_suite 'Install locked Chromium' error '' "${browser[@]}"; then
  chromium_ready=1
fi
if [[ $chromium_ready -eq 1 ]]; then
  # nightly-covers: test:e2e playwright.config.ts test:e2e:fieldops playwright.fieldops.config.ts
  # nightly-covers: test:e2e:fieldops-mobile tests/e2e/fieldops-mobile/playwright.config.ts
  # nightly-covers: test:e2e:console test:e2e:console:seed test:e2e:console:live test:e2e:console:live:local apps/console-v2/playwright.e2e.config.ts
  # The hosted config and the workspace live command select the same @live-readiness specs.
  # nightly-covers: scripts/ci-hosted/playwright.console-live.config.cjs
  # nightly-covers: test:a11y test:visual apps/console-v2/playwright.a11y.config.ts apps/console-v2/playwright.visual.config.ts
  # nightly-covers: test:e2e:landing playwright.landing.config.ts scripts/ci-hosted/playwright.landing.config.cjs
  if [[ $stack_ready -eq 1 ]]; then
    browser_accounts="$NIGHTLY_JOB/browser-accounts.json"
    if ! run_suite 'Seed browser roles' error '' node scripts/ci/nightly-local.cjs browser-accounts "$browser_accounts" ||
       [[ ! -s $browser_accounts ]]; then
      exit 1
    fi
    # Give the browser suites the completed Next build used by the hosted shipment journeys.
    if [[ $extended_shard == all ]]; then
      if run_suite 'Build Console and Portal against disposable Supabase' error '' env NEXT_TELEMETRY_DISABLED=1 \
        npm run build --workspace @masarx/console --workspace @masarx/portal; then
        run_browser 'Console Portal shared and accessibility E2E' console-portal env -u CI DEMO_ACCOUNTS_PATH="$browser_accounts" NIGHTLY_LOCAL_E2E=1 RUN_EDGE_E2E=true \
          E2E_VISUAL=1 E2E_ALLOW_MUTATIONS=1 E2E_MUTATION_ENV=dedicated npm run test:e2e -- || :
        record_browser_cases ci-reports/console-portal.json 'Console and Portal'
      fi
    elif shard_includes console; then
      if run_suite 'Build Console against disposable Supabase' error '' env NEXT_TELEMETRY_DISABLED=1 \
        npm run build --workspace @masarx/console; then
        run_browser 'Console E2E' console env -u CI DEMO_ACCOUNTS_PATH="$browser_accounts" NIGHTLY_LOCAL_E2E=1 RUN_EDGE_E2E=true \
          E2E_VISUAL=1 E2E_ALLOW_MUTATIONS=1 E2E_MUTATION_ENV=dedicated E2E_PROJECTS=console \
          npm run test:e2e -- --project=console || :
        record_browser_cases ci-reports/console.json 'Console'
      fi
    elif shard_includes portal-fieldops-v2; then
      if run_suite 'Build Console and Portal against disposable Supabase' error '' env NEXT_TELEMETRY_DISABLED=1 \
        npm run build --workspace @masarx/console --workspace @masarx/portal; then
        run_browser 'Portal shared and accessibility E2E' portal-a11y-shared env -u CI DEMO_ACCOUNTS_PATH="$browser_accounts" NIGHTLY_LOCAL_E2E=1 RUN_EDGE_E2E=true \
          E2E_VISUAL=1 E2E_ALLOW_MUTATIONS=1 E2E_MUTATION_ENV=dedicated E2E_PROJECTS=portal,a11y,shared \
          npm run test:e2e -- --project=portal --project=a11y --project=shared || :
        record_browser_cases ci-reports/portal-a11y-shared.json 'Portal, shared and accessibility'
      fi
    fi
    if shard_includes portal-fieldops-v2; then
      run_browser 'FieldOps mobile web E2E' fieldops-mobile env RUN_FIELDOPS_E2E=1 npm run test:e2e:fieldops-mobile -- || :
      if run_suite 'Build local FieldOps web export' error '' npm exec --offline --workspace @masarx/fieldops -- \
        expo export --platform web --output-dir "$stack/fieldops-web"; then
        run_browser 'FieldOps E2E' fieldops env FIELDOPS_WEB_EXPORT_DIR="$stack/fieldops-web" \
          npm run test:e2e:fieldops -- || :
        if run_suite 'Install locked WebKit for FieldOps PWA' error '' "${webkit[@]}"; then
          run_browser 'FieldOps PWA' fieldops-pwa env FIELDOPS_PWA_SMOKE=1 FIELDOPS_WEB_EXPORT_DIR="$stack/fieldops-web" \
            npm run test:e2e:fieldops -- || :
        fi
      fi
      console_auth_manifest="$NIGHTLY_JOB/console-v2-readiness-auth.json"
      if run_suite 'Seed Console V2 live-readiness fixture' error '' \
        node scripts/ci/nightly-local.cjs console-readiness "$console_auth_manifest"; then
        if run_browser 'Console V2 backend E2E' console-v2-backend env -u DATABASE_URL -u DATABASE_URL_DIRECT \
          -u SUPABASE_SERVICE_ROLE_KEY -u WEBHOOK_DB_JWT E2E_CONSOLE_LIVE=1 VITE_USE_SEED=false \
          E2E_CONSOLE_AUTH_MANIFEST="$console_auth_manifest" npm run test:e2e:console:live --workspace @masarx/console-v2 --; then
          run_suite 'Verify Console V2 exception event' red '' \
            node scripts/ci/nightly-local.cjs verify-exception "$console_auth_manifest" || :
        fi
      fi
    fi
  fi
  if [[ $hosted != 1 ]]; then
    run_browser 'Console V2 seed E2E' console-v2-seed npm run test:e2e:console:seed --workspace @masarx/console-v2 -- || :
    run_browser 'Console V2 accessibility' console-v2-a11y console_v2 true test:a11y -- || :
  fi
  if shard_includes portal-fieldops-v2; then
    # The wrapper runs test:visual in the digest-pinned Playwright image that rendered the baselines.
    if has_console_v2_visual_specs; then
      run_browser 'Console V2 visual' console-v2-visual node scripts/ci-hosted/tasks.cjs visual-compare || :
    else
      printf '[nightly] skip Console V2 visual (no visual spec files under apps/console-v2/tests/visual; #683)\n' | tee -a nightly.log
      record_suite_summary skip 'Console V2 visual' 0 suite
    fi
  fi
  if [[ $hosted != 1 ]]; then
    if run_suite 'Landing build' error '' node scripts/ci-hosted/tasks.cjs build landing; then
      landing_report=ci-reports/landing.json
      PLAYWRIGHT_JSON_OUTPUT_NAME="$PWD/$landing_report" run_suite 'Landing E2E' red "$landing_report" \
        npm exec --offline -- playwright test -c scripts/ci-hosted/playwright.landing.config.cjs --forbid-only --retries=0 || :
    fi
  fi
fi
exit "$result"
