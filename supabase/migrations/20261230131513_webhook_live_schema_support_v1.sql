BEGIN;
SET LOCAL lock_timeout = '10s';
SET LOCAL search_path TO pg_catalog, pg_temp;

-- Existing bindings predate live delivery and carry no live opt-in. Keep
-- them sample-only without rewriting rows. New subscriptions default to live
-- and the writer checks for an installed emitter before accepting them.
ALTER TABLE public.webhook_subscriptions ADD COLUMN test_only boolean NOT NULL DEFAULT true;
ALTER TABLE public.webhook_subscriptions ALTER COLUMN test_only SET DEFAULT false;
UPDATE public.audit_redaction_rules SET columns = array_append(columns, 'test_only')
WHERE table_schema = 'public' AND table_name = 'webhook_subscriptions' AND mode = 'allowlist';

CREATE OR REPLACE VIEW api.webhook_subscriptions WITH (security_invoker = true) AS
SELECT s.id, s.organization_id, s.client_id, s.destination_id, s.event_key,
       s.schema_version, s.enabled, s.created_at, s.updated_at, s.test_only
FROM public.webhook_subscriptions s
JOIN public.webhook_destinations d
  ON (d.id, d.organization_id, d.client_id) = (s.destination_id, s.organization_id, s.client_id);

-- Catalog publication enables samples. Only a deployed emitter can make a
-- version deliverable. Its trigger registration becomes visible at commit.
CREATE FUNCTION public.webhook_live_schema_supported_v1(p_event_key text, p_version integer)
RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER SET search_path TO pg_catalog, pg_temp AS $$
  SELECT EXISTS (
    SELECT FROM public.webhook_event_schema_catalog c
    WHERE c.event_key = p_event_key AND c.version = p_version AND c.is_active
      AND (c.event_key, c.version) = ('shipment.status_changed', 1)
      AND EXISTS (
        SELECT FROM pg_catalog.pg_trigger t
        WHERE t.tgrelid = 'public.shipments'::regclass
          AND t.tgname = 'trg_webhook_status_changed_v1'
          AND t.tgfoid = to_regprocedure('public.webhook_status_changed_v1()')
          AND t.tgenabled IN ('O', 'A')
      )
  )
$$;

CREATE OR REPLACE FUNCTION public.upsert_webhook_subscription_v1(p_args jsonb)
RETURNS public.webhook_subscriptions
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
DECLARE
  dest public.webhook_destinations;
  prior public.webhook_subscriptions;
  binding public.webhook_subscriptions;
  event_name text := lower(btrim(p_args->>'event_key'));
  version_no integer;
  sample_only boolean;
  event_filter jsonb;
