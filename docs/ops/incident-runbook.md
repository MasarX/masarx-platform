# Incident runbook

Use this when a service misses an objective in [service-slos.json](../../config/ops/service-slos.json). Each service there names its section here in `runbook_anchor`.

Production is paused and no uptime monitor reads that file yet. Until one does, incidents surface through deploy checks, Console alerts and user reports.

| Alert or symptom                                                                                                | Section                                                             |
| --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `api-ingress`, `edge-api-gateway`, `edge-webhook-receiver` or `edge-public-shipment-tracking` probe or 5xx burn | [API ingress and Edge Functions](#api-ingress-and-edge-functions)   |
| `supabase-db` or `supabase-auth` probe, pooler saturation, blocked migration, stale backup                      | [Database and Auth](#database-and-auth)                             |
| `edge-api-caller` burn, `outbound_wake_relay_blocked`, `outbound_wake_scheduler_stale`, egress proxy errors     | [Outbound relay and egress proxy](#outbound-relay-and-egress-proxy) |
| `edge-label-renderer` burn, waiting or stopped labels, `state_persisted: false`                                 | [Label renderer](#label-renderer)                                   |
| `console-v2`, `portal`, `console` or `landing` probe, slow LCP or INP, browser error spike                      | [Web surfaces](#web-surfaces)                                       |

## First steps

1. **Fast page:** start now. **Slow ticket:** investigate the next working day; the budget is draining, but the service is up.
2. Check `depends_on` for the failing service and start with the lowest failing dependency. A database outage also fails Auth and every Edge Function.
3. Find what changed: the last deploy run, migration, secret or settings change. If the failure started with a change, prefer undoing it to debugging live.
4. If a feature flag isolates the fault, turn it off in Console V2 under Platform, Feature flags. This needs no deploy.
5. Open a GitHub issue with the start time, affected service, release SHA and correlation IDs. The repository is public: leave out customer data, hostnames, project references and raw logs. Report a suspected security breach through [SECURITY.md](../../SECURITY.md) instead.

**Approval:** a production deploy, rollback or restore needs the owner's explicit approval. Ask as soon as rollback looks likely. For production commands, use the [production release runbook](production-release.md).

**Health scripts:** [dev-health.cjs](../../scripts/deploy/dev-health.cjs) and [stg-health.cjs](../../scripts/deploy/stg-health.cjs) run inside their deploy workflows and refuse other environments. In production, send the `health_probe` request from the SLO file by hand:

```bash
curl --silent --show-error --max-time 5 --write-out '\n%{http_code} %{time_total}s\n' "$INGRESS_ORIGIN/healthz"
```

## API ingress and Edge Functions

**Triage**

1. Probe `/healthz`. `503` with `ok: false` means the Worker is running without a valid upstream or rewrite rules. No answer means a Cloudflare, DNS or route fault.
2. Probe the Edge Function directly with its `health_probe`. The expected `401`, `403` or `415` proves that the function started and its access check ran.

| `/healthz` | Function probe | Likely fault                                                       |
| ---------- | -------------- | ------------------------------------------------------------------ |
| Fails      | Passes         | Ingress Worker or its configuration                                |
| Passes     | Fails          | Edge Function, its secrets or the database                         |
| Passes     | Passes         | A specific route, tenant or payload; follow the `x-correlation-id` |

3. A response with an `sb-error-code` header came from the Supabase platform, not our code. Check [Supabase status](https://status.supabase.com). `BOOT_ERROR` right after a deploy points to the new bundle or a missing secret.
4. Many `401` or `404` responses with healthy probes are usually a caller's token or path. They do not count against availability.
5. Once `tenant-signup-intake` runs in `auto` approval mode, staff must monitor `/organizations/requests` for requests that stay `pending` longer than a few minutes (a stopped background worker leaves no log line) or record `invite_email_failed`.

**Mitigate and roll back**

- **Ingress configuration:** restore the missing `UPSTREAM_ORIGIN` or `REWRITE_RULES_JSON` binding and probe again.
- **Ingress version:** restore the previous Worker version. Cron schedules do not follow a version rollback, so read them back too. The restored version must still serve the scheduled handler.
- **Edge Functions:** there is no automatic rollback. Republish the last good frozen artifact with [deploy-frozen-edge.cjs](../../scripts/edge/deploy-frozen-edge.cjs), as in [Promote frozen Edge Functions](production-release.md#promote-frozen-edge-functions). Check that it works with the current schema first.
- **DEV:** `dev-health` restores the ingress itself. See [Post-deploy health and rollback](../../DELIVERY.md#post-deploy-health-and-rollback) for the outcomes that need an operator.

## Database and Auth

**Triage**

1. If `supabase-auth` fails but `supabase-db` passes, check [Supabase status](https://status.supabase.com) and the public API key. If both fail, treat it as a database incident.
2. Connect through the session pooler with a read-only transaction. Check connections, then blockers. Leave out `query` text, which can hold customer data.

```sql
SELECT state, wait_event_type, count(*), current_setting('max_connections') AS max_connections
FROM pg_stat_activity GROUP BY 1, 2 ORDER BY 3 DESC;

SELECT pid, pg_blocking_pids(pid) AS blocked_by, state, now() - xact_start AS age, application_name
FROM pg_stat_activity WHERE cardinality(pg_blocking_pids(pid)) > 0 ORDER BY age DESC;
```

**Pooler saturation**

- Find the `application_name` holding the connections. Stop that job or roll back the release that raised its concurrency.
- Cancel a runaway read with `pg_cancel_backend(pid)`. Use `pg_terminate_backend(pid)` only for a session that stays `idle in transaction` and blocks others.
- Raise compute or pool size only after finding the cause. Added compute is a cost the owner must approve.

**Blocked or failed migration**

- Do not terminate a migration that is still progressing. If application traffic is queued behind its lock, cancel the migration first.
- Follow [Recover from an unsuccessful apply](database-deploy-runbook.md#recover-from-an-unsuccessful-apply). Keep the apply guard in place, reconcile the history and roll forward. Never edit a landed migration.

**Stale or missing backup**

- Check the newest completed backup. The age limit is the approved recovery-point limit. The token needs only `backups_read`.

```bash
export SUPABASE_PROJECT_REF BACKUP_MAX_AGE_HOURS
node scripts/deploy/check-supabase-backup.cjs < "$BACKUP_READ_TOKEN_FILE"
```

- `no fresh completed backup`: stop all production applies, check the provider's backup page and open a support case. `HTTP 401` or `403` is a token fault, not a missing backup.
- Restoring overwrites live data and needs the owner's approval. Record the data-loss window first. [stg-backup-restore.sh](../../scripts/deploy/stg-backup-restore.sh) rehearses a restore in an isolated container for a staging release candidate; it cannot restore production.

## Outbound relay and egress proxy

The ingress Worker's cron calls `outbound-wake` every minute, which starts `api-caller`. In production, partner calls leave only through the guarded egress proxy.

**Triage**

```sql
SELECT endpoint_matches, dispatch_enabled, blocked_with_pending_work
FROM public.outbound_wake_relay_state_v1();

SELECT alert_type, count(*), max(created_at) FROM public.ops_alerts
WHERE alert_type LIKE 'outbound_wake_%' AND created_at > now() - interval '1 hour' GROUP BY 1;

SELECT status, count(*), min(scheduled_at) AS oldest_due FROM public.outbound_calls
WHERE status IN ('pending_edge', 'failed') AND COALESCE(scheduled_at, now()) <= now() GROUP BY 1;
```

| Signal                                                  | Meaning                                                                          | Action                                                             |
| ------------------------------------------------------- | -------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `outbound_wake_relay_blocked`, `endpoint_matches` false | The dispatch policy has a missing or wrong endpoint                              | Sync the endpoint, below                                           |
| `outbound_wake_relay_blocked`, `dispatch_enabled` false | Dispatch is off while work is due                                                | Confirm that nobody turned it off on purpose, then sync            |
| `outbound_wake_scheduler_stale`                         | Work is due but the relay has not run within the `ops_queue_health_policy` limit | Check the ingress version, its cron schedule and `UPSTREAM_ORIGIN` |
| No alert, one partner failing                           | Partner outage or expired credentials                                            | Contact the partner; other tenants are unaffected                  |
| Every partner failing                                   | Egress proxy                                                                     | Check the proxy, below                                             |

**Sync the endpoint.** [sync-outbound-wake-endpoint.sh](../../scripts/deploy/sync-outbound-wake-endpoint.sh) needs `SUPABASE_PROJECT_REF`, `SUPABASE_ACCESS_TOKEN` and `SUPABASE_DB_PASSWORD`. Set `EDGE_DISPATCH_ENABLED=true` explicitly: when unset, the script turns dispatch **off**. Both `endpoint_matches_expected` and `enabled_matches_expected` must print `true`.

**Egress proxy**

- `guarded proxy transport is unavailable` means that the proxy secrets are missing or unusable. `Egress deadline exceeded` means that the proxy or the partner is too slow.
- Check that all three proxy secrets are set. This reads digests, not values, and must print `egress_mode=proxy`:

```bash
"$SUPABASE_CLI" secrets list --project-ref "$SUPABASE_PROJECT_REF" --output json |
  DEPLOY_ENV=prod node scripts/deploy/guarded-egress.cjs
```

- Restore the proxy or its credentials. Never switch the egress policy to direct transport to clear a backlog: that removes private-network protection and the fixed address that partners allow.

**Recover the backlog.** Due calls resume on the next relay run. Calls that used every retry stay failed. Review them in Console V2 under Integrations, Health, and resend with **Send again**. First check that the partner did not already process the call.

### Activate signed audit delivery

1. Apply the audit outbox and worker migrations, then publish both existing functions from the [Edge inventory](../../config/edge/functions.json). Keep JWT verification on `api-caller`. Check the minute trigger, relay admission, Edge dispatch policy, worker JWT and guarded proxy above. The audit path always requires the proxy, including on DEV.
2. Approve the tenant and receiving endpoint for audit data. Use a canonical HTTPS URL on the default port with no user info, query, fragment or secrets. Configure the tenant’s effective `outbound_egress_policy` with the exact hostname in `domain_allowlist`, a valid `domain_denylist`, HTTPS and private-network protections enabled, `guarded_proxy`, POST, and the headers `content-type`, `idempotency-key` and `x-masarx-signature`. Preserve any permissions that other outbound calls need. Check payload and timeout limits. Redirects are never followed.
3. Provision a unique random signing key through Vault and the receiver’s secure key store. Use at least 32 random bytes encoded as hex, with the same text at both ends. The Vault name and destination’s `signing_secret_ref` must both be `audit-delivery:<organization UUID>:<lowercase SHA-256 hex of the exact UTF-8 endpoint URL>`. Only the reference goes into `public.create_audit_delivery_destination_v1`. This service-only operation enables delivery of new events.
4. The receiver verifies `X-MasarX-Signature` as `sha256=<lowercase HMAC-SHA256 hex>` over the raw body bytes before parsing JSON. Deduplicate by `Idempotency-Key` (event UUID and destination UUID joined by a colon). Return 2xx for accepted duplicates. The worker reserves an attempt just before sending. If its receipt is lost, reclaim after the 90-second lease records `audit_receipt_missing`, consuming an attempt and applying the destination retry limit and backoff. Check receiver records before acting on a missing receipt.
5. Check a synthetic event in an isolated environment with `api.ui_audit_delivery_health_v1`. Each scheduled batch signs and leases up to ten items, one send at a time. The worker stops starting new claims after 30 seconds. An unavailable signing key leaves unsigned work waiting until recheck or retention expiry. A stale signed request or blocked configuration can end in `dead`. Network failures, 408, 425, 429 and 5xx use the destination retry policy.

To stop delivery, disable the destination under privileged database administration. Drain before rotating a key to avoid invalidating pending signatures. Review `audit.signing_unavailable`, `audit.worker_failed` and `audit.delivery_finished` in structured logs. Never paste keys, bodies, signatures or receiver responses into logs or tickets.

## Label renderer

**Triage**

1. In Console V2, open Integrations, Health. **Queues** shows waiting work, and **Stopped labels** shows failed jobs, exhausted jobs and jobs whose lease expired over 10 minutes ago.
2. Measure the backlog and the dispatcher:

```sql
SELECT status, count(*), min(scheduled_at) AS oldest FROM public.label_jobs
WHERE status <> 'succeeded' GROUP BY 1;

SELECT d.status, count(*), max(d.start_time) FROM cron.job_run_details d
JOIN cron.job j USING (jobid)
WHERE j.jobname = 'label_renderer_dispatch' AND d.start_time > now() - interval '1 hour' GROUP BY 1;
```

| Signal                                     | Likely fault                                                                              |
| ------------------------------------------ | ----------------------------------------------------------------------------------------- |
| `pending` grows, no recent dispatcher runs | Scheduler paused or failing                                                               |
| `pending` grows, dispatcher succeeds       | Renderer URL, invoke credential or function failure                                       |
| Response has `state_persisted: false`      | The label rendered but its result was not saved, usually a lost lease or a database fault |
| `failed` grows with one `error_reason`     | A template, asset or storage fault                                                        |

**Mitigate and roll back**

- **Credential mismatch:** follow [Label renderer credentials](label-provider-credentials.md). Write the secret only through the service path.
- **Result not saved:** fix the database first. Do not mark jobs `succeeded` by hand; the file reference would be missing.
- **Bad release:** republish the last good frozen Edge artifact, as for [other Edge Functions](#api-ingress-and-edge-functions).
- **Bad template:** publish a corrected template version for that tenant. Queued jobs keep the snapshot they were created with, so print those labels again.
- Once one label renders, use **Try again** on the stopped labels. Each job allows three manual retries, so fix the cause first.

## Web surfaces

**Triage**

1. Probe `/`. If the page loads but sign-in or data fails, go to [Database and Auth](#database-and-auth) or [API ingress and Edge Functions](#api-ingress-and-edge-functions).
2. Compare the start time with the last publication of that surface. If only one surface fails, suspect its release. If Console and Portal fail together, check [Vercel status](https://www.vercel-status.com). For Console V2 and Landing, check [Cloudflare status](https://www.cloudflarestatus.com).
3. CORS errors in every browser after a deploy point to an origin allowlist. For staging, [check-stg-env.cjs](../../scripts/deploy/check-stg-env.cjs) names the bad setting without printing its value.
4. If LCP is over 2.5 s or INP is over 200 ms at p75, compare the failing route with the last good release. For Console and Portal, build both and run `npm run check:bundle-budgets`. If the document response is slow too, the cause is the server, not the bundle.

**Roll back**

| Surface         | Action                                                  |
| --------------- | ------------------------------------------------------- |
| Console, Portal | Point the domain back at the previous Vercel deployment |
| Console V2      | Restore the previous Worker version                     |
| Landing         | Verify and republish the last good archive, below       |

Check that the older version works with the current database schema and API. After the rollback, probe `/` and sign in once.

**Landing archive.** Download and verify `landing.tar.gz` using [Landing archive retention and rollback](../../DELIVERY.md#landing-archive-retention-and-rollback). Stop if the checksum or attestation fails. Extract it into an empty directory and publish that directory with the `pages deploy` command in [Promote frozen Edge Functions](production-release.md#promote-frozen-edge-functions).

## Close the incident

1. Keep watching until the probe passes and both fast-page windows are below their burn rate.
2. Confirm that queues are draining and no `outbound_wake_%` alert is recent.
3. Record the cause, the duration and the error budget used in the issue. Fix a product bug with a regression test.
4. If the budget is spent, put reliability fixes ahead of feature releases for that service until it recovers.
