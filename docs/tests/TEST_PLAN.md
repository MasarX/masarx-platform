# Master Test Plan

This matrix tracks what we verify and what evidence to capture. Use the [testing guide](../guides/TESTING_GUIDE.md#hosted-suite-coverage) for hosted and [focused runs](../guides/TESTING_GUIDE.md#run-one-test-file). Use the [verification guide](../guides/VERIFICATION.md#run-a-journey) for running-app checks.

## Workflow Matrix

| Area | Key scenarios | Automation | Baseline | Evidence |
| --- | --- | --- | --- | --- |
| Schema & migrations | RLS enabled, policies present, constraints/index contracts | [pgTAP](../guides/TESTING_GUIDE.md#2-pgtap-schema--rls-verification) | Isolated database with migrations applied | CI pgTAP output |
| Config validation | Schema registry, provider defaults, template sanity | [Configuration validator](../../scripts/qa/validate-configs.js) and [hosted database checks](../guides/TESTING_GUIDE.md#hosted-suite-coverage) | Migrations applied | Validator and database lint output |
| Deterministic seed | Baseline org/client/sender/providers/webhook sources | [Seed baselines](SEED_BASELINES.md) | Clean, isolated environment | Seed output and spot-check SQL |
| Webhook ingest | 200/202 ACK, idempotency replay, HMAC pass/fail, JSON schema toggle | [Webhook contracts](../../supabase/tests/pgtap/0zz_webhook_api_hardening_v1.sql), [HMAC contracts](../../supabase/tests/pgtap/0zz_console_v2_webhook_hmac_policy_v1.sql) and [schema toggle integration](../../tests/integration/webhook-ingest-schema.test.js) | Seed baseline + ingest policies | Suite output and inbox and response-event rows |
| Outbound queue | Lease/complete lifecycle, retry paths, edge dispatch hooks | [Outbound queue integration](../../tests/integration/outbound-queue.test.js) | Seed baseline + provider auth config | Jest output and `outbound_calls` transitions |
| Geocoding | Primary/fallback/cache/manual-review paths | [Geocoding integration suites](../../tests/integration/geocoding/) | Seed baseline + geocoding policy | Jest output and `geocoding_attempts` / `decision_log` rows |
| Labels | Policy, render, upload, decision trail | [Integration suites](../guides/TESTING_GUIDE.md#3-integration-tests-jest-cloud-db) | Seed baseline + renderer defaults | Jest output, label tables and storage evidence |
| RLS isolation | Tenant/client isolation + sensitive tables denied | [Integration RLS tests](../guides/TESTING_GUIDE.md#3-integration-tests-jest-cloud-db) and [pgTAP contracts](../guides/TESTING_GUIDE.md#2-pgtap-schema--rls-verification) | Multi-tenant seed baseline | Jest and pgTAP output |
| Performance | Partition routing + p95 targets under CI load profile | [Load tests](../guides/TESTING_GUIDE.md#5-load-tests-k6) | Seed baseline + isolated test environment | Load output and summary |
