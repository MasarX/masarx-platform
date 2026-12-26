# MasarX Delivery and Release Guide

## Environments

- **CI**: isolated runner-local Supabase/Postgres, Jest/Vitest, and Playwright stacks. Never connect CI to shared environments.
- **DEV**: active integration environment promoted after nightly full-suite runs via [`.github/workflows/nightly.yml`](.github/workflows/nightly.yml) and [`.github/workflows/deploy.yml`](.github/workflows/deploy.yml).
- **Staging (`stg`)**: configured and paused until release candidates (`v*-rc.*`) are tagged for [`.github/workflows/deploy-stg.yml`](.github/workflows/deploy-stg.yml).
- **Production (`prod`)**: configured and paused; production deploys require explicit owner approval and pass [`.github/workflows/production-preflight.yml`](.github/workflows/production-preflight.yml).

### Signed-in DEV sweep

- Synthetic DEV sweep roles live in [`config/dev/sweep-roles.json`](config/dev/sweep-roles.json) and are provisioned via [`.github/workflows/dev-sweep-users.yml`](.github/workflows/dev-sweep-users.yml).
- [`.github/workflows/dev-sweep-capture.yml`](.github/workflows/dev-sweep-capture.yml) captures signed-in DEV screenshots into bounded workflow artifacts without logging credentials.

## Checks

- **Pull requests**: [`.github/workflows/public-ci.yml`](.github/workflows/public-ci.yml) runs `append-only` (append-only migrations, install policy, helper self-checks, dependency review), `unit` (Unit Jest, ESLint, frontend lint, `lint:docs:ssot`, TypeScript typecheck), `ui` (Ui Jest, Console V2 Vitest), `console-v2-visual` (when visual surfaces change), and conditional `database-build` + `database-pgtap` (only when files under `supabase/migrations/` or `supabase/functions/` change, keeping non-DB PRs on the fast path). `ci-gate` is the required status check on `main`.
- **Path-filtered PR workflows**: [`.github/workflows/console-v2-auth-stack.yml`](.github/workflows/console-v2-auth-stack.yml), [`.github/workflows/verify-console-v2-worker.yml`](.github/workflows/verify-console-v2-worker.yml), and [`.github/workflows/renderer-upgrade-rehearsal.yml`](.github/workflows/renderer-upgrade-rehearsal.yml).
- **Full suite and nightly**: [`.github/workflows/nightly.yml`](.github/workflows/nightly.yml) calls [`.github/workflows/nightly-suite.yml`](.github/workflows/nightly-suite.yml) (full `public-ci.yml` with from-zero DB build, pgTAP shards, integration tests, app builds, Playwright E2E, signed-in journeys, FieldOps Android Detox, plus extended browser/Edge tests). CodeQL, GHCR retention, and repository health/security checks run from [`.github/workflows/scheduled-security-health.yml`](.github/workflows/scheduled-security-health.yml).
- **Mobile CI**: [`.github/workflows/fieldops-android-ci.yml`](.github/workflows/fieldops-android-ci.yml), [`.github/workflows/fieldops-android-detox.yml`](.github/workflows/fieldops-android-detox.yml), [`.github/workflows/fieldops-ios-a11y.yml`](.github/workflows/fieldops-ios-a11y.yml), and [`.github/workflows/fieldops-play-internal.yml`](.github/workflows/fieldops-play-internal.yml).


## Scheduled workflow model

The delivery target is three workflow roles. `ci-gate` handles fast pull-request checks, the main deploy workflow handles full-suite verification and promotion, and [`scheduled-security-health.yml`](.github/workflows/scheduled-security-health.yml) handles scheduled CodeQL, GHCR retention, and deep repository health/security checks. One-off diagnostic, probe, sweep, and cache YAMLs are manual-only or retired from scheduling. Reusable operator scripts remain under `scripts/`.

The deep security check writes its audit artifacts to the runner temporary directory and evaluates the live report against the expiring accepted-risk signatures in [`config/ci/security-audit-baseline.json`](config/ci/security-audit-baseline.json). GHCR retention stays dry-run by default for manual dispatch and prunes only on scheduled runs or an explicit manual opt-in.

When migrating a scheduled check, move its bounded command and least-privilege permissions into the scheduled workflow, keep a manual dispatch path only when an operator needs it, and preserve the existing check name until branch rulesets and open pull requests have migrated. Do not edit the required `ci-gate` workflow or the main deploy workflow as part of this migration.

## Test policy