BEGIN
  PERFORM public.assert_capability_v1('webhooks.write');
  SELECT * INTO dest FROM public.webhook_destinations d
    WHERE d.id = NULLIF(p_args->>'destination_id','')::uuid
      AND public.webhook_destination_scope_allowed_v1(d.organization_id, d.client_id)
    FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'webhook_destination_scope_denied' USING ERRCODE = '42501';
  END IF;

  IF (p_args ? 'enabled' AND jsonb_typeof(p_args->'enabled') <> 'boolean')
     OR (p_args ? 'test_only' AND jsonb_typeof(p_args->'test_only') <> 'boolean')
     OR (p_args ? 'filter' AND jsonb_typeof(p_args->'filter') <> 'object') THEN
    RAISE EXCEPTION 'webhook_subscription_input_invalid' USING ERRCODE = '22023';
  END IF;
  IF p_args->'schema_version' = 'null'::jsonb THEN
    RAISE EXCEPTION 'webhook_event_schema_not_found' USING ERRCODE = '22023';
  END IF;

  -- Resolve partial writes against the locked binding, never creation defaults.
  SELECT * INTO prior FROM public.webhook_subscriptions s
    WHERE (s.destination_id, s.organization_id, s.client_id) = (dest.id, dest.organization_id, dest.client_id)
      AND s.event_key = event_name FOR UPDATE;
  sample_only := COALESCE((p_args->>'test_only')::boolean, prior.test_only, false);
  version_no := COALESCE((p_args->>'schema_version')::integer, prior.schema_version, 1);
  event_filter := COALESCE(p_args->'filter', prior.filter, '{}'::jsonb);

  -- A partial toggle for a removed binding must not recreate it as live v1.
  IF (prior.id IS NULL AND p_args ? 'enabled' AND NOT (p_args ? 'schema_version'))
     OR (p_args ? 'expected_schema_version' AND (prior.id IS NULL
         OR (p_args->>'expected_schema_version')::integer IS DISTINCT FROM prior.schema_version)) THEN
    RAISE EXCEPTION 'webhook_subscription_version_mismatch' USING ERRCODE = '22023';
  END IF;
  IF (p_args ? 'expected_filter' AND p_args->'expected_filter' IS DISTINCT FROM prior.filter)
     OR (prior.id IS NOT NULL AND event_filter <> prior.filter AND NOT (p_args ? 'expected_filter')) THEN
    RAISE EXCEPTION 'webhook_subscription_filter_mismatch' USING ERRCODE = '22023';
  END IF;

  -- A stop must also work for retired or missing contracts. Never insert,
  -- retarget, clear filters or stop a different version on this path.
  IF (p_args->>'enabled')::boolean IS FALSE THEN
    IF prior.id IS NULL OR version_no <> prior.schema_version OR sample_only <> prior.test_only
       OR event_filter <> prior.filter THEN
      RAISE EXCEPTION 'webhook_subscription_version_mismatch' USING ERRCODE = '22023';
    END IF;
    UPDATE public.webhook_subscriptions SET enabled = false, updated_at = now()
      WHERE id = prior.id RETURNING * INTO binding;
    RETURN binding;
  END IF;

  -- A sample cannot replace a live binding. Promotion requires explicit
  -- test_only=false, enabled=true and the intended version. Even a paused
  -- live subscription can suppress legacy delivery for the same URL.
  IF prior.test_only <> sample_only AND (sample_only OR NOT (p_args ? 'schema_version')
     OR (p_args->>'enabled')::boolean IS NOT TRUE) THEN
    RAISE EXCEPTION 'webhook_subscription_conflict' USING ERRCODE = '22023';
  END IF;
  PERFORM 1 FROM public.webhook_event_schema_catalog c
    WHERE c.event_key = event_name AND c.version = version_no AND c.is_active FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'webhook_event_schema_not_found' USING ERRCODE = '22023';
  END IF;
  IF NOT sample_only AND NOT public.webhook_live_schema_supported_v1(event_name, version_no) THEN
    RAISE EXCEPTION 'webhook_live_schema_unsupported' USING ERRCODE = '22023';
  END IF;

  IF version_no <> prior.schema_version AND NOT (p_args ? 'expected_schema_version') THEN
    RAISE EXCEPTION 'webhook_subscription_version_mismatch' USING ERRCODE = '22023';
  END IF;

  -- If a concurrent insert won, or ownership differs, no locked row matches.
  -- Do not apply defaults computed for a new binding to the conflicting row.
  INSERT INTO public.webhook_subscriptions AS s
    (organization_id, client_id, destination_id, event_key, schema_version, filter, enabled, test_only)
  VALUES (dest.organization_id, dest.client_id, dest.id, event_name, version_no, event_filter,
          COALESCE((p_args->>'enabled')::boolean, prior.enabled, true), sample_only)
  ON CONFLICT (destination_id, event_key) DO UPDATE
    SET schema_version = EXCLUDED.schema_version, filter = EXCLUDED.filter,
        enabled = EXCLUDED.enabled, test_only = EXCLUDED.test_only, updated_at = now()
    WHERE s.id = prior.id
  RETURNING * INTO binding;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'webhook_subscription_conflict' USING ERRCODE = '22023';
  END IF;
  RETURN binding;
END;
$$;

-- Keep the existing resolver closed during the gap before emitter rollout.
CREATE OR REPLACE FUNCTION public.resolve_webhook_destinations_v1(
  p_organization_id uuid, p_client_id uuid, p_event_key text DEFAULT NULL
)
RETURNS SETOF public.webhook_destinations
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
BEGIN
  IF public.request_role_is_service_v1() IS NOT TRUE THEN
    PERFORM public.assert_capability_v1('webhooks.read');
  END IF;
  RETURN QUERY SELECT d.* FROM public.webhook_destinations d
    JOIN public.webhook_subscriptions s
      ON (s.destination_id, s.organization_id, s.client_id) = (d.id, d.organization_id, d.client_id)
    WHERE d.organization_id = p_organization_id AND d.client_id = p_client_id
      AND public.webhook_destination_scope_allowed_v1(p_organization_id, p_client_id)
      AND d.enabled AND d.circuit_state <> 'disabled' AND s.enabled AND NOT s.test_only
      AND (NULLIF(btrim(p_event_key), '') IS NULL OR s.event_key = lower(btrim(p_event_key)))
      AND public.webhook_live_schema_supported_v1(s.event_key, s.schema_version)
    ORDER BY d.created_at, d.id;
END;
$$;

REVOKE ALL ON FUNCTION public.webhook_live_schema_supported_v1(text,integer),
  public.upsert_webhook_subscription_v1(jsonb), public.resolve_webhook_destinations_v1(uuid,uuid,text)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.webhook_live_schema_supported_v1(text,integer),
  public.upsert_webhook_subscription_v1(jsonb), public.resolve_webhook_destinations_v1(uuid,uuid,text)
  TO authenticated, service_role;
COMMIT;
