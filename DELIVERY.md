# MasarX Delivery and Release Guide

## Environments

- **CI**: isolated runner-local Supabase/Postgres, Jest/Vitest, and Playwright stacks. Never connect CI to shared environments.
- **DEV**: active integration environment. Every push to `main` that passes the full suite deploys here through [`main.yml`](.github/workflows/main.yml).
- **Staging (`stg`)**: configured and continuous. Every successful `main` train promotes the exact bundle accepted by DEV into staging.
- **Production (`prod`)**: configured and paused. Production deploys require explicit owner approval and a `production-preflight` run of [`main.yml`](.github/workflows/main.yml), which waits for the `prod` environment reviewer.

### Signed-in DEV sweep

- Synthetic DEV sweep roles live in [`config/dev/sweep-roles.json`](config/dev/sweep-roles.json) and are provisioned by `operation=dev-sweep-users` in [`scheduled-security-health.yml`](.github/workflows/scheduled-security-health.yml).
- `operation=dev-sweep-capture` in the same workflow captures signed-in DEV screenshots into bounded workflow artifacts without logging credentials.

#### Enrolled synthetic DEV slots

Run the [slot seed](scripts/deploy/dev-slot-journeys.mjs) inside the private operator process after a completed migration. Use the reviewed checkout with locked development dependencies. The operator must attest a synthetic DEV target from its own trusted inventory, including the canonical enrollment UUID, decimal database system identifier as a string, and full release commit. Never derive the expected values from the connection being checked.

Supply a fresh, dedicated, connected `pg.Client` from this checkout using the existing private migration connection. Keep it bound to one authenticated server session, with a finite connection timeout and no query or parameter logging. The operator supplies `passwords` as a JSON string from its private secret store. Generate a separate random password once for each [journey account](scripts/deploy/dev-journey-accounts.cjs) and retain the same set across retries. Keep all inputs and results in memory, out of command arguments, logs, workflow outputs and artifacts.

```js
import { seedDevSlotJourneys } from './scripts/deploy/dev-slot-journeys.mjs';

async function seedJourneys(db, enrollment, passwords) {
  try {
    const { environment, synthetic, slotId, systemIdentifier, release } = enrollment;
    return await seedDevSlotJourneys(db, { environment, synthetic, slotId, systemIdentifier, release }, passwords);
  } finally {
    await db.end();
  }
}
```

Use the returned `organizationId`, `clientId`, `senderId`, tracking `reference` and `phoneLast3` only in private checks. For Console and Portal sign-in, call `journeyAccounts(slotId, passwords)` in the same process. The slot seed creates only the sweep tenant, its client, senders, tracking fixtures and scoped logins. Auth and application writes commit together. It never resets existing passwords or removes data. On a refusal, inspect the named stage and reconcile any drift before retrying. After a lost commit response, reconnect and repeat with the same inputs. FieldOps and owner accounts remain separate.

### Verify FieldOps driver isolation

After the seed succeeds, call `verifyDevSlotFieldOps(db, enrollment, inputs)` from the [same private module](scripts/deploy/dev-slot-journeys.mjs). Use the same exact five enrollment fields and a dedicated session with a finite query timeout. Close the session in `finally`. The operator must supply the following inputs from trusted inventory for this dedicated synthetic slot.

- `profile` holds the protected browser profile JSON string. `manifest` is the previously verified DEV runtime release manifest object. The proof checks the commit and profile digest before using its HTTPS gateway.
- `passwords` is the unchanged seed secret. `attemptId` is a fresh random UUID v4. `driverPasswords` contains two distinct, newly generated random passwords meeting the sweep password rules. Retain these inputs privately through cleanup.

The proof holds the migration lock, checks the entire seed including each account’s permissions and requires an otherwise empty route inventory. It adds two temporary driver logins and one planned run and stop on the primary synthetic shipment. Both drivers sign in through Auth. The assigned driver must see that exact task through the app’s `resolve_fieldops_tasks_v2` and read its stop. The other must see no tasks and receive the assignment-specific denial for the same stop. Only aggregate booleans are returned.

Cleanup runs even on API failure. It checks ownership and the full shipment fingerprint, removes only the marked route, stop and two accounts, then verifies the seed and absence of driver sessions. It commits removal before rechecking seed permissions, so permission drift fails the proof without restoring temporary accounts. Normal audit and session revocation records remain.

