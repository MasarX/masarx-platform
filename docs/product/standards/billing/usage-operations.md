# Billing usage and operations contracts

Console V2 billing reads the immutable `public.usage_events` ledger through tenant-scoped API functions.
`api.saas_usage_history_v1` returns a bounded keyset page with `rows`, `has_more`, and an opaque cursor built from
`occurred_at` and `id`. `api.saas_usage_projection_v1` aggregates the selected half-open UTC period.

Billing operation metrics, renewal queue rows, and dunning replay rows are tenant scoped by RLS and expose IDs,
state, counters, timestamps, and safe error codes only. They never expose actor names, contacts, or raw exception text.
Dunning transitions are `pending → replaying → resolved|failed → dead_letter` and retries remain bounded.

Entitlements are rows in `saas_entitlement_catalog`, keyed by operation, resource, unit, and period. System defaults
use a null organization override. A tenant override wins deterministically. New catalog rows must include English and
Arabic labels and must pass `npm run lint:billing:catalog` before merge.