- Add or update tests alongside behavior changes; never weaken assertions or hide failures behind retries.
- Keep migrations strictly append-only and backwards-compatible with the prior release's code during rollout.
- Database tests (pgTAP and integration) run against an ephemeral from-zero database in hosted CI; see [docs/guides/TESTING_GUIDE.md](docs/guides/TESTING_GUIDE.md).
- Performance and provider checks run via [`.github/workflows/load-performance.yml`](.github/workflows/load-performance.yml) and [`.github/workflows/provider-certification.yml`](.github/workflows/provider-certification.yml).

## Branching and merging

- Branch from `main`, open a pull request, and squash-merge once `ci-gate` is green.
- Keep PRs focused and update docs when changing commands, contracts, or runtime behavior.

## Deploys

- **DEV and staging**: `.github/workflows/main.yml` is the continuous delivery train for pushes to `main` and manual `workflow_dispatch` runs for the dispatched `main` commit (`expected_sha` must equal `github.sha` because attestations are bound to that commit). It runs the full verification suite once, builds and attests immutable outputs exactly once per commit (Console, Portal, Console V2, Landing, and Edge bundles, DEV runtime image digests, and a signed FieldOps Android AAB with test APKs in the single `release-<sha>` manifest), and promotes the exact signed `release-<sha>` digest continuously from `dev` to `stg` without rebuilding per environment. DEV health checks invoke the existing rollback path when a publication fails. Staging rollback remains an operator action through the provider's previous deployment because the configured providers do not share a common rollback API.
- **Legacy DEV diagnostics**: `nightly.yml` remains available for its existing scheduled diagnostics and branch evidence compatibility. It is no longer the continuous promotion entry point.
- **DEV database applies**: [pause-dev-cron.sh](scripts/deploy/pause-dev-cron.sh) pauses DEV's scheduled jobs while migrations apply, because they deadlock with migrations that change many tables. If a run is lost, the `dev_apply_resume` job resumes them within 45 minutes.
- **DEV container slot**: the [migrate image](config/ops/images/dev-runtime/migrate.mjs) pauses pg_cron during an apply and records the release before resuming it; to take over the pause, follow the steps in [cron-pause.sql](config/ops/images/dev-runtime/cron-pause.sql).
- **Staging**: the continuous train promotes from `main`. `deploy-stg.yml` is retained as a manual release-candidate recovery workflow and no longer runs from a tag push.
- **Releases**: pushing an annotated `v*` tag creates a post-live GitHub release snapshot. It verifies the exact commit and successful `main.yml` run, then publishes the already-attested `source.tar.gz`, `release-manifest.json`, `build-manifest.json`, and `SHA256SUMS`. A version tag is never a deployment prerequisite.
- **Release notes**: platform staff with `feature_flags.write` write them in the Console under Platform, Releases, in English and Arabic. Organizations read them there, clients and senders in the Portal under Support. A change tied to a feature flag shows only where that flag is on.
- **Feature flags**: Platform, Feature flags decides who gets a feature: everyone, a share of organizations, or chosen tenants, clients and senders. A flag can also hold back Console pages. Flags control rollout, never access; read one in SQL with `public.feature_flag_enabled_v1`.

### Post-deploy health and rollback

The DEV `dev-health` job runs [`dev-health.cjs`](scripts/deploy/dev-health.cjs) after every publisher. If a publisher or a health check fails, the job fails and restores every surface it can. Staging runs [`stg-health.cjs`](scripts/deploy/stg-health.cjs) in each publishing job; it blocks the release and does not roll back. For unified multi-surface readiness, fast smoke verification, and automatic rollback (owner-gated in `prod`), use [`post-deploy-verify.cjs`](scripts/deploy/post-deploy-verify.cjs).

| Surface | Health check | Automatic rollback |
| --- | --- | --- |
| Console, Portal | `/healthz` returns 200 with `ok: true` (503 if unconfigured); Portal `/` returns a page and Console optionally validates legacy redirect | Previous Vercel alias |
| Console V2 | `/healthz` returns 200 with `ok: true` (503 if bindings missing) and `/` returns a page | Previous Worker version |
| Ingress | `/healthz` returns 200 with `ok: true`; it returns 503 without an upstream or rewrite rules | Previous Worker version and cron schedules |
| Landing | `/healthz` returns 200 with `ok: true` and `/` returns a page | Previous Pages production deployment (`prod` only, owner-approved); `dev`/`stg` use archive restore below |
| Database, Edge Functions | `/auth/v1/health` plus the Edge smoke | None; roll forward |

