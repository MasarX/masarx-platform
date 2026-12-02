BEGIN;

SET LOCAL lock_timeout TO '30s';

CREATE INDEX idx_public_tracking_live_cells_captured
  ON public.public_tracking_live_cells (captured_at, client_id, shipment_id);

-- A deleted cell can still be inside its publication interval.
CREATE TABLE public.public_tracking_live_cell_cooldowns (
  shipment_id uuid NOT NULL,
  client_id uuid NOT NULL,
  sampled_at timestamptz NOT NULL,
  PRIMARY KEY (shipment_id, client_id),
  FOREIGN KEY (shipment_id, client_id) REFERENCES public.shipments (id, client_id) ON DELETE CASCADE
);

CREATE INDEX idx_public_tracking_live_cell_cooldowns_sampled
  ON public.public_tracking_live_cell_cooldowns (sampled_at, shipment_id, client_id);

ALTER TABLE public.public_tracking_live_cell_cooldowns ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.public_tracking_live_cell_cooldowns FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.public_tracking_live_cell_cooldowns TO postgres;
CREATE POLICY public_tracking_live_cell_cooldowns_internal ON public.public_tracking_live_cell_cooldowns
  AS RESTRICTIVE FOR ALL TO service_role USING (false) WITH CHECK (false);

INSERT INTO public.table_contracts (
  table_schema, table_name, created_at_required, updated_at_required, audit_enabled, notes
)
VALUES (
  'public', 'public_tracking_live_cell_cooldowns', false, false, false,
  'Internal publication timestamps for removed tracking cells.'
);

