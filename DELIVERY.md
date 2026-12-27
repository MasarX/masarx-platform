# MasarX Delivery and Release Guide

## Environments

- **CI**: isolated runner-local Supabase/Postgres, Jest/Vitest, and Playwright stacks. Never connect CI to shared environments.
- **DEV**: active integration environment promoted by [`.github/workflows/main-deploy.yml`](.github/workflows/main-deploy.yml) after the full suite passes.
- **Staging (`stg`)**: configured and paused. The main deploy train promotes the exact attested release digest after DEV smoke checks and rollback handling.
- **Production (`prod`)**: configured and paused; production deploys require explicit owner approval and pass [`.github/workflows/production-preflight.yml`](.github/workflows/production-preflight.yml).

### Signed-in DEV sweep

- Synthetic DEV sweep roles live in [`config/dev/sweep-roles.json`](config/dev/sweep-roles.json) and are provisioned via [`.github/workflows/dev-sweep-users.yml`](.github/workflows/dev-sweep-users.yml).
- [`.github/workflows/dev-sweep-capture.yml`](.github/workflows/dev-sweep-capture.yml) captures signed-in DEV screenshots into bounded workflow artifacts without logging credentials.

## Checks

- **Pull requests**: [`.github/workflows/public-ci.yml`](.github/workflows/public-ci.yml) runs `append-only` (append-only migrations, install policy, helper self-checks, dependency review), `unit` (Unit Jest, ESLint, frontend lint, `lint:docs:ssot`, TypeScript typecheck), `ui` (Ui Jest, Console V2 Vitest), and `console-v2-visual` (when visual surfaces change). `ci-gate` is the required status check on `main`.
- **Path-filtered PR workflows**: [`.github/workflows/console-v2-auth-stack.yml`](.github/workflows/console-v2-auth-stack.yml), [`.github/workflows/verify-console-v2-worker.yml`](.github/workflows/verify-console-v2-worker.yml), and [`.github/workflows/renderer-upgrade-rehearsal.yml`](.github/workflows/renderer-upgrade-rehearsal.yml).
- **Full suite and nightly**: [`.github/workflows/nightly.yml`](.github/workflows/nightly.yml) calls [`.github/workflows/nightly-suite.yml`](.github/workflows/nightly-suite.yml) (full `public-ci.yml` with from-zero DB build, pgTAP shards, integration tests, app builds, Playwright E2E, signed-in journeys, FieldOps Android Detox, plus extended browser/Edge tests and [`.github/workflows/codeql.yml`](.github/workflows/codeql.yml)).
- **Mobile CI**: [`.github/workflows/fieldops-android-ci.yml`](.github/workflows/fieldops-android-ci.yml), [`.github/workflows/fieldops-android-detox.yml`](.github/workflows/fieldops-android-detox.yml), [`.github/workflows/fieldops-ios-a11y.yml`](.github/workflows/fieldops-ios-a11y.yml), and [`.github/workflows/fieldops-play-internal.yml`](.github/workflows/fieldops-play-internal.yml).

## Test policy

- Add or update tests alongside behavior changes; never weaken assertions or hide failures behind retries.
- Keep migrations strictly append-only and backwards-compatible with the prior release's code during rollout.
- Database tests (pgTAP and integration) run against an ephemeral from-zero database in hosted CI; see [docs/guides/TESTING_GUIDE.md](docs/guides/TESTING_GUIDE.md).
- Performance and provider checks run via [`.github/workflows/load-performance.yml`](.github/workflows/load-performance.yml) and [`.github/workflows/provider-certification.yml`](.github/workflows/provider-certification.yml).

## Branching and merging

- Branch from `main`, open a pull request, and squash-merge once `ci-gate` is green.
- Keep PRs focused and update docs when changing commands, contracts, or runtime behavior.

## Deploys

- **DEV and staging**: [`.github/workflows/main-deploy.yml`](.github/workflows/main-deploy.yml) runs on `main` pushes or dispatch, validates the full suite, builds one immutable source bundle, signs and attests its manifest, then promotes the exact digest through DEV and staging.
- **DEV container slot**: the [migrate image](config/ops/images/dev-runtime/migrate.mjs) pauses pg_cron during an apply and records the release before resuming it; to take over the pause, follow the steps in [cron-pause.sql](config/ops/images/dev-runtime/cron-pause.sql).
- **Staging**: [`.github/workflows/deploy-stg.yml`](.github/workflows/deploy-stg.yml) is reusable by the main train, qualifies the landing archive with provenance attestation, and rehearses backup/restore via [`.github/workflows/stg-backup.yml`](.github/workflows/stg-backup.yml).
- **Releases**: pushing a `v*` tag creates a post-live snapshot only. Tags do not deploy or promote an unverified commit.
- **Release notes**: platform staff with `feature_flags.write` write them in the Console under Platform, Releases, in English and Arabic. Organizations read them there, clients and senders in the Portal under Support. A change tied to a feature flag shows only where that flag is on.
- **Feature flags**: Platform, Feature flags decides who gets a feature: everyone, a share of organizations, or chosen tenants, clients and senders. A flag can also hold back Console pages. Flags control rollout, never access; read one in SQL with `public.feature_flag_enabled_v1`.

### Release bundle retention and rollback

Download `masarx-release.tar.gz`, `SHA256SUMS`, and `release-manifest.json` from the post-live snapshot into a fresh directory and verify before restoring:

```bash
set -euo pipefail
sha256sum --check --strict SHA256SUMS
jq -e --arg sha "$RELEASE_SHA" \
  '.commit == $sha and .ref == "refs/heads/main"' release-manifest.json
gh attestation verify release-manifest.json --repo "$REPO" \
  --signer-workflow "$REPO/.github/workflows/main-deploy.yml" \
  --source-digest "$RELEASE_SHA" --format json > /dev/null
```

## Gaps

- Full Console/Portal/FieldOps live E2E against shared cloud environments is CI-only (`nightly.yml` / `deploy.yml`); PR runs use fast unit, UI, typecheck, lint, and targeted stack checks.
- Production remains environment-review gated until release sign-off. Staging can remain paused independently of the continuous main train.

## Security

- Report vulnerabilities per [SECURITY.md](SECURITY.md). Never commit secrets, real customer data, or `.env` files.
- Keep `NPM_CONFIG_IGNORE_SCRIPTS=true` in workflows and pin GitHub Actions to commit SHAs.
- See [docs/guides/DATA_SAFETY.md](docs/guides/DATA_SAFETY.md) and [docs/security/role-access-matrix.md](docs/security/role-access-matrix.md).