The job summary lists each surface's rollback outcome:

- `restored`: the previous version is active and passed the same health check. `unchanged`: it was already active.
- `owner-approval-required`: production rollback was withheld until explicit owner approval (`PROD_ROLLBACK_APPROVED=true`).
- `restored-unhealthy`, `restored-unverified`, `unavailable` or `failed`: an operator must check that surface.

Production objectives and uptime probes are in [service-slos.json](config/ops/service-slos.json); no monitor reads them yet. For outages, use the [incident runbook](docs/ops/incident-runbook.md).

After a failed `dev-health` job, re-run all jobs. Re-running only the failed jobs reports `stale-publication`, because the other surfaces were already rolled back.

### Landing archive retention and rollback

Download `source.tar.gz`, `release-manifest.json`, `build-manifest.json`, and `SHA256SUMS` from the last good release (or `release-<sha>` from the main delivery train) into a fresh directory and verify before restoring:

```bash
set -euo pipefail
sha256sum --check --strict SHA256SUMS
grep -Fxq "$SOURCE_DIGEST  source.tar.gz" SHA256SUMS
verify_attested_subject() {
  local subject="$1"
  gh attestation verify "$subject" --repo "$REPO" \
    --signer-workflow "$REPO/.github/workflows/main.yml" \
    --signer-digest "$RELEASE_SHA" --source-digest "$RELEASE_SHA" \
    --source-ref "refs/heads/main" --format json \
    | jq -e --arg runner "${ATTESTED_RUNNER_ENVIRONMENT:?Set the expected attestation runner environment}" \
      'any(.[]; .verificationResult.signature.certificate.runnerEnvironment == $runner)' > /dev/null
}
subjects=(source.tar.gz release-manifest.json build-manifest.json images-manifest.json
  builds/console.tar.gz builds/portal.tar.gz builds/console-v2.tar.gz builds/landing.tar.gz builds/edge.tar.gz builds/fieldops.aab)
for subject in "${subjects[@]}"; do
  test -s "$subject"
  verify_attested_subject "$subject"
done
```

## Gaps

- Full Console/Portal/FieldOps live E2E against shared cloud environments runs on `main.yml` / `nightly.yml` / `deploy.yml`; PR runs use fast unit, UI, typecheck, lint, conditional DB/pgTAP (for `supabase/migrations/` and `supabase/functions/`), and targeted stack checks.
- Production deployments remain paused and reviewer-gated via `production-preflight.yml`.

### Provider deployment boundaries

The current Vercel, Cloudflare, and Supabase integrations use their existing scoped deployment credentials and provider CLIs. They do not provide a single interoperable digest promotion or rollback API that can accept the GitHub artifact digest across all surfaces. The main train therefore builds, seals, and attests immutable Console, Portal, Console V2, Landing, Edge, container image, and mobile outputs once per commit, verifies their signatures and checksums at each promotion boundary, and materializes those exact prebuilt artifacts during `dev` and `stg` deploys without per-environment rebuilds. Production remains outside the automatic train and requires the `prod` GitHub Environment review through the manual production preflight path.

## Security

- Report vulnerabilities per [SECURITY.md](SECURITY.md). Never commit secrets, real customer data, or `.env` files.
- Keep `NPM_CONFIG_IGNORE_SCRIPTS=true` in workflows and pin GitHub Actions to commit SHAs.
- See [docs/guides/DATA_SAFETY.md](docs/guides/DATA_SAFETY.md) and [docs/security/role-access-matrix.md](docs/security/role-access-matrix.md).

## Deviations and review dates

- Provider OIDC federation is preferred for deploy credentials. The current provider matrix is explicit. Vercel CLI builds require `VERCEL_TOKEN` and project IDs because this repository has no configured Vercel OIDC deployment exchange. Cloudflare Wrangler/API calls require scoped `CLOUDFLARE_API_TOKEN` and account IDs because no Cloudflare GitHub OIDC trust is configured here. Supabase Management API, database, and Edge deploy calls require `SUPABASE_ACCESS_TOKEN` because Supabase has no repository-configured GitHub OIDC exchange. GitHub `id-token: write` remains enabled for provenance and is not treated as a provider token. Revisit each provider integration before replacing these environment-scoped credentials. Review by **2027-03-31**.
- Hosted integration exceptions in [`config/ci/hosted-integration-exceptions.json`](config/ci/hosted-integration-exceptions.json) carry the same **2027-03-31** review date.
