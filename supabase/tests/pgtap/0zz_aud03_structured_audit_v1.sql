BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SELECT plan(38);

SELECT ok(EXISTS (SELECT 1 FROM public.table_contracts WHERE table_schema = 'public'
  AND table_name = 'saas_billing_profiles' AND audit_enabled IS FALSE), 'billing profiles use structured audit events');
SELECT ok(EXISTS (SELECT 1 FROM public.table_contracts WHERE table_schema = 'public'
  AND table_name = 'client_api_keys' AND audit_enabled IS FALSE), 'API keys use structured audit events');
SELECT ok(EXISTS (SELECT 1 FROM public.audit_redaction_rules WHERE table_schema = 'public'
  AND table_name = 'saas_payment_methods' AND columns @> ARRAY['provider_reference']::text[]), 'payment method secrets are redacted');
SELECT ok(EXISTS (SELECT 1 FROM public.audit_redaction_rules WHERE table_schema = 'public'
  AND table_name = 'integration_connections' AND columns @> ARRAY['oauth_metadata']::text[]), 'OAuth metadata is redacted');
SELECT ok(EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.client_api_keys'::regclass
  AND tgname = 'audit_aud03_event'), 'API key lifecycle trigger exists');
SELECT ok(EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.integration_connections'::regclass
  AND tgname = 'audit_aud03_event'), 'OAuth lifecycle trigger exists');
SELECT ok(EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.saas_subscription_events'::regclass
  AND tgname = 'audit_aud03_event'), 'subscription-event lifecycle trigger exists');
SELECT ok(NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.client_api_keys'::regclass
  AND tgname = 'audit_row_change'), 'API keys do not create raw row snapshots');
SELECT ok(NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.saas_billing_profiles'::regclass
  AND tgname = 'audit_row_change'), 'billing profiles do not create raw row snapshots');

SELECT is(public.audit_aud03_change_v1('{"reference":"old"}', '{"reference":"new"}', 'reference', TRUE),
  '{"reference":{"hidden":true}}'::jsonb, 'hidden fields retain only a changed marker');
SELECT is(public.audit_aud03_change_v1('{"status":"draft"}', '{"status":"active"}', 'status'),
  '{"status":{"from":"draft","to":"active"}}'::jsonb, 'allowlisted fields retain before and after');
SELECT is(public.audit_aud03_change_v1('{"status":"active"}', '{"status":"active"}', 'status'),
  '{}'::jsonb, 'unchanged fields are omitted');
SELECT ok(public.audit_aud03_change_v1('{"api_key":"old"}', '{"api_key":"new"}', 'api_key', TRUE)
  ? 'api_key' AND (public.audit_aud03_change_v1('{"api_key":"old"}', '{"api_key":"new"}', 'api_key', TRUE)->'api_key'->>'hidden')::boolean,
  'secret-looking fields are represented as hidden markers');

SELECT is(public.audit_aud03_action_v1('saas_plan_versions', 'UPDATE', '{"published_at":null}', '{"published_at":"2026-12-30T00:00:00Z"}'),
  'billing.plan_published', 'plan publication is detected from a null-to-instant transition');
SELECT is(public.audit_aud03_action_v1('client_api_keys', 'UPDATE', '{"stopped_at":null}', '{"stopped_at":"2026-12-30T00:00:00Z"}'),
  'developer.api_key_revoked', 'API key revocation is detected from a null-to-instant transition');
SELECT is(public.audit_aud03_action_v1('client_api_keys', 'UPDATE', '{"replaced_by":null}', '{"replaced_by":"00000000-0000-0000-0000-000000000001"}'),
  'developer.api_key_rotated', 'API key rotation is detected from a null-to-key transition');
SELECT is(public.audit_aud03_action_v1('integration_connections', 'UPDATE', '{"auth_type":"oauth2","status":"draft"}', '{"auth_type":"oauth2","status":"ready"}'),
  'integrations.oauth_connection_activated', 'OAuth activation is detected from a status transition');
