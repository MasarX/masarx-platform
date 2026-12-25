-- The resource RPC executor runs two helpers of the new template write policies and one of the source directory. Its grants are recorded
-- in a sealed receipt, so record exactly these three additions. No grant, table or data changes here.
BEGIN;
SET LOCAL lock_timeout = '10s';

DO $receipt$
DECLARE
  prior_seal text;
  prior_before jsonb;
  prior_after jsonb;
  plan_delta jsonb;
  digest text;
  expected oid[] := ARRAY[
    'public.get_root_scope_type_key_v1()'::regprocedure::oid,
    'public.workflow_template_write_allowed_v1(text,uuid)'::regprocedure::oid,
    'public.webhook_source_hmac_timestamp_policy_v1(uuid)'::regprocedure::oid
  ];
BEGIN
  LOCK TABLE public.marketplace_review_readback_state_v1 IN EXCLUSIVE MODE;
  IF EXISTS (SELECT 1 FROM public.marketplace_review_readback_state_v1
              WHERE key = 'security_helpers_extension_v1') THEN
    RETURN;
  END IF;
  prior_seal := obj_description('public.marketplace_review_readback_state_v1'::regclass, 'pg_class');
  SELECT encode(pg_catalog.sha256(convert_to(jsonb_object_agg(key, value ORDER BY key)::text, 'UTF8')), 'hex')
    INTO digest FROM public.marketplace_review_readback_state_v1;
  IF prior_seal IS DISTINCT FROM 'marketplace_review_readback_state_v1:sha256:' || digest THEN
    RAISE EXCEPTION 'Executor plan receipt integrity mismatch';
  END IF;
  SELECT value INTO STRICT prior_before FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_before';
  SELECT value INTO STRICT prior_after FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_after';

  SELECT jsonb_agg(entry) INTO plan_delta FROM (
    SELECT to_jsonb(p) AS entry FROM public.ui_rpc_executor_privilege_plan_v1() AS p
    WHERE p.object_kind = 'function' AND p.privilege = 'EXECUTE' AND p.object_id = ANY (expected)
    EXCEPT SELECT jsonb_array_elements(prior_after)
  ) delta;
  IF jsonb_array_length(plan_delta) IS DISTINCT FROM 3 THEN
    RAISE EXCEPTION 'Unexpected executor plan delta for the security helpers';
  END IF;

  INSERT INTO public.marketplace_review_readback_state_v1(key, value) VALUES (
    'security_helpers_extension_v1',
    jsonb_build_object('predecessor_seal', prior_seal, 'plan_before', prior_before, 'plan_after', prior_after,
      'added', plan_delta)
  );
  UPDATE public.marketplace_review_readback_state_v1 SET value = (
    SELECT jsonb_agg(entry ORDER BY entry->>'object_kind', (entry->>'object_id')::oid,
      entry->>'privilege', entry->>'column_name')
    FROM jsonb_array_elements(value || plan_delta) AS plan(entry)
  ) WHERE key IN ('plan_before', 'plan_after');
  SELECT encode(pg_catalog.sha256(convert_to(jsonb_object_agg(key, value ORDER BY key)::text, 'UTF8')), 'hex')
    INTO digest FROM public.marketplace_review_readback_state_v1;
  EXECUTE format('COMMENT ON TABLE public.marketplace_review_readback_state_v1 IS %L',
    'marketplace_review_readback_state_v1:sha256:' || digest);
END;
$receipt$;

COMMIT;
