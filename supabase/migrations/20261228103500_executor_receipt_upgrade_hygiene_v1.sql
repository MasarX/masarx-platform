-- Reconcile executor ACLs and the sealed privilege receipt after the upgrade
-- hygiene trigger functions became dependencies of the UI RPC read plan.
BEGIN;
SET LOCAL lock_timeout = '10s';
SET search_path TO public, extensions, pg_temp;

GRANT EXECUTE ON FUNCTION public.guard_workflow_run_step_freshness_v1() TO ui_rpc_executor;
GRANT EXECUTE ON FUNCTION public.invalidate_label_template_validation_v1() TO ui_rpc_executor;

-- Delegate freshness decisions to the shared stale-run helper so terminal-run
-- exemptions remain a single source of truth.
CREATE OR REPLACE FUNCTION public.guard_workflow_run_step_freshness_v1()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, pg_temp
AS $$
DECLARE
  v_run public.workflow_runs%ROWTYPE;
  v_new_status TEXT := lower(COALESCE(NEW.step_status, ''));
BEGIN
  IF v_new_status IN ('pending', 'failed', 'cancelled', 'canceled', 'skipped') THEN
    RETURN NEW;
  END IF;

  SELECT * INTO v_run
    FROM public.workflow_runs
   WHERE id = NEW.workflow_run_id
   FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'workflow_run_stale: workflow run % not found', NEW.workflow_run_id
      USING ERRCODE = '40001';
  END IF;

  IF public.workflow_run_template_is_stale_v1(v_run) THEN
    RAISE EXCEPTION 'workflow_run_stale: template changed after run % was created', NEW.workflow_run_id
      USING ERRCODE = '40001';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.guard_workflow_run_step_freshness_v1() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.guard_workflow_run_step_freshness_v1() TO service_role, ui_rpc_executor;

-- Keep the publish exception in lockstep with validate_label_renderer_config.
CREATE OR REPLACE FUNCTION public.assert_label_template_published(
  p_template_id UUID,
  p_organization_id UUID
) RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, pg_temp
AS $$
DECLARE
  v_status TEXT;
  v_errors JSONB;
  v_rule_version TEXT;
  v_all_errors_allowed BOOLEAN := FALSE;
BEGIN
  SELECT validation_status, validation_errors, validation_rule_version
    INTO v_status, v_errors, v_rule_version
    FROM public.label_template_validation
   WHERE template_id = p_template_id
     AND organization_id = p_organization_id;

  IF NOT FOUND
     OR v_status = 'pending'
     OR v_rule_version IS DISTINCT FROM '20261228101000-v1' THEN
    PERFORM public.validate_label_template(p_template_id, p_organization_id, NULL);
    SELECT validation_status, validation_errors, validation_rule_version
      INTO v_status, v_errors, v_rule_version
      FROM public.label_template_validation
     WHERE template_id = p_template_id
       AND organization_id = p_organization_id;
  END IF;

  IF v_rule_version IS DISTINCT FROM '20261228101000-v1' OR v_status IS DISTINCT FROM 'passed' THEN
    IF v_rule_version = '20261228101000-v1'
       AND v_status = 'failed'
       AND v_errors IS NOT NULL
       AND jsonb_typeof(v_errors) = 'array'
       AND jsonb_array_length(v_errors) > 0 THEN
      SELECT NOT EXISTS (
        SELECT 1
          FROM jsonb_array_elements(v_errors) AS e
         WHERE (
           COALESCE(jsonb_typeof(e), '') = 'object'
           AND COALESCE(e->>'code', '') = 'block_dim_invalid'
           AND COALESCE(jsonb_typeof(e->'block'), '') = 'object'
           AND lower(COALESCE(e->'block'->>'type', '')) = 'text'
           AND (
             NOT (e->'block' ? 'width')
             OR jsonb_typeof(e->'block'->'width') = 'null'
             OR (
               jsonb_typeof(e->'block'->'width') IN ('number', 'string')
               AND public.__label_try_numeric(e->'block'->>'width') > 0
               AND public.__label_try_numeric(e->'block'->>'width') < 'Infinity'::numeric
             )
           )
           AND (
             NOT (e->'block' ? 'max_width')
             OR jsonb_typeof(e->'block'->'max_width') = 'null'
             OR (
               jsonb_typeof(e->'block'->'max_width') IN ('number', 'string')
               AND public.__label_try_numeric(e->'block'->>'max_width') > 0
               AND public.__label_try_numeric(e->'block'->>'max_width') < 'Infinity'::numeric
             )
           )
           AND (
             NOT (e->'block' ? 'height')
             OR jsonb_typeof(e->'block'->'height') = 'null'
             OR (
               jsonb_typeof(e->'block'->'height') IN ('number', 'string')
               AND public.__label_try_numeric(e->'block'->>'height') > 0
               AND public.__label_try_numeric(e->'block'->>'height') < 'Infinity'::numeric
             )
           )
           AND (
             NOT (e->'block' ? 'max_height')
             OR jsonb_typeof(e->'block'->'max_height') = 'null'
             OR (
               jsonb_typeof(e->'block'->'max_height') IN ('number', 'string')
               AND public.__label_try_numeric(e->'block'->>'max_height') > 0
               AND public.__label_try_numeric(e->'block'->>'max_height') < 'Infinity'::numeric
             )
           )
           AND (
             NOT (e->'block' ? 'width')
             OR jsonb_typeof(e->'block'->'width') = 'null'
             OR NOT (e->'block' ? 'height')
             OR jsonb_typeof(e->'block'->'height') = 'null'
           )
         ) IS NOT TRUE
      ) INTO v_all_errors_allowed;
    END IF;
    IF NOT v_all_errors_allowed THEN
      RAISE EXCEPTION 'Template % (org %) is not publishable: status=% errors=%',
        p_template_id, p_organization_id, COALESCE(v_status, '(missing)'), COALESCE(v_errors, '[]'::jsonb)
        USING ERRCODE = 'P0001';
    END IF;
  END IF;