SELECT is(public.audit_aud03_action_v1('saas_subscription_events', 'INSERT', '{}', '{"event_type":"plan_changed"}'),
  'billing.subscription_event_created', 'subscription-event inserts have a non-null billing action');
SELECT is(public.audit_aud03_action_v1('saas_subscription_events', 'UPDATE', '{"event_type":"plan_changed"}', '{"event_type":"renewed"}'),
  'billing.subscription_event_changed', 'subscription-event updates have a non-null billing action');
SELECT is(public.audit_aud03_action_v1('saas_subscription_events', 'DELETE', '{"event_type":"renewed"}', '{}'),
  'billing.subscription_event_deleted', 'subscription-event deletes have a non-null billing action');
SELECT is(public.audit_aud03_action_v1('integration_connections', 'INSERT', '{"auth_type":"oauth2"}', '{"auth_type":"oauth2","status":"draft"}'),
  'integrations.connection_changed', 'OAuth draft creation is not an activation');
SELECT is(public.audit_aud03_action_v1('integration_connections', 'INSERT', '{"auth_type":"oauth2"}', '{"auth_type":"oauth2","status":"ready"}'),
  'integrations.connection_changed', 'OAuth ready inserts are not a draft-to-ready activation');
SELECT is(public.audit_aud03_action_v1('integration_connections', 'UPDATE', '{"auth_type":"oauth2","status":"ready","last_rotated_at":null}', '{"auth_type":"oauth2","status":"ready","last_rotated_at":"2026-12-30T00:00:00Z"}'),
  'integrations.oauth_connection_rotated', 'OAuth rotation is detected on a timestamp transition');
SELECT is(public.audit_aud03_action_v1('integration_connections', 'UPDATE', '{"auth_type":"oauth2","revoked_at":null}', '{"auth_type":"oauth2","revoked_at":"2026-12-30T00:00:00Z"}'),
  'integrations.oauth_connection_revoked', 'OAuth revocation is detected from a null-to-instant transition');
SELECT is(public.audit_aud03_action_v1('integration_plugins', 'UPDATE', '{"status":"draft","active_version_id":null}', '{"status":"active","active_version_id":null}'),
  'integrations.plugin_activated', 'plugin activation is detected from a status transition');
SELECT is(public.audit_aud03_action_v1('integration_plugin_versions', 'UPDATE', '{"activated_at":null}', '{"activated_at":"2026-12-30T00:00:00Z"}'),
  'integrations.plugin_version_activated', 'plugin version activation is detected from a null-to-instant transition');
SELECT is(public.audit_aud03_action_v1('integration_plugin_bindings', 'UPDATE', '{"enabled":false}', '{"enabled":true}'),
  'integrations.plugin_activated', 'plugin binding activation is detected from a boolean transition');
SELECT is(public.audit_aud03_action_v1('integration_plugins', 'UPDATE', '{"status":"draft","active_version_id":null}', '{"status":"draft","active_version_id":"00000000-0000-0000-0000-000000000001"}'),
  'integrations.plugin_activated', 'plugin activation detects a JSON null active-version transition');
SELECT is(public.audit_aud03_action_v1('integration_plugin_versions', 'UPDATE', '{"status":null,"activated_at":null}', '{"status":"active","activated_at":null}'),
  'integrations.plugin_version_activated', 'plugin version activation treats JSON null status as inactive');
SELECT is(public.audit_aud03_action_v1('integration_plugin_bindings', 'UPDATE', '{"enabled":null}', '{"enabled":true}'),
  'integrations.plugin_activated', 'plugin binding activation treats JSON null as disabled');