If interrupted, reconnect and repeat with the **same** private inputs before reseeding. The run and stop bind the attempt to the original release and canonical profile digest. A different release, profile, attempt, changed credentials or fixture drift prevents sign-in and removal. Reconcile any drift privately without broad deletes. After success discard the attempt credentials and use a fresh attempt for the next proof.

## Checks

CI/CD has exactly three workflow files, one role each. `scripts/ci-hosted/selfcheck.cjs` refuses a fourth.

| Workflow | Starts on | Role |
| --- | --- | --- |
| [`ci-gate.yml`](.github/workflows/ci-gate.yml) | Pull requests | The required `ci-gate` check |
| [`main.yml`](.github/workflows/main.yml) | Pushes to `main`, `v*` tags, two schedules, manual operations | Full suite, one build, DEV and staging promotion, release snapshot, production preflight, FieldOps Android |
| [`scheduled-security-health.yml`](.github/workflows/scheduled-security-health.yml) | Two daily schedules, manual operations | CodeQL and its alert gate, package retention, repository health, Actions cache cap, DEV database size and every manual diagnostic |

In the last two, the `admit` job maps the event, ref and operation to one lane, and each job names the lanes it runs in. Add new work as a job in a lane, never as a new file.

- **Pull request gate**: append-only migrations, dependency review, test budgets, formatting, source and frontend lint, frontend typecheck, and unit tests. When CI files change it also runs the CI contract checks.
- **Unit test selection** ([`gate-units.cjs`](scripts/ci-hosted/gate-units.cjs)): a change to only workflows, CI configuration (`config/ci`, `config/docs`, `config/qa`) or Markdown skips the unit suite and says so in the job summary. Other changes run the tests the import graph selects. When the graph cannot bound a change, the full unit suite runs.
- **Full suite**: from-zero database build, pgTAP shards, integration tests, Unit and Ui Jest, Console V2 Vitest and visual baselines, app builds, Playwright, signed-in journeys, FieldOps Android Detox, and the extended browser and Edge tests. It runs on every push to `main` and every six hours. `main-gate` reports the result, and every promotion requires it.
- **Branch runs**: dispatch `main.yml` with `operation=hosted-ci`, or `operation=extended-tests` with `expected_sha`.

### Schedules

| Schedule (UTC) | Lane |
| --- | --- |
| Every six hours at :17 | Full suite and design screenshots, without a deploy |
| Monday and Thursday 03:41 | Signed FieldOps Android test build and its smoke test |
| Daily 04:17 | Security and health |
| Daily 05:41 | DEV database size report |

Provider certification, load performance, the renderer rehearsal, the iOS accessibility audit, cache warming and the DEV sweep capture are manual. Their schedules were disabled on 2026-12-18.

On protected `main`, select `operation=migration-recovery` in [Scheduled security and health](.github/workflows/scheduled-security-health.yml) to [rehearse interrupted DEV migrations](config/ops/images/dev-runtime/rehearse-recovery.sh). The job builds the candidate from the dispatch commit and preserves a stopped synthetic PG17 database and its Edge bundle in private runner volumes. It interrupts a test-only pending apply on a copy, checks that retry resumes cron and refuses partial state, then restores both volumes into a fresh pair. Success requires matching identity, sentinel, ledger, receipt, proof login, cron, bundle and Edge API checks. The job publishes nothing and deletes the volumes on exit. This exercises same-candidate recovery only. Historical upgrades and live rollback remain unverified.

The deep security check writes its audit artifacts to the runner temporary directory and evaluates the live report against the expiring accepted-risk signatures in [`config/ci/security-audit-baseline.json`](config/ci/security-audit-baseline.json). GHCR retention stays dry-run by default for manual dispatch and prunes only on scheduled runs or an explicit manual opt-in.

## Test policy

- Add or update tests alongside behavior changes; never weaken assertions or hide failures behind retries.
- Keep migrations strictly append-only and backwards-compatible with the prior release's code during rollout.
- Database tests (pgTAP and integration) run against an ephemeral from-zero database in hosted CI; see [docs/guides/TESTING_GUIDE.md](docs/guides/TESTING_GUIDE.md).
- Performance and provider checks are the `load-performance` and `provider-certification` operations of [`scheduled-security-health.yml`](.github/workflows/scheduled-security-health.yml).

## Branching and merging