END;
$$;

COMMENT ON FUNCTION public.assert_label_template_published(UUID, UUID)
  IS 'Publish gate requiring the active validation rule version and allowing only text block dimension omissions with positive finite supplied dimensions.';
REVOKE ALL ON FUNCTION public.assert_label_template_published(UUID, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.assert_label_template_published(UUID, UUID) TO service_role;

DO $receipt$
DECLARE
  v_seal TEXT;
  v_digest TEXT;
  v_before JSONB;
  v_after JSONB;
  v_current JSONB;
  v_added JSONB;
  v_removed JSONB;
  v_expected_added JSONB;
  v_expected_after JSONB;
BEGIN
  LOCK TABLE public.marketplace_review_readback_state_v1 IN EXCLUSIVE MODE;
  IF (SELECT relowner FROM pg_class WHERE oid = 'public.marketplace_review_readback_state_v1'::regclass)
       IS DISTINCT FROM current_user::regrole::oid THEN
    RAISE EXCEPTION 'Upgrade hygiene executor receipt requires the existing receipt owner';
  END IF;

  v_seal := obj_description('public.marketplace_review_readback_state_v1'::regclass, 'pg_class');
  SELECT encode(pg_catalog.sha256(convert_to(jsonb_object_agg(key, value ORDER BY key)::text, 'UTF8')), 'hex')
    INTO v_digest
    FROM public.marketplace_review_readback_state_v1;
  IF v_seal IS DISTINCT FROM 'marketplace_review_readback_state_v1:sha256:' || v_digest THEN
    RAISE EXCEPTION 'Marketplace predecessor receipt integrity mismatch';
  END IF;

  SELECT value INTO STRICT v_before
    FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_before';
  SELECT value INTO STRICT v_after
    FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_after';
  SELECT COALESCE(jsonb_agg(to_jsonb(p) ORDER BY p.object_kind, p.object_id, p.privilege, p.column_name), '[]'::jsonb)
    INTO v_current
    FROM public.ui_rpc_executor_privilege_plan_v1() AS p;

  SELECT COALESCE(jsonb_agg(entry ORDER BY entry->>'object_kind', (entry->>'object_id')::oid,
      entry->>'privilege', entry->>'column_name'), '[]'::jsonb)
    INTO v_added
    FROM jsonb_array_elements(v_current) AS current_plan(entry)
   WHERE NOT v_after @> jsonb_build_array(entry);
  SELECT COALESCE(jsonb_agg(entry ORDER BY entry->>'object_kind', (entry->>'object_id')::oid,
      entry->>'privilege', entry->>'column_name'), '[]'::jsonb)
    INTO v_removed
    FROM jsonb_array_elements(v_after) AS prior_plan(entry)
   WHERE NOT v_current @> jsonb_build_array(entry);

  SELECT jsonb_agg(jsonb_build_object(
      'object_kind', 'function',
      'object_id', signature::regprocedure::oid,
      'privilege', 'EXECUTE',
      'column_name', NULL)
    ORDER BY signature::regprocedure::oid)
    INTO v_expected_added
    FROM unnest(ARRAY[
      'public.guard_workflow_run_step_freshness_v1()',
      'public.invalidate_label_template_validation_v1()'
    ]) AS signatures(signature);
  IF v_added IS DISTINCT FROM v_expected_added OR v_removed <> '[]'::jsonb THEN
    RAISE EXCEPTION 'Unexpected executor privilege plan delta for upgrade hygiene triggers: added=% removed=%',
      v_added, v_removed;
  END IF;

  SELECT jsonb_agg(entry ORDER BY entry->>'object_kind', (entry->>'object_id')::oid,
      entry->>'privilege', entry->>'column_name')
    INTO v_expected_after
    FROM jsonb_array_elements(v_after || v_expected_added) AS sealed(entry);
  IF v_current IS DISTINCT FROM v_expected_after THEN
    RAISE EXCEPTION 'Upgrade hygiene executor receipt does not match the expected sealed plan';
  END IF;

  INSERT INTO public.marketplace_review_readback_state_v1(key, value)
  VALUES ('upgrade_hygiene_executor_receipt_v1', jsonb_build_object(
    'predecessor_seal', v_seal,
    'plan_before', v_before,
    'plan_after', v_after,
    'added', v_expected_added,
    'removed', v_removed
  ));

  UPDATE public.marketplace_review_readback_state_v1
     SET value = (
       SELECT jsonb_agg(entry ORDER BY entry->>'object_kind', (entry->>'object_id')::oid,
         entry->>'privilege', entry->>'column_name')
         FROM jsonb_array_elements(value || v_expected_added) AS sealed(entry)
     )
   WHERE key IN ('plan_before', 'plan_after');

  IF (SELECT value FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_after')
       IS DISTINCT FROM v_current THEN
    RAISE EXCEPTION 'Upgrade hygiene executor receipt does not match the live privilege plan';
  END IF;

  SELECT encode(pg_catalog.sha256(convert_to(jsonb_object_agg(key, value ORDER BY key)::text, 'UTF8')), 'hex')
    INTO v_digest
    FROM public.marketplace_review_readback_state_v1;
  EXECUTE format('COMMENT ON TABLE public.marketplace_review_readback_state_v1 IS %L',
    'marketplace_review_readback_state_v1:sha256:' || v_digest);
END;
$receipt$;

COMMIT;
