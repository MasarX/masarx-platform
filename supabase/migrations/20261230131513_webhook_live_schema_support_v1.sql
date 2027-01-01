BEGIN;
SET LOCAL lock_timeout = '10s';
SET LOCAL search_path TO pg_catalog, pg_temp;

-- The sample sender needs an enabled binding. Preserve sample intent even
-- after a serializer for that version ships.
ALTER TABLE public.webhook_subscriptions ADD COLUMN test_only boolean NOT NULL DEFAULT false;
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
  binding public.webhook_subscriptions;
  event_name text := lower(btrim(p_args->>'event_key'));
  version_no integer;
  sample_only boolean;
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
     OR (p_args ? 'test_only' AND jsonb_typeof(p_args->'test_only') <> 'boolean') THEN
    RAISE EXCEPTION 'webhook_subscription_input_invalid' USING ERRCODE = '22023';
  END IF;
  sample_only := COALESCE((p_args->>'test_only')::boolean, false);
  version_no := (p_args->>'schema_version')::integer;
  IF p_args ? 'schema_version' AND version_no IS NULL THEN
    RAISE EXCEPTION 'webhook_event_schema_not_found' USING ERRCODE = '22023';
  END IF;

  -- A stop must also work for retired or missing contracts. Never insert,
  -- retarget, clear filters or stop a different version on this path.
  IF (p_args->>'enabled')::boolean IS FALSE THEN
    UPDATE public.webhook_subscriptions s SET enabled = false, updated_at = now()
    WHERE (s.destination_id, s.organization_id, s.client_id) = (dest.id, dest.organization_id, dest.client_id)
      AND s.event_key = event_name AND (version_no IS NULL OR s.schema_version = version_no)
      AND (NOT sample_only OR s.test_only)
    RETURNING * INTO binding;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'webhook_subscription_version_mismatch' USING ERRCODE = '22023';
    END IF;
    RETURN binding;
  END IF;

  -- Keep the original omitted-version default but never interpret JSON null as v1.
  version_no := COALESCE(version_no, 1);
  PERFORM 1 FROM public.webhook_event_schema_catalog c
    WHERE c.event_key = event_name AND c.version = version_no AND c.is_active FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'webhook_event_schema_not_found' USING ERRCODE = '22023';
  END IF;
  IF NOT sample_only AND NOT public.webhook_live_schema_supported_v1(event_name, version_no) THEN
    RAISE EXCEPTION 'webhook_live_schema_unsupported' USING ERRCODE = '22023';
  END IF;

  -- Check the conflicting row under its write lock, including concurrent
  -- live installs. A sample must never replace an existing live binding.
  INSERT INTO public.webhook_subscriptions AS s
    (organization_id, client_id, destination_id, event_key, schema_version, filter, enabled, test_only)
  VALUES (dest.organization_id, dest.client_id, dest.id, event_name, version_no,
          COALESCE(p_args->'filter', '{}'::jsonb), true, sample_only)
  ON CONFLICT (destination_id, event_key) DO UPDATE
    SET schema_version = EXCLUDED.schema_version, filter = EXCLUDED.filter,
        enabled = true, test_only = EXCLUDED.test_only, updated_at = now()
    WHERE (s.organization_id, s.client_id) = (EXCLUDED.organization_id, EXCLUDED.client_id)
      AND (s.test_only OR NOT EXCLUDED.test_only)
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
