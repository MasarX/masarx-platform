# DEV database apply and recovery

Use `operation=dev-dry-run` in the [main workflow](../../.github/workflows/main.yml) for the dry run. Pushes to `main` promote through the same workflow. The [delivery policy](../../DELIVERY.md#deploys) defines the apply guards and approval requirements.

## Dry run and apply

### Select the DEV target

Set `DEV_DEPLOY_TARGET` only on the GitHub `dev` environment. A repository or organization fallback blocks DEV selection. Only the exact values below are accepted. Missing, padded, mixed-case or unknown values fail the target check.

Rerun **Admit the exact ref and lane** with its dependent jobs or rerun all jobs. Admission and target selection must both run in the current attempt. Rerunning only the selector or a downstream job cannot authorize a deployment or diagnostic.

- `managed` enables the managed database and hosted publishers, database size report and purge, Edge startup check, diagnostics, outbound probe, design sweeps, schema readout, dry run and FieldOps Play internal build. Play still requires its separate public build configuration.
- `self-hosted` retains release verification and publishes a commit-bound `dev-deploy-request` artifact. Managed publishers stay skipped, the daily size report records a skip notice and manual managed operations fail with a target error. The advisory artifact proves neither deployment nor authorization to deploy. A controller operation requires separate explicit initiation and verification of the published image manifest. Request upload can precede image publication.

### Browser checks for an enrolled synthetic DEV slot

After seeding the same release, call [`proveDevSlotBrowser({ target, manifest, profile, receipt, passwords })`](../../scripts/deploy/dev-slot-browser.mjs) inside the private operator process. Take `target` from trusted enrollment and publication records. Supply `environment: 'dev'`, `synthetic: true`, the enrollment UUID as `slotId`, the full commit as `release` and the independently verified `sha256:` digest of the exact image manifest bytes as `manifestDigest`. Supply the original manifest and browser profile JSON strings, the slot seed’s returned receipt and the same journey password JSON string. Keep them in memory and disable debug logging. Never derive trust from the served apps or the advisory handoff.

Use the locked checkout with Playwright Chromium, trusted TLS, access to every profile origin and a working Landing challenge configuration. The check verifies frontend markers and legacy redirects before and after dispatcher, sender and tracking reads. It checks gateway preflight and response permissions for each browser origin, verifies the seeded user ID before browser handoff and logs out each issued authenticated session, including rejected identities. Landing tracking sessions expire by their server-side TTL. The check emits no browser artifacts. A rejected check identifies the failed stage. Resolve any mismatch or session cleanup failure before accepting the release.

### Managed DEV dry run

1. Dispatch `operation=dev-dry-run` with the approved DEV `project_ref`. If the environment has a configured project reference, the input must match it.
2. Open the successful run summary and record its commit SHA. Verify the pending migration count and, when there are pending migrations, the first and last filenames. Require `order=none` and `over_<limit>_min=false` on the `dry-run:` log line. Stop if the workflow fails, the plan is unknown, or the order or time check fails. The time flag measures the link and dry run. Use the apply summary to measure the apply itself.
3. Compare the dry-run SHA with the current remote `main` tip. If it moved, repeat the dry run and review the new plan. Dispatch `operation=deploy` on the main workflow from `main` with `expected_sha` set to the reviewed commit. The workflow passes its tested SHA to the apply guard, which refuses the run if `main` moves before it can apply.
4. Wait for the deploy summary. Verify the database job and every configured downstream surface, and account for any skipped or failed job. Use the migration evidence in the database summary to confirm the apply. Follow recovery when the database job fails.

A target that has not applied the pg_net retirement keeps one wake receipt a minute, and the retirement refuses to run while any remain. For DEV, `scripts/deploy/drain-pg-net.sh` stops the deploy before the push if an outbound job still waits for a legacy result. Otherwise it applies the migrations before the retirement, waits for the last request, expires the receipts with the existing retention job and lets the full push continue.

Partition retention also moves old partitions away without updating the webhook follow-up receipt, which the retirement compares with the current plan. The same script removes the moved partitions from that receipt before the retirement. Any other difference stops the deploy before the push.

Before unlocking a DEV apply after a failure, run `operation=dev-diagnostic` in the scheduled security and health workflow on `main` with `diagnostic_mode=pending-preconditions`. It is read-only and prints names, counts and hashes of what the pending migrations depend on. Compare it with the same report from a new database at the same applied revision.

## Recover from an unsuccessful apply

1. Keep the apply guard in place while investigating. Record the failing run, commit, and migration evidence from its summary.
2. Run a dry run against the same DEV target and reconcile its plan with the previous attempt. For the exact pending set, compare the migration version prefixes at the inspected commit with the following read-only history query.

   ```sql
   SELECT version
   FROM supabase_migrations.schema_migrations
   ORDER BY version;
   ```

3. Inspect the failed migration for transaction boundaries. A commit within a migration can survive a later failure even when the file has no history row. Verify the effects of each potentially committed block, including definitions and privileges for changed database objects, against the target catalog. For a routine definition use `pg_get_functiondef` with the exact signature. Compare the definition and applicable grants with the SQL at the inspected commit.
4. Resolve the cause of failure and record the reconciled history and catalog evidence. Follow the approved rearm procedure in the [delivery policy](../../DELIVERY.md#deploys). For a reviewed DEV retry, an authorized maintainer updates the `DEV_DB_REARMED_AT` repository variable to a fresh UTC timestamp after the failed run, then dispatches `operation=deploy` on the main workflow from `main` with the reviewed `expected_sha`. The dispatch has no re-arm timestamp input, so a workflow collaborator cannot bypass the guard by supplying one. Set the `DEV_MIGRATION_REPAIR` repository variable to `20261225025500` only when the failed apply is that supported landed list-read revision and its catalog state matches the repair preconditions. The DEV job then replays that revision's non-policy statements and records it before `db push`. Any other failed migration or predecessor mismatch is refused without repair. Verify a fresh dry run and repeat the SHA and summary checks above. If apply fails again, leave the guard in place while investigating the new result.
