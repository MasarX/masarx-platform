-- Track 5G — tenant-scoped Web RUM p75 rollups for Console, Portal, and Console V2.
-- The source remains ui_event_log. Client reporters persist only metric values and
-- redacted route dimensions, so this projection never needs customer identifiers.
BEGIN;
SELECT pg_advisory_lock(hashtext('20261231165015_v_web_vitals_rollups'));
SET search_path TO public, extensions, pg_temp;

CREATE VIEW public.v_web_vitals_rollups
WITH (security_invoker = true)
AS
SELECT
  md5(format('%s:%s:%s:%s', organization_id, COALESCE(NULLIF(meta->>'surface', ''), app), COALESCE(NULLIF(meta->>'route', ''), '/'), COALESCE(NULLIF(meta->>'release', ''), 'unknown'))) AS id,
  organization_id,
  COALESCE(NULLIF(meta->>'surface', ''), app) AS surface,
  COALESCE(NULLIF(meta->>'route', ''), '/') AS route,
  COALESCE(NULLIF(meta->>'release', ''), 'unknown') AS release,
  percentile_cont(0.75) WITHIN GROUP (ORDER BY CASE WHEN meta->>'value' ~ '^[0-9]+(\.[0-9]+)?$' THEN (meta->>'value')::double precision END)
    FILTER (WHERE event_type = 'web_vital.lcp') AS lcp_p75_ms,
  percentile_cont(0.75) WITHIN GROUP (ORDER BY CASE WHEN meta->>'value' ~ '^[0-9]+(\.[0-9]+)?$' THEN (meta->>'value')::double precision END)
    FILTER (WHERE event_type = 'web_vital.inp') AS inp_p75_ms,
  percentile_cont(0.75) WITHIN GROUP (ORDER BY CASE WHEN meta->>'value' ~ '^[0-9]+(\.[0-9]+)?$' THEN (meta->>'value')::double precision END)
    FILTER (WHERE event_type = 'web_vital.cls') AS cls_p75,
  count(*) FILTER (WHERE event_type = 'web_vital.lcp' AND meta->>'value' ~ '^[0-9]+(\.[0-9]+)?$')::integer AS lcp_samples,
  count(*) FILTER (WHERE event_type = 'web_vital.inp' AND meta->>'value' ~ '^[0-9]+(\.[0-9]+)?$')::integer AS inp_samples,
  count(*) FILTER (WHERE event_type = 'web_vital.cls' AND meta->>'value' ~ '^[0-9]+(\.[0-9]+)?$')::integer AS cls_samples,
  max(created_at) AS last_seen_at
FROM public.ui_event_log
WHERE event_type IN ('web_vital.lcp', 'web_vital.inp', 'web_vital.cls')
GROUP BY organization_id, surface, route, release;

COMMENT ON VIEW public.v_web_vitals_rollups IS
  'Track 5G Web RUM p75 rollups grouped by tenant, surface, redacted route, and release.';

-- Route reads through the registry so audit_log.read alone cannot bypass observability.read.
REVOKE ALL ON public.v_web_vitals_rollups FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.v_web_vitals_rollups TO ui_rpc_executor;

DO $read_registry$
DECLARE
  v_scope RECORD;
  v_current JSONB;
  v_resources JSONB;
  v_resource CONSTANT JSONB := jsonb_build_object(
    'key', 'web_vitals_rollups',
    'label', 'Web Vitals rollups',
    'relation', 'public.v_web_vitals_rollups',
    'id_column', 'id',
    'read_scope_types', jsonb_build_array('tenant', 'platform', 'global'),
    'scope_columns', jsonb_build_object('tenant', 'organization_id'),
    'capability_read', 'observability.read',
    'default_sort', jsonb_build_object('column', 'last_seen_at', 'direction', 'desc'),
    'select', jsonb_build_array(
      'id', 'organization_id', 'surface', 'route', 'release',
      'lcp_p75_ms', 'inp_p75_ms', 'cls_p75',
      'lcp_samples', 'inp_samples', 'cls_samples', 'last_seen_at'
    )
  );
