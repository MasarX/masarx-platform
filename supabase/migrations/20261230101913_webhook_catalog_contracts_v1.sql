-- Complete the webhook catalog contracts without changing the dispatch RPCs.
BEGIN;
SET LOCAL lock_timeout = '10s';
SET LOCAL search_path TO public, extensions, pg_temp;

-- The generic refresh selects every column. Keep these projections explicit so
-- routing material, filters, free-form reasons and test payloads stay private.
CREATE VIEW api.webhook_destinations WITH (security_invoker = true) AS
SELECT id, organization_id, client_id, name, enabled, circuit_state, failure_count,
       last_failure_at, disabled_at, recovered_at, created_at, updated_at
FROM public.webhook_destinations;

CREATE VIEW api.webhook_event_schema_catalog WITH (security_invoker = true) AS
SELECT id, event_key, version, title_en, title_ar, description_en, description_ar, created_at
FROM public.webhook_event_schema_catalog
WHERE is_active;

-- A destination FK alone does not establish that the child has the same scope.
CREATE VIEW api.webhook_subscriptions WITH (security_invoker = true) AS
SELECT s.id, s.organization_id, s.client_id, s.destination_id, s.event_key,
       s.schema_version, s.enabled, s.created_at, s.updated_at
FROM public.webhook_subscriptions s
JOIN public.webhook_destinations d
  ON (d.id, d.organization_id, d.client_id) = (s.destination_id, s.organization_id, s.client_id);

CREATE VIEW api.webhook_destination_state_transitions WITH (security_invoker = true) AS
SELECT t.id, t.organization_id, t.client_id, t.destination_id, t.from_state,
       t.to_state, t.failure_count, t.occurred_at
FROM public.webhook_destination_state_transitions t
JOIN public.webhook_destinations d
  ON (d.id, d.organization_id, d.client_id) = (t.destination_id, t.organization_id, t.client_id);

CREATE VIEW api.webhook_test_events WITH (security_invoker = true) AS
SELECT e.id, e.organization_id, e.client_id, e.destination_id, e.event_key,
       e.schema_version, e.created_at
FROM public.webhook_test_events e
JOIN public.webhook_destinations d
  ON (d.id, d.organization_id, d.client_id) = (e.destination_id, e.organization_id, e.client_id);

REVOKE ALL ON api.webhook_destinations, api.webhook_event_schema_catalog,
  api.webhook_subscriptions, api.webhook_destination_state_transitions, api.webhook_test_events
  FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON api.webhook_destinations, api.webhook_event_schema_catalog,
  api.webhook_subscriptions, api.webhook_destination_state_transitions, api.webhook_test_events
  TO authenticated, service_role;

-- Retain operational evidence while excluding sensitive values from both
-- before and after images, including newly added columns by default.
INSERT INTO public.audit_redaction_rules (table_schema, table_name, mode, columns)
VALUES
  ('public', 'webhook_destinations', 'allowlist',
   ARRAY['id','organization_id','client_id','enabled','failure_threshold','recovery_probe_after_seconds',
         'circuit_state','failure_count','last_failure_at','circuit_opened_at','next_probe_at',
         'probe_in_flight_at','disabled_at','recovered_at','created_at','updated_at']),
  ('public', 'webhook_subscriptions', 'allowlist',
   ARRAY['id','organization_id','client_id','destination_id','event_key','schema_version','enabled','created_at','updated_at']),
  ('public', 'webhook_destination_state_transitions', 'allowlist',
   ARRAY['id','organization_id','client_id','destination_id','from_state','to_state','failure_count','occurred_at']),
  ('public', 'webhook_test_events', 'allowlist',
   ARRAY['id','organization_id','client_id','destination_id','event_key','schema_version','created_at']);

-- Unlike the shared circuit_state category, a webhook can be disabled, never
-- open. Do not make disabled valid on other circuit breakers.
INSERT INTO public.lookup_definitions (category, description, owner_role, approval_policy, is_mutable)
VALUES ('webhook_circuit_state', 'Webhook destination circuit state', 'engineering', 'tier_1', false);

-- Platform users can extend even immutable categories. Pin all three columns
-- to the states seeded here so later lookup additions cannot widen the contract.
WITH seeded_states AS (
  INSERT INTO public.lookup_values (lookup_definition_id, value, label, sort_order, status)
  SELECT d.id, v.value, v.label, v.sort_order, 'active'
  FROM public.lookup_definitions d
  CROSS JOIN (VALUES ('closed', 'Closed', 10), ('disabled', 'Disabled', 20),
                     ('half_open', 'Half open', 30)) AS v(value, label, sort_order)
  WHERE d.category = 'webhook_circuit_state'
  RETURNING value
)
INSERT INTO public.lookup_column_contracts (table_schema, table_name, column_name, lookup_category, allowed_values)
SELECT 'public', table_name, column_name, 'webhook_circuit_state', ARRAY(SELECT value FROM seeded_states ORDER BY value)
FROM (VALUES ('webhook_destinations', 'circuit_state'),
             ('webhook_destination_state_transitions', 'from_state'),
             ('webhook_destination_state_transitions', 'to_state')) AS c(table_name, column_name)
UNION ALL
SELECT 'public', 'webhook_destinations', 'method', 'http_method', ARRAY['POST','PUT','PATCH'];

-- Match apply_lookup_column_contracts' names so future refreshes replace these
-- triggers in place without locking every contracted table during this repair.
CREATE TRIGGER trg_lookup_contract_3a5811d62d0e
  BEFORE INSERT OR UPDATE OF method, circuit_state ON public.webhook_destinations
  FOR EACH ROW EXECUTE FUNCTION public.enforce_lookup_column_contracts();
CREATE TRIGGER trg_lookup_contract_0ffb1e60544e
  BEFORE INSERT OR UPDATE OF from_state, to_state ON public.webhook_destination_state_transitions
  FOR EACH ROW EXECUTE FUNCTION public.enforce_lookup_column_contracts();

-- FK checks need full leading-column indexes even for disabled subscriptions.
CREATE INDEX idx_webhook_destinations__client_id__fk ON public.webhook_destinations (client_id);
CREATE INDEX idx_webhook_destinations__auth_config_id__fk ON public.webhook_destinations (auth_config_id);
CREATE INDEX idx_webhook_subscriptions__organization_id__fk ON public.webhook_subscriptions (organization_id);
CREATE INDEX idx_webhook_subscriptions__client_id__fk ON public.webhook_subscriptions (client_id);
CREATE INDEX idx_webhook_destination_state_transitions__client_id__fk
  ON public.webhook_destination_state_transitions (client_id);
CREATE INDEX idx_webhook_test_events__organization_id__fk ON public.webhook_test_events (organization_id);
CREATE INDEX idx_webhook_test_events__client_id__fk ON public.webhook_test_events (client_id);
CREATE INDEX idx_webhook_test_events__outbound_call_id__fk ON public.webhook_test_events (outbound_call_id);

-- Take the stronger table locks only after the indexes are built.
ALTER TABLE public.webhook_destinations
  DROP CONSTRAINT webhook_destinations_method_check,
  DROP CONSTRAINT webhook_destinations_circuit_state_check;
ALTER TABLE public.webhook_destination_state_transitions
  DROP CONSTRAINT webhook_destination_state_transitions_from_state_check,
  DROP CONSTRAINT webhook_destination_state_transitions_to_state_check;

COMMIT;