- Branch from `main`, open a pull request, and squash-merge once `ci-gate` is green.
- Keep PRs focused and update docs when changing commands, contracts, or runtime behavior.

## Deploys

- **DEV**: [`main.yml`](.github/workflows/main.yml) validates the commit, builds and attests one release bundle, then checks its digest and the [DEV target](docs/ops/database-deploy-runbook.md#select-the-dev-target). Set the `dev` environment variable `DEV_DEPLOY_TARGET` to exactly `managed` for hosted deployments and managed diagnostics or `self-hosted` for the advisory handoff. A newer push replaces one that is still waiting. DEV deploys and DEV diagnostics share the `dev-release` lock.
- **DEV recovery report**: select `diagnostic_mode=recovery-report` in [`scheduled-security-health.yml`](.github/workflows/scheduled-security-health.yml). The read-only report uses [`dev-recovery-report.cjs`](scripts/deploy/dev-recovery-report.cjs), [`dev-recovery-report.sql`](scripts/deploy/dev-recovery-report.sql), and the `DEV_RECOVERY_BINDING` secret.
- **DEV container slot**: the [migrate image](config/ops/images/dev-runtime/migrate.mjs) authenticates as `supabase_admin`. The pinned CLI switches to `postgres` for bootstrap and incremental application migrations. The read-only executor receipt preflight uses `SET LOCAL ROLE postgres` to check ownership under that same identity. The image pauses pg_cron during an apply and records the release before resuming it. To take over the pause, follow the steps in [cron-pause.sql](config/ops/images/dev-runtime/cron-pause.sql).
- **Staging**: a successful `main` train promotes the exact bundle from its DEV deployment into staging without rebuilding. The job verifies the digest and attestation, deploys, attests the Landing archive, rehearses backup and restore, then wipes the staging database.
- **Releases**: a `vX.Y.Z` tag publishes a post-live snapshot of the same verified bundle. It never deploys.
- **Release notes**: platform staff with `feature_flags.write` write them in the Console under Platform, Releases, in English and Arabic. Organizations read them there, clients and senders in the Portal under Support. A change tied to a feature flag shows only where that flag is on.
- **Feature flags**: Platform, Feature flags decides who gets a feature: everyone, a share of organizations, or chosen tenants, clients and senders. A flag can also hold back Console pages. Flags control rollout, never access; read one in SQL with `public.feature_flag_enabled_v1`.

### Post-deploy health and rollback

The DEV `dev-health` job runs [`dev-health.cjs`](scripts/deploy/dev-health.cjs) after every publisher. If a publisher or a health check fails, the job fails and restores every surface it can. Staging runs [`stg-health.cjs`](scripts/deploy/stg-health.cjs) in each publishing job and automatically runs `stg-rollback` (`stg-health.cjs rollback`) on any staging deploy or post-deploy smoke failure, blocking qualification and restoring every restorable surface to its previous verified version.

| Surface | Health check | Automatic DEV rollback | Automatic STG rollback |
| --- | --- | --- | --- |
| Console, Portal | `/` returns a page | Previous Vercel alias | Immutable preview URL (`unchanged`) |
| Console V2 | `/` returns a page | Previous Worker version | Previous Worker version |
| Ingress | `/healthz` returns 200 with `ok: true`; it returns 503 without an upstream or rewrite rules | Previous Worker version and cron schedules | Previous Worker version and cron schedules |
| Landing | `/` returns a page | None; use the archive steps below | None; use the archive steps below |
| Database, Edge Functions | `/auth/v1/health` plus the Edge smoke | None; roll forward | None; roll forward (`stg-wipe` clears staging data) |

The job summary lists each surface's rollback outcome:

- `restored`: the previous version is active and passed the same health check. `unchanged`: it was already active.
- `owner-approval-required`: production rollback was withheld until explicit owner approval (`PROD_ROLLBACK_APPROVED=true`).
- `restored-unhealthy`, `restored-unverified`, `unavailable` or `failed`: an operator must check that surface.

Production objectives and uptime probes are in [service-slos.json](config/ops/service-slos.json); no monitor reads them yet. For outages, use the [incident runbook](docs/ops/incident-runbook.md).

After a failed `dev-health` job, re-run all jobs. Re-running only the failed jobs reports `stale-publication`, because the other surfaces were already rolled back.

#### Operator rollback command

`post-deploy-verify.cjs` also has a rollback-only mode for an operator who must restore a recorded last-good release while the current release still answers health checks. Keep the rollback plan in the private operator release evidence. It must set `envName` and list each rollback-capable surface with its current `candidate`, recorded `previous` version, provider credentials, and public `origin`. Database and Edge Functions are roll-forward surfaces and must not be represented as restorable targets in this plan.

After the owner approves the production rollback, run:

```bash
set -euo pipefail
export PROD_ROLLBACK_APPROVED=true
node scripts/deploy/post-deploy-verify.cjs \
  --plan "$PROD_ROLLBACK_PLAN" --env prod --rollback
```

The command verifies each provider readback and the restored surface health before returning success. It refuses to mutate production unless `PROD_ROLLBACK_APPROVED=true`. The same `--rollback` entry point can be used with a staging plan for rollback-capable staging surfaces during the rehearsal. Staging Pages archives and the database remain on their documented archive or roll-forward procedures.

### Landing archive retention and rollback

Download `landing.tar.gz` and `SHA256SUMS` from the last good staging run into a fresh directory. GitHub keeps them for seven days. After that, rebuild Landing from the release bundle below. Take `LANDING_DIGEST` and `RELEASE_REF` from that run's summary and verify before restoring:

```bash
set -euo pipefail
sha256sum --check --strict SHA256SUMS
gh attestation verify landing.tar.gz --repo "$REPO" \
  --signer-workflow "$REPO/.github/workflows/main.yml" \
  --source-digest "$RELEASE_SHA" --source-ref "$RELEASE_REF" \
  --deny-self-hosted-runners --format json > /dev/null
```

### Release bundle retention and rollback

Download `masarx-release.tar.gz`, `SHA256SUMS`, and `release-manifest.json` from the post-live snapshot into a fresh directory and verify before restoring:

```bash
set -euo pipefail
sha256sum --check --strict SHA256SUMS
digest="$(sha256sum masarx-release.tar.gz | cut -d' ' -f1)"
jq -e --arg sha "$RELEASE_SHA" --arg digest "$digest" \
  '.commit == $sha and .bundle.sha256 == $digest and .ref == "refs/heads/main"' release-manifest.json
[[ "$(gzip -dc masarx-release.tar.gz | git get-tar-commit-id)" == "$RELEASE_SHA" ]]
for subject in masarx-release.tar.gz release-manifest.json; do
  gh attestation verify "$subject" --repo "$REPO" \
    --signer-workflow "$REPO/.github/workflows/main.yml" \
    --source-digest "$RELEASE_SHA" --source-ref refs/heads/main \
    --deny-self-hosted-runners --format json > /dev/null
done
```

## Gaps

- Full Console/Portal/FieldOps live E2E against shared cloud environments is CI-only (`main.yml`); PR runs use fast unit, UI, typecheck, lint, and targeted stack checks.
- Production remains environment-review gated until release sign-off. Staging follows each successful main train and retains the RC-tag replay path.

## Security

- Report vulnerabilities per [SECURITY.md](SECURITY.md). Never commit secrets, real customer data, or `.env` files.
- Keep `NPM_CONFIG_IGNORE_SCRIPTS=true` in workflows and pin GitHub Actions to commit SHAs.
- See [docs/guides/DATA_SAFETY.md](docs/guides/DATA_SAFETY.md) and [docs/security/role-access-matrix.md](docs/security/role-access-matrix.md).

## Deviations and review dates

- Provider OIDC federation is preferred for deploy credentials. The current provider matrix is explicit. Vercel CLI builds require `VERCEL_TOKEN` and project IDs because this repository has no configured Vercel OIDC deployment exchange. Cloudflare Wrangler/API calls require scoped `CLOUDFLARE_API_TOKEN` and account IDs because no Cloudflare GitHub OIDC trust is configured here. Supabase Management API, database, and Edge deploy calls require `SUPABASE_ACCESS_TOKEN` because Supabase has no repository-configured GitHub OIDC exchange. GitHub `id-token: write` remains enabled for provenance and is not treated as a provider token. Revisit each provider integration before replacing these environment-scoped credentials. Review by **2027-03-31**.
- Hosted integration exceptions in [`config/ci/hosted-integration-exceptions.json`](config/ci/hosted-integration-exceptions.json) carry the same **2027-03-31** review date.
