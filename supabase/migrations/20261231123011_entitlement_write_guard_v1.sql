-- Only operational mutations are gated. Billing, profile changes, payment
-- reports and subscription events keep their existing capability checks.
BEGIN;
SET LOCAL lock_timeout = '10s';
SET LOCAL search_path TO public, pg_temp;

CREATE FUNCTION public.assert_tenant_entitlement_operation_v1(p_organization_id uuid)
RETURNS void LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path TO public, pg_temp AS $function$
DECLARE
  v_state text;
BEGIN
  -- Manual task creation temporarily changes JWT claims to service_role.
  -- An authenticated request keeps its original database role across that call.
  IF (current_setting('role') IN ('none', 'service_role') AND public.request_role_is_service_v1())
     OR public.is_platform_user() THEN
    RETURN;
  END IF;
  IF p_organization_id IS NULL THEN
    RAISE EXCEPTION 'tenant_entitlement_unresolved' USING ERRCODE = '42501';
  END IF;

  SELECT public.resolve_tenant_entitlement_state_v1(o.id, public.saas_organization_plan_summary_v1(o.id), o.billing_status)
    INTO v_state FROM public.organizations o WHERE o.id = p_organization_id;
  IF v_state IS NULL OR v_state NOT IN ('healthy', 'soft_limit', 'trial') THEN
    RAISE EXCEPTION 'tenant_entitlement_read_only'
      USING ERRCODE = '42501',
            DETAIL = jsonb_build_object('code', 'tenant_entitlement_read_only', 'state', v_state)::text,
            HINT = 'Open Plan and billing to restore tenant operations.';
  END IF;
END;
$function$;
REVOKE ALL ON FUNCTION public.assert_tenant_entitlement_operation_v1(uuid)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.enforce_tenant_entitlement_write_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO public, pg_temp AS $function$
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM public.assert_tenant_entitlement_operation_v1(OLD.organization_id);
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.organization_id IS DISTINCT FROM NEW.organization_id THEN
    PERFORM public.assert_tenant_entitlement_operation_v1(OLD.organization_id);
  END IF;
  PERFORM public.assert_tenant_entitlement_operation_v1(NEW.organization_id);
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public.enforce_tenant_entitlement_write_v1()
  FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER enforce_tenant_entitlement_write BEFORE INSERT OR UPDATE OR DELETE ON public.shipments
  FOR EACH ROW EXECUTE FUNCTION public.enforce_tenant_entitlement_write_v1();
CREATE TRIGGER enforce_tenant_entitlement_write BEFORE INSERT OR UPDATE OR DELETE ON public.tasks
  FOR EACH ROW EXECUTE FUNCTION public.enforce_tenant_entitlement_write_v1();
CREATE TRIGGER enforce_tenant_entitlement_write BEFORE INSERT OR UPDATE OR DELETE ON public.route_runs
  FOR EACH ROW EXECUTE FUNCTION public.enforce_tenant_entitlement_write_v1();
CREATE TRIGGER enforce_tenant_entitlement_write BEFORE INSERT OR UPDATE OR DELETE ON public.route_stops
  FOR EACH ROW EXECUTE FUNCTION public.enforce_tenant_entitlement_write_v1();

-- Registry-backed edits can introduce one EXECUTE dependency. Extend the
-- sealed plan only if the executor actually reaches this trigger.
DO $receipt$
DECLARE
  prior_seal text;
  prior_before jsonb;
  prior_after jsonb;
  allowed_dependency jsonb := jsonb_build_array(jsonb_build_object(
    'object_kind', 'function', 'object_id', 'public.enforce_tenant_entitlement_write_v1()'::regprocedure::oid,
    'privilege', 'EXECUTE', 'column_name', NULL));
  current_plan jsonb;
  expected_after jsonb;
  digest text;
BEGIN
  LOCK TABLE public.marketplace_review_readback_state_v1 IN EXCLUSIVE MODE;
  IF (SELECT relowner FROM pg_class WHERE oid = 'public.marketplace_review_readback_state_v1'::regclass)
      IS DISTINCT FROM current_user::regrole::oid THEN
    RAISE EXCEPTION 'Entitlement guard receipt extension requires the existing receipt owner' USING ERRCODE = '42501';
  END IF;
  prior_seal := obj_description('public.marketplace_review_readback_state_v1'::regclass, 'pg_class');
  SELECT encode(sha256(convert_to(jsonb_object_agg(key, value ORDER BY key)::text, 'UTF8')), 'hex')
    INTO digest FROM public.marketplace_review_readback_state_v1;
  IF prior_seal IS DISTINCT FROM 'marketplace_review_readback_state_v1:sha256:' || digest THEN
    RAISE EXCEPTION 'Marketplace predecessor receipt integrity mismatch';
  END IF;
  SELECT value INTO STRICT prior_before FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_before';
  SELECT value INTO STRICT prior_after FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_after';
  SELECT jsonb_agg(to_jsonb(p) ORDER BY object_kind, object_id, privilege, column_name)
    INTO current_plan FROM public.ui_rpc_executor_privilege_plan_v1() AS p;
  IF current_plan = prior_after THEN RETURN; END IF;
  SELECT jsonb_agg(entry ORDER BY entry->>'object_kind', (entry->>'object_id')::oid,
    entry->>'privilege', entry->>'column_name') INTO expected_after
  FROM jsonb_array_elements(prior_after || allowed_dependency) AS plan(entry);
  IF current_plan IS DISTINCT FROM expected_after THEN
    RAISE EXCEPTION 'Unexpected executor plan after adding the entitlement guard';
  END IF;

  GRANT EXECUTE ON FUNCTION public.enforce_tenant_entitlement_write_v1() TO ui_rpc_executor;
  INSERT INTO public.marketplace_review_readback_state_v1(key, value) VALUES (
    'tenant_entitlement_guard_extension_v1',
    jsonb_build_object('predecessor_seal', prior_seal, 'plan_before', prior_before,
      'plan_after', prior_after, 'added', allowed_dependency)
  );
  UPDATE public.marketplace_review_readback_state_v1 SET value = (
    SELECT jsonb_agg(entry ORDER BY entry->>'object_kind', (entry->>'object_id')::oid,
      entry->>'privilege', entry->>'column_name')
    FROM jsonb_array_elements(value || allowed_dependency) AS plan(entry)
  ) WHERE key IN ('plan_before', 'plan_after');
  SELECT encode(sha256(convert_to(jsonb_object_agg(key, value ORDER BY key)::text, 'UTF8')), 'hex')
    INTO digest FROM public.marketplace_review_readback_state_v1;
  EXECUTE format('COMMENT ON TABLE public.marketplace_review_readback_state_v1 IS %L',
    'marketplace_review_readback_state_v1:sha256:' || digest);
END;
$receipt$;

COMMIT;
