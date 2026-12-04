# Workflow: Outbound API Templates & Provider Calls

Although full HTTP callouts are mocked in local development, we validate the configuration scaffolding that powers them.

## Seed Baseline

- Provider `twilio_sms` (`providers`).
- Auth config secret `signing_secret` is stored in Supabase Vault (referenced by `provider_auth_configs.credentials_vault_id`); resolve via `public.get_provider_auth_credential(<auth_config_id>, 'signing_secret')` (service_role).
- Operation templates and rate limits are currently smoke-tested via SQL snapshots.

## Regression Checklist

| Scenario | Command | Validation |
| --- | --- | --- |
| Provider present & enabled | `node scripts/data/seed-test-data.js` (implicit) | `SELECT name, enabled FROM providers WHERE name = 'twilio_sms';` |
| Auth config accessible | Same | `SELECT auth_type, credentials_vault_id FROM provider_auth_configs WHERE provider_id = ...;` |
| Auth secret resolvable (service_role) | Same | `SELECT public.get_provider_auth_credential(<auth_config_id>, 'signing_secret');` |
| Mapping config connected to operation_template | Same | `SELECT mapping_config_id FROM operation_templates WHERE provider_id = ...;` |
| Saved operation template HTTP method | Hosted [Mapping Studio integration suite](../../../tests/integration/mapping-studio-runtime-save.test.js) | The tenant-scoped resource read returns the persisted `method` and omits raw request templates. A read of another tenant's template returns no row. |
| Worker registry knows about outbound API handler | `npm run test:integration` (`partition-functions` + existing suites) | `SELECT handler_key FROM worker_action_handlers WHERE handler_key = 'call_supplier_api';` |

## Label renderer receipts

New leased label renderer jobs return a negative, JavaScript-safe integer request ID. The job UUID is the lease identifier. The receipt ID remains stable through claim and completion. Positive receipt IDs issued before the cutover use the same readback while existing work drains. The label print handler and workflow output readback accept both ranges.
