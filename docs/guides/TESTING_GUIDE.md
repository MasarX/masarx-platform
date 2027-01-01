# Testing Guide

This guide explains how to run, interpret, and extend the test suites for the MasarX Delivery Platform.

Follow the [workstation rules](../../AGENTS.md#commands) and use [hosted CI](#hosted-suite-coverage) for automated checks. For the database and load examples, start with a clean job environment and set `DISPOSABLE_ENV_FILE` to an existing file containing only the disposable stack’s generated settings. Inherited connection settings can override file values.

**Cloud qualification is CI-only.** The workstation checks `npm run test:pgtap` against a cloud database and `npm run verify:cloud:e2e-gate` are retired. See [Delivery’s coverage gaps](../../DELIVERY.md#gaps) for current coverage. A `:cloud` script name does not imply a deployed target.

---

## Match verification to the change

Use focused unit tests for code that has no runtime dependency. Use pgTAP for migration, permission and row-level security contracts. Use integration tests to verify the persisted effects of an application or edge request against an isolated database. Use the hosted workflows below for deployment smoke checks and load tests.

For intake changes, cover request authentication, acknowledgment behavior, duplicate requests and the redaction of persisted headers and query values. For shipment changes, check the resulting row, workflow status and audit records under the applicable tenant scope. Compare the observed settings and workflow decisions with the scope that was expected to win.

When adding a fixture, generate identifiers at setup and reuse them across requests and assertions. Keep SQL-only tests transactional and explicitly clean up rows created through the API.

For UI changes, use the [verification guide](VERIFICATION.md) to run a journey in the app and capture machine-readable results.

### Wait for observable state

Run `npm run lint:frontend` to check test and fixture waits. Use a retrying assertion, an awaited event, or a virtual clock. Playwright's `waitForTimeout` is forbidden even through an alias. For an intentional JavaScript or TypeScript deadline or bounded poll, give the reported rule a specific `eslint-disable-next-line` reason on the line immediately above the call.

In shell, Python and SQL tests, document the observable condition or diagnostic deadline immediately above the sleep. Use `# observable-polling -- Check adb boot completion within the job timeout.` or `# diagnostic-deadline -- Cancel trace capture at the request deadline.` with a reason specific to the test. SQL uses `--` in place of `#`.

### Run one test file

From the repository root on an authorized test runner, use the configured suite and pass the file after `--`.

```bash
npm run test:unit -- --runTestsByPath tests/unit/playwright-config-bypass.test.ts
npm run test:e2e -- --project=portal tests/e2e/portal-help-flow.spec.ts
```

For the Playwright example, follow the [Next.js E2E setup](#nextjs-console-and-portal-e2e). The root config starts the app servers in local mode and uses the configured origins in strict mode.

### Unit and UI Jest isolation

The [shared setup](../../config/tooling/jest.runtime-env-isolation.js) clears runner command and lease paths before module loading and around each test. Use a synthetic environment object for runner fixtures. Mock external requests with a test transport or a fetch spy. Local servers must bind explicitly to `127.0.0.1`, `::1` or `localhost`, and DNS queries resolve only those names. For `resolve*` or `reverse`, use a `Resolver` with only loopback servers. Changing the global DNS servers is blocked. Native fetch refuses automatic redirects, so inspect them with `redirect: "manual"`. Mock fetch in jsdom.

Use a unique directory under `os.tmpdir()` for file fixtures and remove it after the test. Existing checkout fixtures use `.tmp/` and `tests/.tmp/`. `require('fs')` returns the guarded copy, so stub it with `jest.spyOn`; a guard test rejects `jest.requireActual('fs')` and `jest.unmock('fs')`. Run browser launches in the Playwright suite. These guards cover in-process Node APIs and Playwright imports. A subprocess runs its own code and needs its own isolated fixtures. Subprocesses still cannot start a browser binary directly, through a shell or with `fork`, and never receive the host's absolute `GITHUB_*` runner paths or `GITHUB_TOKEN`. The setup also strips inherited `GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE` and `GIT_COMMON_DIR` values from subprocesses. Fixtures can supply their own temporary paths.

### Replay generated property tests

Unit Jest runs a small, fixed sample by default. The [nightly suite](../../scripts/ci/nightly-suites.sh)
runs an extended sample with a seed derived from the tested commit and records both values in its log.
On an authorized test runner, substitute the seed and run count from the nightly log or a failed
property's message. The message also reports the one-based case index and input.

```bash
PROPERTY_TEST_SEED=914 PROPERTY_TEST_RUNS=2048 npm run test:unit -- \
  --runInBand --runTestsByPath tests/unit/ops/nightly-calendar-properties.test.js tests/unit/property-contracts.test.js
```

Both settings take decimal integers. See the [settings](../../tests/utils/seeded-properties.js) for the defaults and valid ranges.

## Hosted suite coverage

The [delivery checks](../../DELIVERY.md#checks) describe the ready-PR light gate and the events that run the full suite, including database tests, builds and browsers. The command references for affected and full verification are `npm run ci:local:impact -- --base-ref origin/main` and `npm run ci:local:strict`, respectively. Follow the [workstation verification rules](../../AGENTS.md#commands).

The [hosted selector](../../scripts/ci-hosted/changes.cjs) selects light checks, and local impact verification reads the [deploy surface registry](../../config/ci/deploy-surfaces.json). Application tests live by suite in [`tests/`](../../tests). Database contract tests live in [`supabase/tests/pgtap/`](../../supabase/tests/pgtap), and the [pgTAP runner](../../scripts/tests/run-pgtap-cloud.js) implements the root pgTAP command.

The [suite inventory](../../scripts/ci-hosted/suite-coverage.cjs) on Unit Jest shard 1 compares tracked
test files, runner configurations and npm commands with native file listings. For Playwright it checks
the schedules and required jobs in [`main.yml`](../../.github/workflows/main.yml)
and the [shard commands](../../scripts/ci/nightly-suites.sh). Browser specs must appear in a hosted or
extended Playwright listing before the separate post-DEV report is counted. The Console and Portal
listings use the same generated operator and sender roles that the nightly job provisions on its
disposable backend. Listing requires no database.

Every Playwright browser leg in the [hosted workflow](../../.github/workflows/main.yml) runs through the
[terminal runner](../../scripts/ci-hosted/playwright-terminal.cjs), either directly or through a
[browser task](../../scripts/ci-hosted/tasks.cjs). It lists the selected case IDs, runs the suite with a JSON
report and fails unless each selected ID has exactly one passed terminal result. Missing, unexpected,
duplicate, skipped, retried and interrupted cases all fail. The suite inventory rejects a public-ci step
or browser task that starts Playwright without this runner. The one exception is the Console V2
visual task below, which runs its workspace command inside the pinned image.

Console V2 visual comparison runs the [visual config](../../apps/console-v2/playwright.visual.config.ts)
through `node scripts/ci-hosted/tasks.cjs visual-compare` in the `console-v2-visual` job and in the
nightly `portal-fieldops-v2` shard. The task runs the workspace `test:visual` command in the
digest-pinned Playwright image, so every run uses the same Chromium build and fallback fonts. Every
tracked visual spec must appear in the config's listing. `node scripts/ci-hosted/tasks.cjs visual`
regenerates the snapshots through the workspace update command, which remains
[maintenance tooling](../../config/ci/nightly-out-of-scope.json). The manual visual-baselines job runs it.

The first Ui Jest shard shares its locked dependency setup with Typecheck. Each
runs for its own set of affected inputs. The suite inventory checks that the
Ui Jest shards partition the whole suite, and the gate requires every selected
shard to finish and report its test files.

Console V2 seed mode uses the app's fallback fonts so browser tests can run with
external requests blocked.

Wire new suites into an existing CI job where their dependencies are available.
The [suite exemption list](../../config/ci/test-suite-quarantine.json) is empty. CI rejects
uncovered entries, expired exemptions and selectors that no longer cover a suite.

For a [proven flake](../../config/ci/ui-flake-quarantine.json), use a project-specific runner
`test_id`, an exact file in `spec_pattern`, and a `category`. Supply `flake_proof` as a GitHub Actions
run URL or an object containing identical full `passed_sha` and `failed_sha` values. Reviewers
verify the linked run or same-commit evidence. The [evaluator](../../scripts/ops/ci/ui-flake-quarantine.js)
accepts one `{test_id, file, status}` record per execution. Only `passed` and `failed` are terminal.
See [Delivery](../../DELIVERY.md#test-policy) for expiry, ownership and runner integration.

The hosted database shards copy the synthetic provider into their disposable
Edge stack. The outbound queue tests configure an exact reserved HTTPS URL
through the ordinary provider workflow. Only the hosted CI identity can route
it to the fixture. Outbound dispatch still enforces tenant policy and applies
the ordinary timeout, retry and finalization rules.

### Provider certification

Dispatch `operation=provider-certification` in the [scheduled workflow](../../.github/workflows/scheduled-security-health.yml)
on `main`. It has no schedule. It executes the
[two registered suites](../../config/ci/provider-certification.json) against provider sandboxes
using a disposable PostgreSQL fixture for adapter settings. PRs and merge groups exercise the
secret-free runner contract in Unit Jest. The live workflow reports separately from `ci-gate`.

Configure the `provider-certification` GitHub environment for the default branch only. Define
the following names as environment secrets and keep those names unset at repository and
organization scope. For each provider, verify the vendor's sandbox origin before recording
it as `*_APPROVED_ORIGIN`. Set `*_ORIGIN` to that same HTTPS origin. The runner requires an
exact match and sends the request only to the registered path on that origin.

| Provider | Environment secrets | Account and fixture |
| --- | --- | --- |
| 360dialog | `CERT_360DIALOG_ORIGIN`, `CERT_360DIALOG_APPROVED_ORIGIN`, `CERT_360DIALOG_API_KEY`, `CERT_360DIALOG_RECIPIENT` | Use a sandbox key tied to a dedicated, project-controlled WhatsApp test number. The sandbox quota is 25 requests. If the freeform window has closed, reopen it from that test number before dispatch. |
| LogesTechs | `CERT_LOGESTECHS_ORIGIN`, `CERT_LOGESTECHS_APPROVED_ORIGIN`, `CERT_LOGESTECHS_COMPANY_ID`, `CERT_LOGESTECHS_USERNAME`, `CERT_LOGESTECHS_PASSWORD` | Require a vendor-confirmed, no-charge sandbox under its own HTTPS subdomain with the legacy by-email shipment endpoint, a dedicated company and customer login, and disabled delivery, notifications and billing. The public API reference describes API-key authentication on a different endpoint. |

Missing credentials, skipped assertions and missing message or shipment receipts fail the
provider job. Its `result.json` records the commit, run attempt and assertion count without
storing raw provider or Jest output. Record both passing artifacts on
[#134](https://github.com/MasarX/masarx-platform/issues/134) before removing the suite
quarantine and before the first production release.

### FieldOps native Android

The [main workflow](../../.github/workflows/main.yml) runs both Android Detox jobs in the
[full suite](../../DELIVERY.md#checks). Both jobs feed `ci-gate` and use KVM-backed emulators.
A successful scheduled or manual signed build on `main` also runs the smoke against that build's artifact.
Stored signed builds last seven days. When all of them have expired, dispatch `main.yml` on `main` with `operation=fieldops-android`:
it then accepts the merged pull request's `ci-gate`, because the full suite cannot pass without a stored build.
Both jobs install the root workspace Detox and Jest dependencies through the
[shared CI dependency action](../../.github/actions/ci-workspace-dependencies/action.yml).

Both jobs verify the pinned Emulator and system-image archives against Google's
published checksums before unpacking them. The persisted-writes job uses the same
verification for its SDK Platform, Build-Tools, NDK and CMake archives. An invalid
download stops setup before the APK build or installation and identifies the
affected package in the job log.

The smoke job checks the signed Android CI artifact's commit, tree and APK hashes,
then installs both APKs and checks that a clean launch using the system theme opens
the native sign-in screen. Its record includes the stored theme mode or its absence
and the emulator's night-mode setting.

The signed-in job boots the Android emulator while it starts and seeds the
[shared disposable backend](#disposable-backend-for-signed-in-journeys).
The job logs separate timings for startup and boot. Both must succeed before FieldOps
builds the Android release bundle and Detox instrumentation with that backend's public configuration.
The job reports available disk blocks, inodes and memory before Gradle and again on failure.
Gradle failures include a bounded, redacted diagnostic with the exception causes.
The APKs embed the generated public fixture config. The job checks that both APKs
have matching test signatures and forwards the job-local API port with `adb reverse`.
The test APKs and the fixture connection and credential files stay in the job.

Each fixture case starts at native sign-in after a fresh app install and uses its own database baseline.
The shared fixture uses the versioned onboarding RPCs and authenticated readback
to complete and verify the first driver's readiness during job setup.
Detox signs in as generated drivers. It checks persisted registration, shift, location,
and parcel scan writes with enforcement off. The location case accepts the Android foreground
permission prompt and supplies a generated fix through a separate fixture APK using the same
Google Play services location client as Expo. It verifies the visible confirmation, one successful
location write request, and the persisted route-stop row. The fixture APK stays in the emulator job.
The suite then enables and verifies enforcement for the generated tenant. With
the second driver's pre-shift checks still incomplete, it verifies the readiness
prompt, the separate device-registration refusal, the disabled Start shift
control, and unchanged device, session, location, and scan counts. It completes
and verifies the second driver's onboarding before repeating the refusal and
persistence checks from a fresh app install. The workflow uploads the case outcomes and redacted failure messages,
Detox logs, and captured Android view hierarchies. The native and browser journeys
share the case record format. Native records identify the first failing stage and
matcher and can report RPC status codes from the disposable gateway. The smoke job includes failure
screenshots. The fixture job renders a redacted layout from the captured hierarchy
without exposing input or keyboard pixels. The disposable backend stops after the run.

## Test Suites

### 1) Unit Tests (no DB)

Fast, isolated checks for Node modules and tooling.

```bash
npm run test:unit
```

Use this when editing scripts, plan tooling, or small helpers.

The [renderer unit regression](../../tests/unit/edge/label-renderer-startup-imports.test.js) and [hosted Edge preview](../../scripts/edge/verify-label-renderer-preview.cjs) render the locked Noto Sans Arabic WOFF fixture into a PDF with an embedded TrueType font. The Edge renderer embeds TrueType assets whole and converts TrueType WOFF 1 assets to standalone TrueType before embedding. Other asset formats and the Node label tools use the [font subset adapter](../../supabase/functions/_shared/pdf-fontkit.mjs). Every renderer response includes an `x-correlation-id`. A font embedding or PDF save exception returns a classified job failure without uploading a PDF. The [hosted Arabic label journey](https://github.com/MasarX/masarx-platform/issues/514) also checks shaping and right-to-left order.

Unit Jest and the DEV dry-run use pinned Deno and
[verify its esbuild archive during setup](../../scripts/edge/prepare-frozen-lock-fixture.sh).
The Lint Edge preparation check on Unit Jest shard 1 uses the same fixture.
The suite serves that archive and a synthetic package built with the runner's
`tar` command on loopback. It checks cache and bundle mode, including rejection
of missing entries and bad integrity. The integrity cases check that Deno
requested the fixture tarball. Cache mode reports the checksum mismatch and
bundle mode reports that it could not resolve the package.

To run just this file outside Actions, use an authorized Linux x64 test runner
with the [pinned Deno version](../../scripts/edge/install-pinned-deno.sh) on
`PATH` and the repository's npm dependencies installed. Run this from the repository root.

```bash
fixture_env=$(bash scripts/edge/prepare-frozen-lock-fixture.sh) &&
  eval "$fixture_env" &&
  npm run test:unit -- --runTestsByPath tests/unit/ops/edge-frozen-lock.test.js
```

The deploy workflow structure cases need neither Deno nor the archive.

---

### 2) pgTAP (schema + RLS verification)

When hosted CI selects database coverage, the from-zero build and six pgTAP
shards upload their reports. `ci-gate` lists the results in its job summary and
fails if the build or shard reports do not prove complete pgTAP and integration
coverage.

For an exact-commit database proof, manually dispatch the [main workflow](../../.github/workflows/main.yml) on the branch with `operation=hosted-ci` and `suites=pgtap` to run the from-zero replay and all six shards under the `pgTAP dispatch gate` check.

The from-zero build runs the [rollback SQL suite](../../supabase/rollback/tests)
on disposable copies taken immediately after the corresponding forward
migrations. The build checks the inverse with pgTAP and verifies each expected
refusal before applying the remaining forward migrations to the original
database. `ci-gate` requires every rollback result.

The pgTAP command requires an isolated PostgreSQL test database with the Supabase schema and fixtures. The readiness check verifies the endpoint before the runner uses it for setup and tests. Each file gets one attempt. Deadlocks, serialization failures, lock timeouts and statement timeouts fail that attempt immediately. See the [test policy](../../DELIVERY.md#test-policy) for hosted shard coverage.

Procedural fixtures return TAP rows from a transaction-scoped test function
using PL/pgSQL's [RETURN NEXT or RETURN QUERY](https://www.postgresql.org/docs/current/plpgsql-control-structures.html#PLPGSQL-STATEMENTS-RETURNING).
The database lint job rejects discarded pgTAP results. The shard that runs
the Mobile V2 write fixture verifies that an isolated copy with one forced
failure reports the assertion by name and is rejected by the shard runner.

After replay or a [verified restore in the opt-in benchmark](../../DELIVERY.md#test-policy), each hosted shard uses the `postgres` migration login to create and verify the previous UTC period for each time-partitioned table in one transaction. It does this before running pgTAP or taking the integration snapshot, so both suites can insert fixtures that cross a week or month boundary. [Partition lookback SQL](../../scripts/ci-hosted/partition-lookback.sql)

```bash
ENV_FILE="${DISPOSABLE_ENV_FILE:?}" npm run test:pgtap:local
```

Covers (examples):
- Table/partition presence and invariants
- Required RLS enablement and policies (user-facing tables)
- Resolver/ladder expectations where applicable

Hosted CI replays migrations from zero and checks `PUBLIC EXECUTE` in the Data API schema (`api`) and its application support schema (`public`). Internal schemas such as `workflow_handlers` have separate caller contracts and require their own catalog review before this guard can cover them. Revoke `EXECUTE` from `PUBLIC` and any unintended roles by exact signature when creating a function, then grant it only to intended callers. [Hosted function privilege guard](../../supabase/tests/pgtap/045b_public_function_execute.sql)

---

### 3) Integration Tests (Jest)

Integration tests exercise workflow orchestration, settings, policies, webhook intake and worker flows against a disposable Supabase stack. With the isolated backend settings below, run the Jest suite with `npm run test:integration`.

The [integration runner](../../scripts/tests/run-integration-cloud.js) preserves caller-provided `RUN_*` values when loading an environment file, including in override mode. Its child processes inherit the resolved environment.
It reports fixture bootstrap and Edge readiness failures as setup failures before launching Jest. When the selection includes Edge specs, a read-only `api-gateway` request checks the Edge runtime. Setting `EDGE_DEPLOY_SKIP` or `VERIFY_SKIP_EDGE_DEPLOY` then fails setup. To run with Edge deployment skipped, select only non-Edge files with `--runTestsByPath`. A Jest failure ends the run on the first attempt.

The RLS and Data API boundary tests run whenever Jest selects their files. Use an isolated backend.
RLS tests require `DATABASE_URL`. Data API boundary tests require `SUPABASE_URL` and `SUPABASE_ANON_KEY`.
Missing settings fail the affected suite. The hosted integration shards supply these settings from their disposable Supabase stack.

The six **Database pgTAP** jobs and the from-zero build divide the Jest integration
inventory between them. The shards use pristine Supabase snapshots after pgTAP.
The build uses a snapshot taken before k6 and activated after k6 finishes. Hosted CI uses
`test:integration:cloud`'s runner and shares its [Jest configuration](../../config/tooling/jest.config.js)
with `test:integration`. The CI gate checks that every suite reports exactly once
and applies only the [file-specific runner exceptions](../../config/ci/hosted-integration-exceptions.json).

The [Arabic shipment label test](../../tests/integration/label/arabic-render.test.js)
uses the hosted loopback stack and the locked Noto Sans Arabic font. It checks
connected glyphs and right-to-left positioning in the stored label PDF.
For an HTTP failure, open the reporting job's summary artifact and find the
request ID, scrubbed response and timestamped Edge Runtime and Kong logs under
`labelRenderFailure` in `pgtap-diagnostic.json` or `backend-diagnostic.json`. Match the request ID to Kong's
access row to read the upstream status and response time.

For failed files in the integration inventory, `failedSuiteFunctionLogs` contains Edge Runtime and Kong logs
for the Jest start and end times. If these times are missing or identical, as on some teardown failures,
capture uses the [reporter's](../../scripts/ci-hosted/jest-file-wall.cjs) file interval after validating
the complete timing inventory. Files without a usable interval are omitted.
The driver signup test reports policy restoration failures separately from request failures.
Edge rows keep request dispatch and worker
boot, retire and termination lines. Kong rows keep `/functions/v1/` routes and the status and timing row for
requests tagged with `x-masarx-test-request-id`. The capture covers at most the first 5 failed files and keeps
the last 400 matching lines per service for each file; earlier lines are dropped.
Before storage, the shared CI sanitizer redacts secrets, tokens and email addresses (also percent-encoded or on
internationalized domains). The capture then redacts IP
addresses, URL hosts (including any user name and password) and `host`, `server` and `client` field values.
Other bare host names, such as `connecting to name:9000`, are kept.

The [simulated provider webhook cases](../../tests/integration/provider-webhook-simulated-edge.test.js)
send synthetic signed deliveries to the disposable Edge URL and check the
persisted intake, workflow and audit outcomes. They require the disposable
stack because signature rejection evidence is append-only. The
[provider queue suite](../../tests/integration/outbound-queue.test.js) checks
that configuring a private destination leaves the operation and queue state
intact. Vendor certification is tracked separately in [#134](https://github.com/MasarX/masarx-platform/issues/134).

The [Studio integration tests](../../tests/integration/integrations/studio-server-native.test.js)
sign in through the disposable stack's loopback gateway. They check that Integration
Plugin Studio parses a nested webhook sample without saving a draft and Resource
Import Studio reads a prepared import run. Both Studios use the Edge worker's
configured gateway. On a projection or import RPC failure, use the correlation
ID to find the structured log and its allowed upstream error code.

---

### 4) Edge Smoke Tests

Hosted pull request CI runs Lint and Unit Jest for changes confined to the startup and smoke verifiers and their unit tests. Unit Jest covers DEV preflight, DEV smoke responses and staging startup with simulated HTTP responses.

Dispatch `operation=dev-edge-startup` in the [scheduled workflow](../../.github/workflows/scheduled-security-health.yml) on `main` after its push deployment succeeds. The job records the frozen upload run, attempt, job and commit, then checks the expected preflight status and a Supabase tracing header for every enabled DEV Edge function. It uses only `OPTIONS` with the DEV anon JWT where gateway verification requires it. Each request has a 5-second timeout. Network failures and HTTP 502, 503 or 504 without `sb-error-code` allow up to two retries, after 250 ms and 500 ms. The tracing header is for diagnostics. The handler response check below provides invocation evidence.

After a successful DEV Edge upload, the [deploy workflow](../../.github/workflows/main.yml) sends each request declared in the [Edge registry](../../config/edge/functions.json) once. It checks the status and a handler-owned JSON field on each safe request. A mismatch fails the database job before dependent app deploys. The job summary records the function, HTTP status, duration and outcome, or the registry's reason for excluding the function. Request and response payloads stay out of the summary and logs.

Separately, the full [hosted CI workflow](../../.github/workflows/main.yml) runs `test:edge-smoke`,
`test:qa:cases`, and both `:cloud` aliases in the existing Database pgTAP job.
The [smoke and QA runner](../../scripts/ci-hosted/integration.cjs) uses the disposable loopback Supabase stack, a generated webhook
source and renderer credentials, and QA smoke cases replayed from migrations.
Hosted QA requires enabled cases and fails if any case is skipped or fails.

---

### 5) Load Tests (k6)

Load performance is the manual `load-performance` operation of the
[scheduled workflow](../../.github/workflows/scheduled-security-health.yml). The [full hosted CI suite](../../DELIVERY.md#checks) runs
the same scenarios in the database-build job. Each run uses a disposable
loopback Supabase stack with generated data and uploads commit-bound metrics
and threshold comparisons.
See [load performance validation](../tests/workflows/load-performance.md)
for the profile, limits and baseline evidence.

For an isolated test stack, run the scenario with the stack’s generated settings in the environment.

```bash
ENV_FILE="${DISPOSABLE_ENV_FILE:?}" npm run test:load -- --scenario=partition-performance
ENV_FILE="${DISPOSABLE_ENV_FILE:?}" npm run test:load -- --scenario=webhook-ingest-http
```

Notes:
- Docker is preferred. When Docker is unavailable, the runner builds a local xk6 binary (requires Go) and executes the scenario with the same env-driven knobs.
- `partition-performance` cleans up inserted `LOAD-<run_id>-*` shipments by default during teardown. Set `PARTITION_CLEANUP=0` only when you explicitly want to preserve rows for debugging.
- Summaries are written under `tmp/` (for example `tmp/load-partition-performance-summary.json`).

---

### 6) Frontend UI/E2E (Console + Portal)

Frontend quality gates run with Jest UI tests and Playwright E2E.

```bash
npm run lint:frontend
npm run test:ui
npm run test:e2e -- --workers=1
npm run test:e2e:landing
```

#### UI component tests

The UI Jest suite uses jsdom, Testing Library, and `ts-jest` with `tsconfig.jest.json`. Its setup adds `jest-dom` and `jest-axe` matchers and supplies missing browser APIs such as `TextEncoder`, `TextDecoder`, `ResizeObserver`, and `matchMedia`. [Jest UI config](../../config/tooling/jest.config.ui.js) · [UI setup](../../tests/ui/setup.ts)

Use `renderWithIntl()` for components that need translations, React Query, or toasts. It wraps Testing Library's `render()` with `NextIntlClientProvider`, `QueryProvider`, and `ToastHost`, and defaults to the merged English UI and Console messages. [Render helper](../../tests/ui/test-utils.tsx)

Jest maps `next/cache`, `next-intl`, `server-only`, and stylesheet imports to module mocks. For component-specific dependencies, mock `next/navigation`, `next/link`, or the relevant `@masarx/api` entry point in the test. [Module mocks](../../tests/ui/__mocks__/)

#### Next.js Console and Portal E2E

The root Playwright config matches specs in `tests/e2e/` by project.

| Project | Spec filename prefix | Local app |
| --- | --- | --- |
| `console` | `console` | Console, port `3001` |
| `a11y` | `a11y` | Console, port `3001` |
| `shared` | `action`, `logging`, `navigation`, `labels` | Console, port `3001` |
| `portal` | `portal` | Portal, port `3002` |

The suite uses zero retries and retains traces, screenshots, and video on failure. The root config defines the timeout defaults, worker defaults, and exact filename patterns. [Playwright config](../../playwright.config.ts)

- Use `E2E_PROJECTS` to select projects. In strict runs (`CI`, `STRICT_E2E_GATE_ENV`, or `E2E_REQUIRE_BASE_URLS`), set an explicit non-loopback, host-root `CONSOLE_BASE_URL` for the `console`, `a11y`, or `shared` projects and `PORTAL_BASE_URL` for the `portal` project.
- For local runs, the root config starts `dev:console:legacy` and `dev:portal` for selected apps at their default local origins. To start the Next.js console manually, run `npm run dev:console`. Match the configured origin to the host and port where the app is serving.
- The extended nightly builds the required Next.js workspaces against its disposable Supabase stack before Playwright starts the compiled apps with their workspace `start` scripts. It uses the hosted worker default because the browser cases provision fixtures in the same database. [Nightly runner](../../scripts/ci/nightly-suites.sh)
- The [nightly browser fixture](../../scripts/ci/nightly-local.cjs) assigns each reader's role at its own scope. A client that stores its own roles array replaces the inherited roles. Before publishing the manifest, the fixture verifies both readers' exact grants and access to the seeded shipment and label. Portal links Labels only with `labels.download`, so the fixture also requests a label job and verifies that the Portal reader can list it; that list is where the reader sees the denied download. A failure reports the step and a safe error category or SQLSTATE.
- To test a built Next.js app locally, use its `build` and `start` scripts and point Playwright at that server's origin.
- For a manually started Next.js dev server, add the browser hostname to `NEXT_ALLOWED_DEV_ORIGINS` in the selected environment. Playwright supplies it automatically to the dev servers it starts. [Origin resolution](../../apps/shared/next-dev-origins.js)
- `E2E_WORKERS` sets the worker count. `E2E_WEB_SERVER_TIMEOUT_MS`, `E2E_TEST_TIMEOUT_MS`, and `E2E_EXPECT_TIMEOUT_MS` configure the startup, test, and assertion timeouts. The test timeout is capped at 120 seconds. `E2E_FORCE_CLEAN` replaces existing local app listeners and clears their Next.js caches before startup.
- The root config leaves out the specs that only a hosted signed-in job can run, because they need its served build SHA and generated credentials. `hostedSpecs` in [signed-in-journeys.cjs](../../scripts/ci-hosted/signed-in-journeys.cjs) lists them by preview-sweep mode, and that hosted job runs them. [Ownership test](../../tests/unit/ops/hosted-signed-in-ownership.test.js)
- A spec that needs a signed-in user calls `provisionGeneratedIdentity` with a role. It creates one confirmed user with a runtime-generated password in its own organization, client and sender. It writes only to a loopback database and Auth service, with `E2E_ALLOW_MUTATIONS=1` and `SUPABASE_SERVICE_ROLE_KEY` set, as in the nightly extended job. [Generated identity helper](../../tests/e2e/utils/generated-identity.ts)

Use the [E2E utilities](../../tests/e2e/utils/) for sign-in and sessions (`auth.ts`, `session.ts`), test accounts (`demo-accounts.ts`), origins and route prefixes (`base-urls.ts`, `base-paths.ts`), navigation and route coverage (`navigation.ts`, `coverage-routes.ts`), performance assertions (`performance.ts`), and runtime error checks (`error-guards.ts`, `runtime-errors.ts`).

After the asserted route is ready, call `captureRouteEvidence(page, assertedLocator, { role, route, ledgerState })`. Pass `rows` or `empty` for the pickup ledgers and Portal shipment list. Omit the field for Dashboard and Dispatch. [Evidence helper](../../tests/e2e/utils/evidence.ts)
Tag identity and record fields with `data-evidence-mask`. The helper requires `context-identity` on every route, `dashboard-identity` on Dashboard and `record-id` for populated pickup ledgers. For populated Portal shipments, pass the asserted reference locator, which the helper masks. It attaches a masked viewport PNG as `route-evidence-image` and its JSON entry as `route-evidence-record`.

When the asserted element fails the in-view check, the `console-journeys` artifact contains a `*-not-in-view.json` record with the route case, variant, viewport dimensions, element bounds and intersection ratio.

If a hosted Portal shipment-detail checkpoint fails, the `portal-shipment-detail` artifact records the failed and completed checkpoints, navigation status and interruption, and bounded route and record observations in `portal-detail-failure.json`. The journey saves a failure screenshot only while the expected Portal document is open and the mask checks pass. Fixture setup and sign-in run before these checkpoints. [Shipment-detail spec](../../tests/e2e/sender-shipment-detail.spec.ts)

For the protected DEV journeys, pass the verified Console and Portal build SHAs as `E2E_CONSOLE_SERVED_SHA` and `E2E_PORTAL_SERVED_SHA`. The route records keep `servedSha` and `checkoutSha` as separate fields. The pull-request preview fixture runs from the checked-out source and supplies no deployed SHA. [Protected journey binding](https://github.com/MasarX/masarx-platform/issues/1183#issuecomment-7284078239)

Supply the Portal case inputs through the existing `E2E_SWEEP_CREDENTIALS_FILE`. The `sender_user` and `sender_user_other` accounts each need a different `scopeId` and one visible shipment with its `shipment.tracking_number`. The `sender_user_empty` account needs its own scope with an empty list. Each populated case confirms its own reference and checks the other reference is absent. The journey uses accounts and shipments seeded before it starts.
Use a sweep configuration with automatic screenshots, traces and video disabled.

The deploy surface registry uses the Playwright project, repository-relative spec path, and full test title for each browser diagnostic case. Include any enclosing describe titles, joined with ` › `. Hosted unit CI checks those selectors with Playwright's test listing, which requires no browser or app server. With the project dependencies installed, run `node scripts/ops/ci/deploy-surface-registry.js --validate-browser-cases` to check the registry directly. [Deploy surface registry](../../config/ci/deploy-surfaces.json) · [Playwright CLI](https://playwright.dev/docs/test-cli)

#### Landing E2E

The `landing` project covers `tests/landing-e2e/`. By default it uses one worker and starts `dev:landing` locally with a preferred port of `3333`. Use `LANDING_BASE_URL` to select an existing environment or `LANDING_E2E_PORT` to set the preferred local port. `LANDING_E2E_WORKERS` accepts integers from `1` through `4`. [Landing Playwright config](../../playwright.landing.config.ts)

The hosted browser job uses dedicated loopback configurations for [synthetic Landing E2E](../../scripts/ci-hosted/playwright.landing.config.cjs) and [Console V2 seed-mode axe](../../scripts/ci-hosted/playwright.console-a11y.config.cjs). Qualify full Next.js Console and Portal E2E separately with the origins above.

Each hosted browser step starts its own app server and egress guard from the Playwright configuration. Server startup, Playwright discovery and test execution share the workflow step limit, with 15 seconds reserved for cleanup. Cancellation during discovery stops the listing before any test can launch. The step waits for both processes to stop and checks that both ports can be bound again. The [CI timing sample](../../.github/ci-timings.json) records the basis for the axe deadline.

The [egress guard](../../scripts/ci-hosted/deny-egress.cjs) replies with HTTP 403 to CONNECT requests. If a client resets that connection, the guard closes only that socket and continues to deny external requests. Unexpected socket errors still fail the step.

Landing specs inherit the test timeout from their Playwright config. The hosted log names each test when it starts. Its worker number identifies the named steps that follow.
The hosted config also bounds idle worker shutdown and the whole suite. On a deadline the log names the active test and its named step when available, or the last test a worker completed. The browser job has a separate process deadline for a Playwright command that cannot shut down.

#### Disposable backend for signed-in journeys

On a Linux GitHub-hosted job, check out the tested commit, use Node from
`.nvmrc`, and install the locked workspace dependencies. Run
`node scripts/ci-hosted/disposable-backend.cjs start` once in that job.
The command starts a loopback-only Supabase stack from pinned images,
replays and verifies the checkout's migrations, and starts PostgREST
against the migrated database. It writes
`$RUNNER_TEMP/disposable-backend/connection.env` with mode `0600`.

The hosted browser job adds `--download-signer` to start the pinned Edge Runtime
with the checkout's `ui-resource-download` function. The function calls Storage
through the stack's internal gateway and returns signed URLs through the same
loopback gateway the browser uses for Supabase. Startup verifies that the signer
answers through that gateway before publishing the connection file. If the probe
gets an unexpected HTTP status, startup reports the status and discards the
response body.

Each signed-in browser shard starts `label-designer-assets` and `label-renderer`.
The renderer keeps Supabase JWT verification enabled. Each backend run generates
its own renderer signing key and scoped JWTs and keeps them out of the browser
connection file. Before publishing that file, startup uses the gateway JWT to
check that the renderer rejects a request without a signed invocation token.
If this probe fails, the `label renderer probe` line identifies the phase,
elapsed milliseconds and HTTP status when available. A timeout can occur
while awaiting headers, reading JSON or cancelling an unexpected response.
Before teardown, startup counts observed gateway timeouts, worker boot
failures and shutdowns, and container exits since the probe began. Missing
counters mean capture was unavailable. The probe still runs once with a
five-second deadline, and failure prevents publishing the connection file.

The Console operator label print journey uses the real shipment command and a
generated operator, shipment and synthetic shipping template bound across
tenant, client and sender scopes. The runner
starts the leased API Caller for the print workflow's committed renderer job
because disposable databases pause cron. Console signs the output via
`ui-resource-download` and downloads it in the shipment page. The journey checks
the PDF MIME type, header and job-ID filename, then matches the download to the
succeeded job and active shipment label version in PostgreSQL. It retains only
masked route screenshots and their metadata for desktop and phone in light and
dark. [Console label print spec](../../tests/e2e/operator-label-print.spec.ts)

The same step runs the Console Shipments one-search check in those four
projects, left to right and right to left. It seeds generated shipments older
than every other shipment in the operator's fixture tenant, so they sort past the
first page in any file order, checks that the list has one
search field, checks on desktop that the first row starts within 900 px, and
finds a seeded tracking number through the Shipment search.
[Console Shipments one-search spec](../../tests/e2e/operator-shipments-one-search.spec.ts)

The Portal shipment detail case uses this backend during full CI. A generated sender
reads the seeded timeline in order and sees a refusal for a shipment belonging
to another sender in the same tenant. The other sender's tracking reference must
be absent from the page HTML. The case follows the proof link through the Portal
route and signer, then checks the Storage origin, exact signed path for the
shipment's seeded proof object, MIME type, byte count and SHA-256. The workflow
retains masked Arabic captures for desktop and phone in light and dark.

Source that file with `set -a; source "$RUNNER_TEMP/disposable-backend/connection.env"; set +a`
inside fixture steps. It exports `DATABASE_URL`, `DATABASE_URL_DIRECT`,
`SUPABASE_URL`, `SUPABASE_ANON_KEY`, and `SUPABASE_SERVICE_ROLE_KEY`.
Create generated users with the Auth Admin API and seed generated domain
data through the existing fixture helpers and RPCs. Pass only the endpoint,
anon key and the role's generated sign-in inputs to the test app or test
process as needed. Keep the connection file and credentials out of logs
and artifacts.

For a tenant invite journey, set the job's deployment identity to
`DEPLOY_ENV=ci` and set `CI_INVITE_CALLBACK_ORIGIN` to the canonical
loopback origin of the root-served Console before starting the disposable
backend. The backend supplies that origin to Supabase Auth, writes a copy of
the recovery template scoped to that callback and starts pinned Mailpit on
loopback. It verifies mailbox readiness before adding `CI_INVITE_MAILBOX_URL`
to the disposable connection file.

In full CI, the [signed-in browser workflow](../../.github/workflows/main.yml)
uses the existing Console build and Chromium to run `npm run test:e2e:tenant-invite`.
The invite step sets `E2E_ALLOW_MUTATIONS=1` and `E2E_MUTATION_ENV=dedicated`
for the shared generated manager fixture. The dedicated Playwright
configuration starts Console at the callback origin
with the disposable Auth endpoint. The browser tests generate accounts at
runtime, check that mailbox acceptance creates an Auth session while tenant
access awaits manager confirmation, then verify the recipient's tenant
identity after confirmation. A second case verifies that an already accepted
link is refused and the fresh browser remains signed out. The invite step
logs result counts and redacted failure messages. Screenshots, video and
traces are disabled. [Mailpit API](https://mailpit.axllent.org/docs/api-v1/)

After startup, the Android Detox job runs `node scripts/ci-hosted/fieldops-fixture.cjs seed`
to create a synthetic tenant and drivers A and B with separate assigned stops
and parcels. The FieldOps driver journey runs
`node scripts/ci-hosted/fieldops-fixture.cjs seed browser` to also create a
dedicated failed-delivery driver and a rider, each with an in-progress route,
assigned stop and parcels. The browser seed also provisions a supervisor with
access to the Supervisor Home tab and a pending route review. A second generated
tenant has its own pending review for the isolation check. Both modes provision
a warehouse operator with a generated bay in the fixture tenant, and
verify the effective stop scan policy for every driver they create in the
generated shipment's sender, client and branch context. The seed prints only
opaque IDs. Test harnesses read sign-in inputs and parcel barcodes from the
mode-`0600` file `$RUNNER_TEMP/disposable-backend/fieldops-fixture.json`.

Set the generated tenant's attestation mode with
`node scripts/ci-hosted/fieldops-fixture.cjs attestation enforce` or
`node scripts/ci-hosted/fieldops-fixture.cjs attestation off`. The command
uses the fixture's tenant and verifies the resolved value as drivers A and B,
with and without the generated branch, for device registration, location
pings, scan recording and session opening. The browser lane selects
`off` for its web fixture. Native test jobs can select the mode required by
their case.

Run `node scripts/ci-hosted/disposable-backend.cjs stop` in an always-run
cleanup step in the same job. It removes the stack, volumes, network and
connection file, including the seeded accounts and records.
[Supabase CLI](https://supabase.com/docs/reference/cli/supabase-start) ·
[Auth Admin API](https://supabase.com/docs/reference/javascript/auth-admin-createuser)

The [shipment-change journey](../../.github/workflows/main.yml)
starts Console and Portal against the disposable backend. Each case generates a
tenant operator and shipments. The tests check persisted amendments, soft
cancellations, the expired cancellation guard and audit attribution. The
specs run in the `console` leg of the [full suite](../../DELIVERY.md#checks).
Each Portal cancellation case runs once with fresh fixtures and zero retries.
Failure artifacts retain the tested commit, screenshots and a redacted
Playwright action trace for one day. The trace omits network and
credential-bearing fields.

The [whole-delivery journey](../../tests/journey-e2e/shipment-journey.spec.ts)
follows one shipment through every app. A sender creates it in the Portal, a
customer sees it as pending, an operator plans the route and assigns a driver
in Console V2, the driver delivers with a photo and a signature, and the
customer opens the proof. Labels come from each app's own message files, so a
wording change does not break it. It runs in Arabic on the `fieldops` leg and
in English on the `console` leg.

The [signup journey](../../tests/journey-e2e/tenant-signup.spec.ts) uses the same
builds. The disposable fixture enables automatic approval for generated accounts
and disables invitation email. The test checks public and signed-in status after
approval, exhausts an unrelated account's status allowance through the same
Portal server, and verifies the owner can still refresh before receipt expiry.

To run these journeys on your machine, start a disposable backend that also serves
`public-shipment-tracking` and `tenant-signup-intake`, with `PUBLIC_EDGE_LOCAL_QA_ENABLED=1` and
`PUBLIC_EDGE_LOCAL_CORS_ALLOW_ORIGINS` set to the landing address in
[apps.ts](../../tests/journey-e2e/apps.ts). Build the Portal in the language
you want, Console V2 with `VITE_USE_SEED=false`, and the FieldOps web export.
Run the [fixture](../../scripts/ci-hosted/delivery-journey-fixture.cjs), then
run Playwright with the [journey configuration](../../playwright.journey.config.ts).
The two `Follow one shipment` steps in the workflow show every setting.

Two steps still use the fixture because the apps do not offer them: it grants
the sender permission to create shipments, and the test attaches the recipient,
whose phone number tracking asks for.

The [FieldOps driver journey](../../.github/workflows/main.yml)
tests password sign-in, same-tenant assignment isolation, stop read-back
and parcel scans in the exported FieldOps web app. Its run artifact contains
commit-bound case records and desktop and phone screenshots of the signed-in
Tasks view in English and Arabic, in light and dark. The Arabic capture checks
the assigned task and mirrored row layout.
Journey diagnostics record allowlisted RPC names, HTTP statuses and
database error codes. Failed assertions record their matcher and sanitized
values. Fixture references use opaque IDs. The handheld case exercises the
scanner's keyboard input. The desktop stop read-back also records the
replayed catalog's resolver chain and display field sources.

The driver readiness case begins with seeded onboarding prerequisites and a
blocked health attempt. It submits the fit-to-drive check and matches the saved
clearance and decision IDs after reload. The artifact captures the reloaded
readiness view in English and Arabic on desktop and phone in light and dark.

The desktop-light project selects the loader role through More, opens a
warehouse scan session, and verifies its saved role, device ownership and
session after reload. The same case captures the active session at desktop
and phone widths in light and dark, in English and Arabic.

The desktop-light delivery proof cases use the second generated driver's
assigned stop. They capture parcel confirmation, a photo from Chromium's
synthetic camera, a signature, and a generated recipient code through the wizard.
The refusal cases verify that a stale handover mode or incorrect recipient code
leaves the closeout unchanged. The incorrect-code case also checks the driver's
translated refusal. The successful case verifies the completion receipt and
persisted proof after reloading the stop, then captures it in English and Arabic
at desktop and phone viewport sizes in light and dark. The captures resize the
desktop-light session with its desktop input settings.

The failed-delivery case verifies the saved failure reason, driver note and
audit references after reload. Its case record retains the RPC driver label,
persisted status, outcome, reason code and reattempt flag. The record omits
the note text. The case captures the failed stop in English and Arabic on
desktop and phone in light and dark.

The rider pickup case uses separate same-tenant pickup assignments. It
checks that Rider can open only the assigned pickup, scan its parcel and
confirm handoff. After reload it checks the saved scan, completion event
and workflow and shipment-action IDs. It captures the completed pickup
detail at desktop and phone widths in light and dark, in English and Arabic.

The rider delivery case signs in a generated rider with a separate assigned
stop and recipient code. It selects Rider in More, checks that the same-tenant
drivers' stops are absent, and verifies the rider's delivery proof, completion
event and delivered shipment after reload. The saved proof records the
verification result without storing the entered code. The case captures the
completed delivery at desktop and phone widths in light and dark, in English
and Arabic.

The supervisor decisions case selects Supervisor in More and opens Approvals
from the Supervisor Home tab. It verifies that Approvals and Tasks show only
the signed-in tenant's pending review. After the supervisor requests
clarification, the case reloads and captures the pending review in English and
Arabic at desktop and phone widths in light and dark. It then approves the
review, reloads to verify both pending lists are empty, and matches both
decision receipts to the stored reasons and supervisor actor in the disposable
database.

The [main workflow](../../.github/workflows/main.yml) runs the signed-in job
in the [full suite](../../DELIVERY.md#checks), where `ci-gate` requires the journey
to pass. The strict mobile verifier and the default
FieldOps Playwright project run their own coverage independently of this spec.

The return case marks a generated failed stop as returned, then checks the
route stop, the driver-scoped returns list and the linked audit decision after
reload. It captures the returned list in English and Arabic on desktop and
phone in light and dark.

The `portal` leg runs [Portal sender tracking](../../tests/e2e/portal-tracking-flow.spec.ts)
against its disposable backend. Sign-in uses generated sender accounts. The
test searches by reference, checks the returned shipment and status, and
verifies another sender's reference returns an empty result. The Portal
journey artifact contains masked screenshots from the Arabic, right-to-left
run on desktop and phone in light and dark. A failed signed-in case records its
checkpoint, completed checks and locator observations, with a masked screenshot
when Chromium can capture it.

The policy cases observe the V2 shell's real RPC requests in the signed-in
browser contexts of drivers A and B. The fixture seeds tenant rows for map, scan, POD,
loader, incident, pickup, damage severity and delivery slot. Each case
requires HTTP 200 and the seeded tenant's policy and version IDs. The
artifact keeps the RPC outcome and opaque IDs without the policy values.

#### Console V2 readiness

The [signed-in browser workflow](../../.github/workflows/main.yml)
runs the `@live-readiness` cases in the [full suite](../../DELIVERY.md#checks).
Console V2 uses a live-mode production build with the shared disposable
Supabase stack and a generated platform operator. The fixture adds a shipment
route policy and checks the Label Designer asset function against the job-owned
storage before the browser runs. The cases cover onboarding
readiness, shipment dry-run and creation, the release-proof read, API Gateway
payload generation, and the Label Designer workbench and asset upload. The
readiness step prints one `CONSOLE_V2_CASE` line per case, with its status,
source location, and first error line when it fails. The `console-v2-readiness`
artifact records the same results, with redacted lifecycle browser messages and
shipment table text on the corresponding failures. This is CI coverage against
synthetic data.

- For a local Console V2 server, use `npm run dev:console:v2 -- --port <leased-port>`. [Local setup](LOCAL_SETUP.md)
- For Console V2 production-readiness checks, navigate to each target through visible app controls first: sidebar/shell navigation, command palette, breadcrumbs, row actions, drawer actions, or other in-app links. Direct URL entry is a separate deep-link/legacy-redirect assertion and cannot be the only proof that the route is navigable.
- Treat pgTAP as necessary but not sufficient for Console V2 readiness. Each production-readiness slice also needs frontend route/action tests, Browser-click proof from the operator shell, at least one unbiased frontend lifecycle auditor, and an evidence table covering frontend surface, backend/API/RPC wiring, CRUD/action coverage, Browser status, automated tests, gaps, fixes, and final verdict.
- Use the [signed-in browser workflow](../../.github/workflows/main.yml) for Console V2 `@live-readiness`. The Console job sets `E2E_CONSOLE_LIVE=1` and `VITE_USE_SEED=false` and provisions a disposable backend. Verify the observed RPC traffic and resulting state. The seed smoke command `npm --prefix apps/console-v2 run test:e2e:console` excludes these cases. [Console V2 Playwright config](../../apps/console-v2/playwright.e2e.config.ts)
- For Console V2 and Landing, Playwright results only support the [deployed UI review](../../DESIGN.md#review-and-sweeps). Confirm browser clicks against a backend-backed runtime with API or RPC evidence and persisted results. Seed, demo, mock or synthetic rows, in-memory adapters and toast messages alone cannot establish production readiness.

#### FieldOps manual checks

Run these checks in the running FieldOps app with synthetic data. The [verification guide](VERIFICATION.md#core-journeys) lists them with the automated journeys.

##### Live route ETAs

For live route ETAs, use a synthetic route whose last open stop is just after midnight in the organization's time zone while its UTC instant is on the previous day. Open Route and Today in English and Arabic. The last stop's ETA on Route and the finish ETA on Today should show the same local time in the app language. On Route, sort by SLA and verify the after-midnight stop follows stops on the previous day. Group by Time window and check that it falls in Morning. Check that a missing or malformed ETA displays a dash and that an invalid display zone shows the localized unavailable label.

##### COD closeout

For FieldOps COD closeout, open proof of delivery for a synthetic stop with no shipment, payment-policy or global currency. In English and Arabic, verify the COD step shows the amount without a currency and asks the driver to contact dispatch before collecting cash. In the disposable database, complete the synthetic stop and verify that the saved action and route totals preserve the unrecorded currency. Reopen the stop and verify the readback asks the driver to contact dispatch to resolve the missing currency. Repeat with a configured global currency and check that the wizard, saved action, stop readback and route totals use that currency.

##### COD currency across screens

For the same stop, check that Route, Today, Map and Tasks use the proof step’s resolved currency, including when a payment policy overrides the shipment currency. With no currency, check the dispatch guidance on Route, Today and Map and that Today and the COD ledger exclude that amount from their totals. Repeat in Arabic and confirm that cash amounts use Arabic-Indic digits.

##### End-of-route cash and cash drop

For end-of-route cash, sign a cash drop for a synthetic single-currency route and verify the hand-back checklist reads the counted amount from the signed handover. For a synthetic route with collections in two currencies, open the checklist in English and Arabic and verify both amounts have their own currency code. Complete the checklist and reopen the saved reconciliation. Each currency should have its own declared amount, counted amount and variance. For a historical handover without a currency on a mixed route, verify the stored count remains visible separately. For a synthetic collection with no currency on either the action or the shipment, compare `route_cash_totals` from the cash-drop resolver and the end-of-route reconciliation. Both should return the same collected amounts, including a separate entry with a null currency. Repeat with a currency in a different action payload branch that has no collected amount. The collection should still have a null currency. In English and Arabic, open the COD ledger and cash drop when the route has only this collection. Verify both headers show that the currency is unrecorded. The cash drop shows the collected amount without a currency, and both screens direct the driver to dispatch and block handover. Capture an envelope photo before entering a count and verify it registers with the route and collection stops and with no currency. Verify the stop's cash proof remains linked to the collection. Record the currency in dispatch, refresh the route, and verify the driver can sign the handover. Verify the end-of-route checklist also directs the driver to dispatch and the cash-drop signer refuses to record a handover until the collection has a currency.

##### Supervisor approvals

For supervisor approvals, use a synthetic tenant account with the active supervisor role, route read access and the tenant permission `fieldops_approvals.decide`. Confirm that a supervisor with route read access alone can read Approvals and has no decision controls. On a pending route change or incident, request clarification with a reason, reload and check that the item remains open with **Clarification requested**. Request clarification a second time and reload to verify the item is still open and both requests were recorded. When the answer arrives, use **Record received answer** and reload to check **Clarification received**. Approve one clarified item and reject another, checking after reload that each has left Approvals and any associated route review task has cleared. Check the labels and feedback in English and Arabic. Verify each receipt against its audit row for the reason or answer, authenticated recorder and server timestamp. Hosted coverage is tracked in [#1704](https://github.com/MasarX/masarx-platform/issues/1704).

##### Cleared dead outbox entries

Use a synthetic driver with an assigned route and a registered device. Trigger a server refusal for a stop action and find the dead entry in the outbox. Try **Clear dead** offline and confirm that the entry stays visible. Reconnect under the same session and clear again. Confirm that the accepted entry disappears, a dead entry without a server rejection stays visible, and unrelated queued actions are untouched.

As a same-tenant operator with shipment and audit log read access, open the shipment timeline. Confirm one discard request with the action, reason, device queue time and server rejection time. Repeat in Arabic. For a rejected departure or other run-only action, use a shipment on that run. Check that an operator from another tenant cannot open the timeline. [pgTAP role matrix](../../supabase/tests/pgtap/0zz_fieldops_dead_outbox_entry_record_2201.sql) · [Outbox unit tests](../../tests/unit/fieldops/mobile-outbox-dead-clear.test.ts)

#### Writing new tests

- Put focused unit tests in `tests/unit/<area>/` with a `.test.js`, `.test.ts`, or `.test.tsx` suffix.
- Put UI component tests in `tests/ui/` with a `.test.ts` or `.test.tsx` suffix. Use `renderWithIntl()` and mock routing or API dependencies where the component needs them.
- Put Console and Portal E2E specs in `tests/e2e/`. Use the project prefix and the `.spec.ts` suffix, for example `console-settings.spec.ts`. Reuse the auth and navigation helpers. Use stable selectors such as `data-testid` and visibility assertions for async surfaces.