-- Exercise the actual AFTER triggers. This keeps the NOT NULL action contract and
-- transition classification covered at the database boundary, with synthetic tenants.
SET LOCAL ROLE postgres;
CREATE TEMP TABLE aud03_write_probe (org_id UUID, subscription_event_id UUID, connection_id UUID);
INSERT INTO aud03_write_probe VALUES (gen_random_uuid(), gen_random_uuid(), gen_random_uuid());
INSERT INTO public.organizations (id, name, slug)
SELECT org_id, 'AUD-03 synthetic', 'aud03-' || replace(org_id::text, '-', '') FROM aud03_write_probe;
INSERT INTO public.saas_subscription_events (id, organization_id, event_type, payload)
SELECT subscription_event_id, org_id, 'created', '{"payload_secret":"synthetic"}'::jsonb FROM aud03_write_probe;
SELECT is((SELECT action FROM public.audit_events e JOIN aud03_write_probe p ON e.resource_id = p.subscription_event_id::text
  WHERE e.organization_id = p.org_id AND e.resource_type = 'saas_subscription_event'),
  'billing.subscription_event_created', 'subscription-event INSERT writes a structured non-null audit action');
SELECT ok((SELECT NOT (COALESCE(e.changes, '{}'::jsonb) ? 'payload') FROM public.audit_events e
  JOIN aud03_write_probe p ON e.resource_id = p.subscription_event_id::text
  WHERE e.organization_id = p.org_id AND e.resource_type = 'saas_subscription_event'),
  'subscription-event payload is excluded from structured changes');
INSERT INTO public.integration_connections (
  id, organization_id, owner_scope_type, owner_scope_id, provider_key, name, auth_type,
  status, secret_storage_mode, verifier_secret_hash, config, oauth_metadata
)
SELECT connection_id, org_id, 'tenant', org_id, 'aud03-oauth', 'AUD-03 OAuth', 'oauth2',
  'draft', 'hash_only', repeat('a', 64), '{}'::jsonb, '{"token":"synthetic-oauth-marker"}'::jsonb
FROM aud03_write_probe;
-- Timestamps tie within a transaction and event UUIDs are random. Identify each write by its changes.
CREATE TEMP VIEW aud03_oauth_events AS
SELECT e.action, e.changes, e.metadata FROM public.audit_events e
JOIN aud03_write_probe p ON e.organization_id = p.org_id AND e.resource_id = p.connection_id::text
WHERE e.resource_type = 'oauth_connection';
SELECT is((SELECT action FROM aud03_oauth_events WHERE changes #>> '{status,to}' = 'draft'),
  'integrations.connection_changed', 'OAuth draft INSERT writes a non-activation event');
UPDATE public.integration_connections SET status = 'ready' WHERE id = (SELECT connection_id FROM aud03_write_probe);
SELECT is((SELECT action FROM aud03_oauth_events WHERE changes #>> '{status,from}' = 'draft' AND changes #>> '{status,to}' = 'ready'),
  'integrations.oauth_connection_activated', 'OAuth draft-to-ready UPDATE writes activation');
UPDATE public.integration_connections SET last_rotated_at = '2026-12-30T01:00:00Z' WHERE id = (SELECT connection_id FROM aud03_write_probe);
SELECT is((SELECT action FROM aud03_oauth_events WHERE changes ? 'last_rotated_at'),
  'integrations.oauth_connection_rotated', 'OAuth rotation UPDATE writes the rotation event');
UPDATE public.integration_connections SET revoked_at = '2026-12-30T02:00:00Z', status = 'revoked' WHERE id = (SELECT connection_id FROM aud03_write_probe);
SELECT is((SELECT action FROM aud03_oauth_events WHERE changes ? 'revoked_at'),
  'integrations.oauth_connection_revoked', 'OAuth revocation UPDATE writes the revocation event');

SELECT is((SELECT count(*) FROM aud03_oauth_events), 4::bigint, 'one tenant-scoped event per OAuth write');
SELECT ok(NOT EXISTS (
  SELECT 1 FROM aud03_oauth_events e
  WHERE e.changes ?| ARRAY['oauth_metadata', 'verifier_secret_hash']
     OR to_jsonb(e)::text LIKE '%synthetic-oauth-marker%' OR to_jsonb(e)::text LIKE '%' || repeat('a', 64) || '%'
), 'OAuth events exclude metadata and verifier material');

SELECT * FROM finish();
ROLLBACK;
