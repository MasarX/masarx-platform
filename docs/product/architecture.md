# Architecture Overview

```mermaid
flowchart LR
  subgraph Inbound Webhooks
    A[Webhook Source] -->|HTTP POST| B[Edge: webhook-receiver]
    B -->|resolve policy| C[(webhook_inbox)]
    B -->|ack + history| D[(webhook_response_events)]
  end

  C -->|orchestrate| E[progress_workflow_run]
  E --> F[(workflow_runs)]
  E --> G[(workflow_run_steps)]
  E -->|outbound step| H[(outbound_calls)]

  subgraph Outbound
    I[Edge: api-caller] -->|RPC| J[(log_api_call)]
    H -->|claim/dispatch| I
  end

  subgraph Label Renderer
    K[Edge: label-renderer] -->|compose payload| L[(label_jobs)]
    K -->|store PDF| M[(storage: labels)]
    K -->|decision log| N[(decision_log)]
  end

  subgraph Config
    O[(settings / settings_versions)]
    P[(operation_templates)]
    Q[(mapping_configs)]
    R[(operation_handlers)]
  end

  E --> O
  E --> P
  B --> Q
  E --> R
```

Key principles:

- Simple: Single outbound queue, handler registry, DB-orchestrated workflows.
- Scalable: Hash + range partitions; queue + lease model; controlled cron.
- Dynamic: All behavior via settings, templates, mappings, and handler registry - zero hardcoding.
- Secure: RLS on multi-tenant and system tables; edge uses SECURITY DEFINER RPCs; storage buckets private.

## Label worker completion

The worker saves each batch in one `complete_label_jobs` transaction. When a batch includes a failed render, both the original write and its one retry send the same `leased_results_v1` object. The database locks each job in order and checks its in-progress status, attempt number, lease start and unexpired deadline before writing. A mismatch rolls back the whole batch. The worker never renders or leases again during this retry.

Apply the database change first. Older clients can still send arrays. Earlier databases reject the object, and the worker never retries with an unguarded array. If the first transaction committed but its acknowledgement was lost, the retry cannot reapply that result and the worker reports the write as unconfirmed.

A failed render with `state_persisted: true` means the database acknowledged the result and applied its retry policy. HTTP 500 with `state_persisted: false` means the write is unconfirmed. Check the reported job IDs against current job state before intervening. `counts.state_not_persisted` counts every job in the unconfirmed transaction. The worker logs `label_renderer.complete_label_jobs_failed` for each affected job.

## SQL outbound requests

Standalone requests from `dispatch_api_request_v1` enter `outbound_calls` and become visible to the leased Edge worker after commit. `call_api` and `call_api_wait` still return the Edge dispatch envelope when configured for an existing-job handoff. Their standalone path returns a polling receipt without waiting inside the transaction. Use `check_async_response(request_id)` for completion. Results for positive legacy request IDs remain readable during the transport overlap. [Cutover plan](https://github.com/MasarX/masarx-platform/issues/1581)

When a call gets no stored result before its lease ends, `requeue_expired_edge_jobs` decides. An answer that was kept but not processed is processed again without a new call. A call that creates a shipment at a provider ends as failed (`shipment_creation_unknown`), because the provider may have created it: check with the provider before sending it again. Every other call counts an attempt, waits as `outbound_retry_policy` says, and fails when none is left. A reported failure follows the same thought: a call that creates a shipment is retried only when `api-caller` proves that nothing was sent (`request_not_sent`) or when the provider itself answers with a retryable status. A timeout, a broken answer or a gateway status (502, 504, 520, 524) ends as `shipment_creation_unknown`.

## Engine-First Triggers

- **Inbound**: `webhook_inbox` rows always start workflows (intake template) before any other mutation.
- **Internal**: `domain_events` ledger captures shipment actions, address updates, and other system triggers. `run_domain_events_worker()` consults `domain_event_policy` settings and starts the configured workflow template.
- **Completion**: Workflow status transitions update `domain_events` and emit `decision_log` entries automatically.

SystemWork applies per-organization concurrency and rolling-minute limits when `run_domain_events_worker()` dispatches requests and `run_workflow_run_triggers_worker()` starts linked runs. Processing events linked to the same run share one slot. Terminal runs, including stopped runs, release concurrency without refunding minute credit. Claimed fires and started fires with active target workflows occupy linked-run slots. Only a fresh start uses the minute budget. The worker compares its unique `system_work_claim_id` with the stored workflow context and marks idempotent replays as skipped. Inline settings approvals share the request budget after deduplication. When the worker or tenant is paused, busy or at capacity, the settings request rolls back with retryable HTTP 429 (`system_work_requests_busy`). A busy or capped tenant keeps its pending work and other tenants can fill the batch. Without an enabled tenant or system policy, the existing worker batch limit applies.

The live tables-only dataflows reflecting this pattern are kept in:

- `docs/product/diagrams/subsystems-tables-engine-first.mmd`
- `docs/product/diagrams/subsystems-consult-tables.mmd`
- `docs/product/diagrams/subsystems-tables-strict.mmd`

These diagrams map triggers -> workflow engine -> decision_log using the exact table names, ensuring every subsystem demonstrably follows the engine-first, decision-first contract.

Implementation playbook:
- See `docs/product/guides/subsystem-implementation.md` for a step-by-step guide to add new subsystems under the engine + decision ledger contract.


