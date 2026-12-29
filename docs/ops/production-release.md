# Production release runbook

Production remains paused under [#152](https://github.com/MasarX/masarx-platform/issues/152). The database choice authorizes provisioning and the agreed cost. Each production apply requires separate explicit release approval from the owner. Run apply commands from a dedicated production checkout on the operator machine. The operator owns the private target configuration and reads credentials from mode `0600` files with shell tracing disabled.

## Supabase Pro setup

1. After approving the cost, the owner opens the correct organization's Billing page. Review the Pro estimate, compute for each active project, and any add-ons before confirming. The owner enters payment details. Verify that the organization shows Pro. [Supabase pricing](https://supabase.com/pricing)
2. In that same organization, create a separate, empty production project in the approved region and compute tier. Record its reference, URL, public API key and operator credentials in the private target configuration. Verify the production project reference differs from both DEV and staging. Keep production data out of both.
3. The operator populates the approved settings packet from the private target configuration. Use the existing variable names in the [main workflow](../../.github/workflows/main.yml) for the project reference, CORS, web projects and public client configuration. The operator's copies of database, provider and signing credentials stay on the operator machine. Keep production CORS scoped to the approved HTTPS origins. Confirm the guarded egress and Edge dispatch settings before applying or serving traffic. See [#211](https://github.com/MasarX/masarx-platform/issues/211).
4. Record automatic backup coverage in [DELIVERY.md](../../DELIVERY.md#deploys), and link the latest release candidate's successful [staging backup and restore rehearsal](../../DELIVERY.md#staging-backup-and-restore-rehearsal) run. A Supabase database backup covers database metadata for Storage. Back up the Storage objects separately and test their recovery. A new project may need to wait for its first completed daily backup. [Supabase backups](https://supabase.com/docs/guides/platform/backups)

## Urgent production-only fixes

- **Feature-flag kill-switch first:** when a defect is isolated behind a runtime flag in `public.feature_flags`, toggle it off immediately through `feature_flags.kill_switch` (Console V2 Platform Feature Flags) to stop impact in seconds without a deploy. If production is down or losing data and no flag isolates the fault, roll back to the last good attested release first.
- **Roll-forward from `main` is the default fast path:** whenever `main` is shippable (unfinished work stays off behind runtime feature flags), merge the smallest safe fix to `main` via the protected PR path, run the [main workflow](../../.github/workflows/main.yml) full suite on that commit, and promote through the same staging qualification, [Production preflight](../../.github/workflows/main.yml), and owner approval.
- **Release-branch backport fallback (not yet executable):** cut a short-lived release branch from the shipped tag only when `main` cannot safely ship. This fallback is not yet executable because [verify-release-tag.sh](../../scripts/deploy/verify-release-tag.sh) currently requires `main` ancestry (tracked in [#2383](https://github.com/MasarX/masarx-platform/issues/2383)). Once enabled, run Tier 3 on the merged release revision, apply the same staging and owner gates, and delete the release branch after shipping.

## Tag and admit v0.2.0

Use the [v0.2.0 milestone](https://github.com/MasarX/masarx-platform/milestone/1) for the ship date and scope. A release candidate needs a successful staging deployment and a recorded rollback rehearsal before production admission. See [#243](https://github.com/MasarX/masarx-platform/issues/243) and [#200](https://github.com/MasarX/masarx-platform/issues/200).

Set `RELEASE_SHA` to the approved full commit SHA. Use a configured App helper path in `APP_RUN` for the GitHub read commands. Run the tag block from a trusted checkout containing the [shared CI check](../../scripts/deploy/require-ci-gate.sh). Before creating an annotated tag, the block verifies first-parent ancestry, inclusion of the [replacement tag policy](https://github.com/MasarX/masarx-platform/pull/566) and its workflow, and exact-SHA `ci-gate` success. Use the authorized identity from [the release policy](../../DELIVERY.md#releases).

```bash
set -euo pipefail
repo=MasarX/masarx-platform
tag=v0.2.0
app_gh=(python -I "$APP_RUN" --org MasarX --repo masarx-platform gh)
[[ "$RELEASE_SHA" =~ ^[a-f0-9]{40}$ ]]
git fetch origin main
git rev-list --first-parent origin/main | grep -Fx "$RELEASE_SHA" > /dev/null
if ! TAG_POLICY_MERGE_SHA=$("${app_gh[@]}" api "repos/$repo/pulls/566" \
     --jq 'select(.merged == true) | .merge_commit_sha') ||
   [[ ! "$TAG_POLICY_MERGE_SHA" =~ ^[a-f0-9]{40}$ ]] ||
   ! git merge-base --is-ancestor "$TAG_POLICY_MERGE_SHA" "$RELEASE_SHA" ||
   ! git cat-file -e "$RELEASE_SHA:.github/workflows/main.yml"; then
  printf '%s\n' 'Release requires a target containing the merged tag policy and workflow.' >&2
  exit 1
fi
bash scripts/deploy/require-ci-gate.sh "$repo" "$RELEASE_SHA" "${app_gh[@]}" || exit 1
git tag -a "$tag" "$RELEASE_SHA" -m "Release $tag"
git push origin "refs/tags/$tag"
tag_object=$("${app_gh[@]}" api "repos/$repo/git/ref/tags/$tag" |
  jq -er 'select(.object.type == "tag") | .object.sha')
"${app_gh[@]}" api "repos/$repo/git/tags/$tag_object" |
  jq -e --arg sha "$RELEASE_SHA" '.object.type == "commit" and .object.sha == $sha' > /dev/null
```

Run [Production preflight](../../.github/workflows/main.yml) at the annotated tag with that SHA. Record the run after the configured `prod` reviewer admits the preflight. The preflight records approval and source identity without creating a GitHub deployment or connecting to the database. Confirm the owner's explicit apply authorization separately.

```bash
"${app_gh[@]}" workflow run main.yml --repo "$repo" -f operation=production-preflight \
  --ref "$tag" -f "expected_sha=$RELEASE_SHA"
```

## Verify and promote the published artifacts

A version tag publishes a snapshot of the attested source bundle from the [main workflow](../../.github/workflows/main.yml). It deploys nothing. [#285](https://github.com/MasarX/masarx-platform/issues/285) owns the main-build artifacts and deploy consumer. [#236](https://github.com/MasarX/masarx-platform/issues/236) owns the frozen Edge bundle and upload. Stop if any deployable lacks its attested main-build digest and matching staging evidence, or if the production deploy and rollback commands are unavailable. The tag-built Landing archive is release evidence for that archive.

For each deployable, take `ARTIFACT`, `ARTIFACT_SHA256` and `MAIN_BUILD_WORKFLOW` from the approved release record. Choose the workflow that produced the attestation, identified in `OWNER/REPO/.github/workflows/FILE` form. Verify the staged artifact before using the release's operator deploy entry point. If recovery is required after promotion, use the rollback-only command in [DELIVERY.md](../../DELIVERY.md#operator-rollback-command) with the private plan captured for that release.

```bash
[[ "$ARTIFACT_SHA256" =~ ^[a-f0-9]{64}$ ]]
[[ "$(sha256sum < "$ARTIFACT" | cut -d ' ' -f 1)" == "$ARTIFACT_SHA256" ]]
"${app_gh[@]}" attestation verify "$ARTIFACT" --repo "$repo" \
  --signer-workflow "$MAIN_BUILD_WORKFLOW" --source-ref refs/heads/main \
  --source-digest "$RELEASE_SHA"
```

## Check the backup and apply

Export the settings that the configuration check reads: `SUPABASE_PROJECT_REF`, `NONPROD_SUPABASE_PROJECT_REFS` (the DEV and staging references, comma-separated), `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `CORS_ALLOW_ORIGIN`, `CONSOLE_BASE_URL`, `CONSOLE_V2_PROD_ORIGIN`, `PORTAL_BASE_URL`, `FIELDOPS_BASE_URL`, `LANDING_SITE_URL`, `LANDING_TURNSTILE_SITE_KEY` and `EDGE_SECRET_FILE`. The Edge secret file must also contain the canonical `EDGE_SUPABASE_URL`, `EDGE_PUBLIC_SUPABASE_URL`, `SUPABASE_ANON_KEY`, and `SUPABASE_SERVICE_ROLE_KEY` values. The check makes no network calls. It refuses missing or malformed values, DEV or staging references, local addresses, test keys and test-only function settings. It names each setting to fix and never prints a value. `EDGE_SECRET_FILE` must set `EDGE_ENVIRONMENT=prod`, which makes the functions require the guarded egress proxy and ignore the smoke-test shortcut. Set `DEPLOY_ENV=prod` when building a production web, Landing or Console V2 artifact. The FieldOps `production` build profile applies the same checks. These builds stop on the same kinds of values and ignore local env files. Web and Landing builds also read the file that `ENV_FILE` names, if set. Console V2 reads only exported environment variables.

Before running the apply blocks, use `git checkout --detach "$RELEASE_SHA"` in the dedicated production checkout and verify the production project binding from the private target configuration. Save each block as a Bash script outside the checkout, export the inputs it uses, and run it with Bash from the checkout root. Each block requires a clean checkout at the approved SHA and a successful latest Production preflight for the exact tag and SHA. Record the emitted `production_preflight_run` ID with the release evidence. `BACKUP_MAX_AGE_HOURS` is the approved recovery-point age limit. The token on stdin needs Supabase Management API `backups_read` access to the selected project. The checker requires a completed provider backup younger than the age limit. Retain its UTC timestamp with the release audit evidence and check the separately recorded restore rehearsal before continuing. [Backup listing API](https://supabase.com/docs/reference/api/v1-list-all-backups)

```bash
set -euo pipefail
set +x
release_head=$(git rev-parse --verify HEAD)
[[ "$release_head" == "$RELEASE_SHA" ]]
release_status=$(git status --porcelain --untracked-files=all)
[[ -z "$release_status" ]]
export SUPABASE_PROJECT_REF BACKUP_MAX_AGE_HOURS
node scripts/deploy/require-production-preflight.cjs "$APP_RUN" "$repo" "$tag" "$RELEASE_SHA" || exit 1
node scripts/deploy/check-supabase-backup.cjs < "$BACKUP_READ_TOKEN_FILE" || exit 1
node scripts/deploy/require-production-preflight.cjs config || exit 1
(
  set -euo pipefail
  set +x
  [[ -s "$SUPABASE_ACCESS_TOKEN_FILE" && -s "$SUPABASE_DB_PASSWORD_FILE" ]]
  SUPABASE_ACCESS_TOKEN=$(< "$SUPABASE_ACCESS_TOKEN_FILE")
  SUPABASE_DB_PASSWORD=$(< "$SUPABASE_DB_PASSWORD_FILE")
  [[ -n "$SUPABASE_ACCESS_TOKEN" && -n "$SUPABASE_DB_PASSWORD" ]]
  export SUPABASE_ACCESS_TOKEN SUPABASE_DB_PASSWORD
  "$SUPABASE_CLI" link --project-ref "$SUPABASE_PROJECT_REF" --yes
  "$SUPABASE_CLI" db push --linked --dry-run
)
```

`SUPABASE_CLI` is the checksum-verified version qualified with the release. Compare the dry-run migration list to the approved tagged migration plan. Once approved, prepare the renderer upgrade and run `db push` once through the same linked checkout. The renderer pre-apply uses `psql` with the linked session pooler and the committed CA. Keep its result and the raw apply output in the operator's private release evidence.

Before applying the migration that retires the SQL recovery wake, recheck production admission and the backup. Publish the verified scheduler-capable ingress artifact with the production bindings using the exact Wrangler deploy command rehearsed on staging. Include the [configured Cron Trigger](../../tooling/apps/api-ingress-worker/wrangler.toml) and bind `UPSTREAM_ORIGIN` to the verified production Edge origin. Read back the serving Worker version and the [script's schedules](https://developers.cloudflare.com/api/resources/workers/subresources/scripts/subresources/schedules/methods/get/), then allow propagation. On an upgrade, require a scheduled leased completion against the running backend before retiring the SQL wake. On a first install, finish the database apply and Edge publication, then verify scheduled leased completion before admitting traffic. Use the [scheduled wake evidence procedure](../../DELIVERY.md#attribute-a-scheduled-outbound-wake) on the approved target with a synthetic job.

```bash
set -euo pipefail
set +x
release_head=$(git rev-parse --verify HEAD)
[[ "$release_head" == "$RELEASE_SHA" ]]
release_status=$(git status --porcelain --untracked-files=all)
[[ -z "$release_status" ]]
node scripts/deploy/require-production-preflight.cjs "$APP_RUN" "$repo" "$tag" "$RELEASE_SHA" || exit 1
node scripts/deploy/check-supabase-backup.cjs < "$BACKUP_READ_TOKEN_FILE" || exit 1
node scripts/deploy/require-production-preflight.cjs config || exit 1
(
  set -euo pipefail
  set +x
  [[ -s "$SUPABASE_ACCESS_TOKEN_FILE" && -s "$SUPABASE_DB_PASSWORD_FILE" ]]
  SUPABASE_ACCESS_TOKEN=$(< "$SUPABASE_ACCESS_TOKEN_FILE")
  SUPABASE_DB_PASSWORD=$(< "$SUPABASE_DB_PASSWORD_FILE")
  [[ -n "$SUPABASE_ACCESS_TOKEN" && -n "$SUPABASE_DB_PASSWORD" ]]
  export SUPABASE_ACCESS_TOKEN SUPABASE_DB_PASSWORD
  "$SUPABASE_CLI" link --project-ref "$SUPABASE_PROJECT_REF" --yes
  DEPLOY_ENV=prod bash scripts/deploy/prepare-executor-plan.sh renderer
  "$SUPABASE_CLI" db push --linked --yes
  "$SUPABASE_CLI" secrets set --project-ref "$SUPABASE_PROJECT_REF" --env-file "$EDGE_SECRET_FILE"
)
```

### Promote frozen Edge Functions

Take the frozen Edge workdir and the SHA-256 of its `SHA256SUMS` file from the verified main-build artifact and release record. Keep the extracted workdir unchanged for the entire command. The [frozen builder](../../scripts/edge/verify-frozen-lock.cjs) records the bundled entries, Supabase config and release lock in that manifest. The [deployment command](../../scripts/edge/deploy-frozen-edge.cjs) checks the manifest digest, the exact file set, each file's SHA-256, offline imports and the match to the release checkout's `deno.lock` before the first upload.

Run the dry run for both targets and retain the JSON with the release evidence. The manifest and entry digests must match for the same artifact. The [Edge registry](../../config/edge/functions.json) provides the environment inventory and gateway JWT flags.

```bash
for edge_env in stg prod; do
  node scripts/edge/deploy-frozen-edge.cjs --env "$edge_env" \
    --workdir "$EDGE_FROZEN_WORKDIR" --manifest-digest "$EDGE_MANIFEST_SHA256" --dry-run
done
```

For the staging rehearsal, use the same deployment command with `--env stg`, the approved staging project reference and a staging-scoped Supabase access token. Use the qualified CLI for both targets. [Supabase CLI deploy reference](https://supabase.com/docs/reference/cli/supabase-functions-deploy)

After the production database apply, recheck production admission and the backup before promoting the remaining verified artifacts. Use the frozen Edge workdir and manifest digest verified in the staging rehearsal. For any ingress publication still pending, run the checks below before using the exact verified bundle upload commands recorded by the staging rehearsal. For web, extract the verified artifacts using the release manifest. Each Vercel directory must contain the production `.vercel/output` layout. Set the project selectors from the private target configuration, point CLI credentials at the correct account, and disable CLI telemetry on the operator machine.

```bash
set -euo pipefail
set +x
release_head=$(git rev-parse --verify HEAD)
[[ "$release_head" == "$RELEASE_SHA" ]]
release_status=$(git status --porcelain --untracked-files=all)
[[ -z "$release_status" ]]
node scripts/deploy/require-production-preflight.cjs "$APP_RUN" "$repo" "$tag" "$RELEASE_SHA" || exit 1
node scripts/deploy/check-supabase-backup.cjs < "$BACKUP_READ_TOKEN_FILE" || exit 1
node scripts/deploy/require-production-preflight.cjs config || exit 1
export VERCEL_ORG_ID VERCEL_TELEMETRY_DISABLED=1 CLOUDFLARE_ACCOUNT_ID
(
  set -euo pipefail
  set +x
  [[ -s "$SUPABASE_ACCESS_TOKEN_FILE" ]]
  SUPABASE_ACCESS_TOKEN=$(< "$SUPABASE_ACCESS_TOKEN_FILE")
  [[ -n "$SUPABASE_ACCESS_TOKEN" ]]
  export SUPABASE_ACCESS_TOKEN
  node scripts/edge/deploy-frozen-edge.cjs --env prod \
    --workdir "$EDGE_FROZEN_WORKDIR" --manifest-digest "$EDGE_MANIFEST_SHA256" \
    --project-ref "$SUPABASE_PROJECT_REF" --supabase-cli "$SUPABASE_CLI"
)
(
  set -euo pipefail
  set +x
  [[ -s "$VERCEL_TOKEN_FILE" ]]
  VERCEL_TOKEN=$(< "$VERCEL_TOKEN_FILE")
  [[ -n "$VERCEL_TOKEN" ]]
  export VERCEL_TOKEN
  VERCEL_PROJECT_ID="$VERCEL_PROJECT_ID_CONSOLE" "$VERCEL_CLI" deploy --cwd "$CONSOLE_PREBUILT_DIR" --prebuilt --prod --yes
  VERCEL_PROJECT_ID="$VERCEL_PROJECT_ID_PORTAL" "$VERCEL_CLI" deploy --cwd "$PORTAL_PREBUILT_DIR" --prebuilt --prod --yes
)
(
  set -euo pipefail
  set +x
  [[ -s "$CLOUDFLARE_API_TOKEN_FILE" ]]
  CLOUDFLARE_API_TOKEN=$(< "$CLOUDFLARE_API_TOKEN_FILE")
  [[ -n "$CLOUDFLARE_API_TOKEN" ]]
  export CLOUDFLARE_API_TOKEN
  "$WRANGLER_CLI" pages deploy "$LANDING_PREBUILT_DIR" \
    --project-name "$CLOUDFLARE_PAGES_PROJECT_LANDING" --branch "$LANDING_PRODUCTION_BRANCH"
)
```

Assert the target projects before each upload. Record the actual digests, migration result, approvals, health checks and rollback reference. If a release health check fails, stop further promotion and use the rehearsed rollback. The first production release stays paused until the operator entry point and its staging proof exist.

Once the recovery cutover migration is applied, keep the verified scheduler-capable ingress Worker and its Cron Trigger serving during application rollback. If ingress itself must roll back, use a previously qualified version that serves the scheduled handler. Read back the Worker version and schedule and verify a scheduled leased completion after rollback.

For staging qualification, run the same backup checker with only the staging reference and a staging-scoped `backups_read` token. Use a generated dataset and a completed backup in the approved staging recovery window. Rehearse the restore in an isolated staging target and retain the proof. A staging tier without managed backups needs a test target with that feature before the live API check can pass.

## Operator-managed Supabase estimate

Budget **5–8 engineering days** for a first staging-qualified deployment and **2–4 hours per month** for patching, monitoring and backup review, plus incident response and quarterly restore exercises. Estimate **$55–$120/month** for one 8–16 GB server and off-host backups before tax, high egress, labor or a standby. The range uses published 4-vCPU, 8 GB and larger VM rates and reserves a small backup/storage allowance. Supabase recommends starting at 4 CPU cores, 8 GB RAM and 80 GB SSD for the full stack. [Supabase requirements](https://supabase.com/docs/guides/self-hosting/docker) · [VM rates](https://www.digitalocean.com/pricing/droplets) · [Backup storage rates](https://www.backblaze.com/cloud-storage/pricing)

Replace the managed setup and backup sections with provisioning of pinned Supabase services, TLS and firewall configuration, operator-managed Auth, database and Edge secrets, off-host database and object backups, and a restore rehearsal. Replace managed CLI linking, backup listing and Edge upload with the operator's migration connection, backup inventory check and pinned Edge Runtime bundle rollout. Keep exact-digest web promotion, health verification and rollback approval. Budget for Auth, Storage, cron and Vault compatibility checks. For an upgrade from a release with pg_net, follow the [legacy outbound drain](../../DELIVERY.md#deploys) before applying retirement. A single server has a single-node outage risk. The operator owns patching, key rotation, backup retention and recovery.