BEGIN
  FOR v_scope IN
    SELECT s.id AS settings_id,
           s.scope_type, s.scope_id, sv.schema_version,
           COALESCE(sv.value, s.cached_value, '{"resources":[]}'::jsonb) AS value
      FROM public.settings s
      JOIN public.settings_versions sv ON sv.id = s.settings_version_id AND sv.scope_hash = s.scope_hash
     WHERE s.category = 'ui_read_registry'
     ORDER BY s.scope_type, s.scope_id
     FOR UPDATE OF s
  LOOP
    v_current := v_scope.value;
    v_resources := COALESCE(v_current->'resources', '[]'::jsonb);
    IF jsonb_typeof(v_resources) IS DISTINCT FROM 'array' THEN
      RAISE EXCEPTION 'ui_read_registry resources must be an array for settings %', v_scope.settings_id;
    END IF;
    IF EXISTS (
      SELECT 1 FROM jsonb_array_elements(v_resources) AS resource
      WHERE resource->>'key' = 'web_vitals_rollups'
    ) THEN
      CONTINUE;
    END IF;

    v_current := jsonb_set(v_current, '{resources}', v_resources || jsonb_build_array(v_resource), TRUE);
    PERFORM public.upsert_settings_value_v1(
      'ui_read_registry', v_scope.scope_type, v_scope.scope_id, v_current,
      'migration:20261231165015_v_web_vitals_rollups.sql', v_scope.schema_version,
      'Add tenant-scoped Web RUM rollups to ui_read_registry'
    );
  END LOOP;
  DELETE FROM public.settings_cache WHERE cache_key LIKE 'ui_read_registry:%';
END;
$read_registry$;

-- Extend the sealed executor plan by exactly the new view SELECT. Preserve the previous snapshots.
DO $receipt$
DECLARE
  v_seal text;
  v_digest text;
  v_before jsonb;
  v_after jsonb;
  v_added jsonb;
BEGIN
  LOCK TABLE public.marketplace_review_readback_state_v1 IN EXCLUSIVE MODE;
  v_seal := obj_description('public.marketplace_review_readback_state_v1'::regclass, 'pg_class');
  SELECT encode(sha256(convert_to(jsonb_object_agg(key, value ORDER BY key)::text, 'UTF8')), 'hex')
    INTO v_digest FROM public.marketplace_review_readback_state_v1;
  IF v_digest IS NULL OR v_seal IS DISTINCT FROM 'marketplace_review_readback_state_v1:sha256:' || v_digest THEN
    RAISE EXCEPTION 'Privilege receipt integrity mismatch';
  END IF;
  SELECT value INTO STRICT v_before FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_before';
  SELECT value INTO STRICT v_after FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_after';

  v_added := jsonb_build_array(jsonb_build_object('object_kind', 'relation',
    'object_id', 'public.v_web_vitals_rollups'::regclass::oid, 'privilege', 'SELECT', 'column_name', NULL));

  INSERT INTO public.marketplace_review_readback_state_v1(key, value)
  VALUES ('v_web_vitals_rollups', jsonb_build_object('predecessor_seal', v_seal,
    'plan_before', v_before, 'plan_after', v_after, 'added', v_added));
  UPDATE public.marketplace_review_readback_state_v1 SET value = (
    SELECT jsonb_agg(entry ORDER BY entry->>'object_kind', (entry->>'object_id')::oid,
      entry->>'privilege', entry->>'column_name')
    FROM jsonb_array_elements(value || v_added) entry
  ) WHERE key IN ('plan_before', 'plan_after');

  IF (SELECT jsonb_agg(to_jsonb(p) ORDER BY object_kind, object_id, privilege, column_name)
        FROM public.ui_rpc_executor_privilege_plan_v1() p)
     IS DISTINCT FROM (SELECT value FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_after') THEN
    RAISE EXCEPTION 'Unexpected privilege change for Web Vitals reads';
  END IF;

  SELECT encode(sha256(convert_to(jsonb_object_agg(key, value ORDER BY key)::text, 'UTF8')), 'hex')
    INTO v_digest FROM public.marketplace_review_readback_state_v1;
  EXECUTE format('COMMENT ON TABLE public.marketplace_review_readback_state_v1 IS %L',
    'marketplace_review_readback_state_v1:sha256:' || v_digest);
END;
$receipt$;

SELECT pg_advisory_unlock(hashtext('20261231165015_v_web_vitals_rollups'));
COMMIT;