CREATE OR REPLACE FUNCTION public.public_tracking_live_cell_limits_v1()
RETURNS TABLE (max_age_seconds integer, refresh_interval interval)
LANGUAGE plpgsql
STABLE
SET search_path TO pg_catalog, pg_temp
AS $function$
BEGIN
  SELECT (sr.schema #>> '{properties,live_delivery,properties,stale_after_seconds,maximum}')::integer
    INTO STRICT max_age_seconds
  FROM public.schema_registry sr
  WHERE sr.category = 'public_tracking_policy' AND sr.version = 1;

  IF max_age_seconds IS NULL OR max_age_seconds < 60 THEN
    RAISE EXCEPTION 'Invalid public_tracking_policy live cell age limit';
  END IF;

  refresh_interval := interval '60 seconds';
  RETURN NEXT;
END;
$function$;

REVOKE ALL ON FUNCTION public.public_tracking_live_cell_limits_v1() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.public_tracking_live_cell_limits_v1() TO postgres;

CREATE OR REPLACE FUNCTION public.remove_ended_public_tracking_live_cell_v1()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO pg_catalog, pg_temp
AS $function$
BEGIN
  WITH removed AS (
    DELETE FROM public.public_tracking_live_cells
    WHERE (client_id, shipment_id) = (OLD.client_id, OLD.id)
    RETURNING shipment_id, client_id, sampled_at
  )
  INSERT INTO public.public_tracking_live_cell_cooldowns AS cooldown (shipment_id, client_id, sampled_at)
  SELECT removed.shipment_id, removed.client_id, removed.sampled_at
  FROM removed
  ON CONFLICT (shipment_id, client_id) DO UPDATE
  SET sampled_at = greatest(cooldown.sampled_at, EXCLUDED.sampled_at);

  RETURN NULL;
END;
$function$;

REVOKE ALL ON FUNCTION public.remove_ended_public_tracking_live_cell_v1()
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.remove_ended_public_tracking_live_cell_v1() TO postgres, ui_rpc_executor;

CREATE TRIGGER trg_remove_ended_public_tracking_live_cell_v1
AFTER UPDATE ON public.shipments
FOR EACH ROW
WHEN (OLD.status = 'out_for_delivery' AND NEW.status IS DISTINCT FROM OLD.status)
EXECUTE FUNCTION public.remove_ended_public_tracking_live_cell_v1();

CREATE OR REPLACE FUNCTION public.cleanup_expired_public_tracking_live_cells_v1(p_limit integer DEFAULT 1000)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO pg_catalog, pg_temp
AS $function$
DECLARE
  v_now timestamptz := public.workflow_now();
  v_stale_before timestamptz;
  v_refresh_before timestamptz;
  v_deleted integer;
BEGIN
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 1000 THEN
    RAISE EXCEPTION 'Public tracking live cell cleanup batch must be between 1 and 1000';
  END IF;

  SELECT v_now - make_interval(secs => max_age_seconds), v_now - refresh_interval
    INTO STRICT v_stale_before, v_refresh_before
  FROM public.public_tracking_live_cell_limits_v1();

  -- A stale ping can still be inside its most recent publication interval.
  WITH expired AS (
    SELECT client_id, shipment_id
    FROM public.public_tracking_live_cells
    WHERE captured_at < v_stale_before AND sampled_at <= v_refresh_before
    ORDER BY captured_at, client_id, shipment_id
    LIMIT p_limit
    FOR UPDATE SKIP LOCKED
  )
  DELETE FROM public.public_tracking_live_cells cell
  USING expired
  WHERE (cell.client_id, cell.shipment_id) = (expired.client_id, expired.shipment_id);
  GET DIAGNOSTICS v_deleted = ROW_COUNT;

  WITH expired AS (
    SELECT shipment_id, client_id
    FROM public.public_tracking_live_cell_cooldowns
    WHERE sampled_at <= v_refresh_before
    ORDER BY sampled_at, shipment_id, client_id
    LIMIT p_limit
    FOR UPDATE SKIP LOCKED
  )
  DELETE FROM public.public_tracking_live_cell_cooldowns cooldown
  USING expired
  WHERE (cooldown.shipment_id, cooldown.client_id) = (expired.shipment_id, expired.client_id);

  RETURN v_deleted;
END;
$function$;

REVOKE ALL ON FUNCTION public.cleanup_expired_public_tracking_live_cells_v1(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cleanup_expired_public_tracking_live_cells_v1(integer) TO service_role;

DO $migration$
DECLARE
  v_definition text := replace(
    pg_get_functiondef('public.public_tracking_live_payload_v1(uuid,jsonb)'::regprocedure), E'\r\n', E'\n'
  );
  v_change record;
BEGIN
  FOR v_change IN
    SELECT * FROM (VALUES
      ($anchor$  v_stale_before timestamptz := v_now - make_interval(secs =>
    public.public_tracking_int_v1(p_policy, '{live_delivery,stale_after_seconds}', 300, 60, 300)
  );$anchor$,
       $replacement$  v_stale_before timestamptz;
  v_refresh_before timestamptz;$replacement$),
      ($anchor$    AND s.status = 'out_for_delivery';$anchor$,
       $replacement$    AND s.status = 'out_for_delivery'
  -- A status change must wait for this poll so its trigger sees the final cache row.
  FOR SHARE OF s;$replacement$),
      ($anchor$  SELECT p.actor_user_id, p.captured_at,$anchor$,
       $replacement$  SELECT v_now - make_interval(secs =>
           public.public_tracking_int_v1(p_policy, '{live_delivery,stale_after_seconds}', max_age_seconds, 60, max_age_seconds)),
         v_now - refresh_interval
    INTO STRICT v_stale_before, v_refresh_before
  FROM public.public_tracking_live_cell_limits_v1();

  SELECT p.actor_user_id, p.captured_at,$replacement$),
      ($anchor$            AND abs(v_ping.latitude) < 85 THEN$anchor$,
       $replacement$            AND abs(v_ping.latitude) < 85
            AND NOT EXISTS (
              SELECT 1
              FROM public.public_tracking_live_cell_cooldowns cooldown
              WHERE (cooldown.shipment_id, cooldown.client_id) = (v_stop.shipment_id, v_stop.client_id)
                AND cooldown.sampled_at > v_refresh_before
            ) THEN$replacement$),
      ($anchor$        WHERE cell.sampled_at <= v_now - interval '60 seconds';$anchor$,
       $replacement$        WHERE cell.sampled_at <= v_refresh_before;$replacement$)
    ) AS changes(anchor, replacement)
  LOOP
    IF array_length(string_to_array(v_definition, v_change.anchor), 1) <> 2 THEN
      RAISE EXCEPTION 'Public tracking live payload changed at anchor: %', v_change.anchor;
    END IF;
    v_definition := replace(v_definition, v_change.anchor, v_change.replacement);
  END LOOP;
  EXECUTE v_definition;
END;
$migration$;

REVOKE ALL ON FUNCTION public.public_tracking_live_payload_v1(uuid, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.public_tracking_live_payload_v1(uuid, jsonb) TO service_role;

SELECT cron.schedule(
  'public_tracking_live_cells_cleanup',
  '* * * * *',
  'SELECT public.cleanup_expired_public_tracking_live_cells_v1()'
);

-- Extend the sealed executor receipt with the shipment trigger function.
DO $receipt$
DECLARE
  prior_seal text;
  prior_before jsonb;
  prior_after jsonb;
  added jsonb := jsonb_build_array(jsonb_build_object(
    'object_kind', 'function', 'object_id', 'public.remove_ended_public_tracking_live_cell_v1()'::regprocedure::oid,
    'privilege', 'EXECUTE', 'column_name', NULL));
  current_plan jsonb;
  expected_after jsonb;
  digest text;
BEGIN
  LOCK TABLE public.marketplace_review_readback_state_v1 IN EXCLUSIVE MODE;
  IF (SELECT relowner FROM pg_class WHERE oid = 'public.marketplace_review_readback_state_v1'::regclass)
      IS DISTINCT FROM current_user::regrole::oid THEN
    RAISE EXCEPTION 'Tracking cell expiry receipt requires the existing receipt owner' USING ERRCODE = '42501';
  END IF;

  prior_seal := obj_description('public.marketplace_review_readback_state_v1'::regclass, 'pg_class');
  SELECT encode(pg_catalog.sha256(convert_to(jsonb_object_agg(key, value ORDER BY key)::text, 'UTF8')), 'hex')
    INTO digest FROM public.marketplace_review_readback_state_v1;
  IF prior_seal IS DISTINCT FROM 'marketplace_review_readback_state_v1:sha256:' || digest THEN
    RAISE EXCEPTION 'Marketplace predecessor receipt integrity mismatch';
  END IF;

  SELECT value INTO STRICT prior_before FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_before';
  SELECT value INTO STRICT prior_after FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_after';
  SELECT jsonb_agg(to_jsonb(p) ORDER BY object_kind, object_id, privilege, column_name)
    INTO current_plan FROM public.ui_rpc_executor_privilege_plan_v1() AS p;
  SELECT jsonb_agg(entry ORDER BY entry->>'object_kind', (entry->>'object_id')::oid,
    entry->>'privilege', entry->>'column_name') INTO expected_after
  FROM jsonb_array_elements(prior_after || added) AS plan(entry);
  IF current_plan IS DISTINCT FROM expected_after THEN
    RAISE EXCEPTION 'Unexpected executor plan delta for tracking cell expiry';
  END IF;

  INSERT INTO public.marketplace_review_readback_state_v1(key, value) VALUES (
    'public_tracking_live_cell_expiry_extension_v1',
    jsonb_build_object('predecessor_seal', prior_seal, 'plan_before', prior_before, 'plan_after', prior_after, 'added', added)
  );
  -- Update both snapshots to preserve the marketplace-only plan delta.
  UPDATE public.marketplace_review_readback_state_v1 SET value = (
    SELECT jsonb_agg(entry ORDER BY entry->>'object_kind', (entry->>'object_id')::oid,
      entry->>'privilege', entry->>'column_name')
    FROM jsonb_array_elements(value || added) AS plan(entry)
  ) WHERE key IN ('plan_before', 'plan_after');
  SELECT encode(pg_catalog.sha256(convert_to(jsonb_object_agg(key, value ORDER BY key)::text, 'UTF8')), 'hex')
    INTO digest FROM public.marketplace_review_readback_state_v1;
  EXECUTE format('COMMENT ON TABLE public.marketplace_review_readback_state_v1 IS %L',
    'marketplace_review_readback_state_v1:sha256:' || digest);
END;
$receipt$;

COMMIT;
