-- Only operational mutations are gated. Billing, profile changes, payment
-- reports and subscription events keep their existing capability checks.
BEGIN;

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

  SELECT public.ui_entitlement_state_v1(public.saas_organization_plan_summary_v1(o.id), o.billing_status)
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

COMMIT;
