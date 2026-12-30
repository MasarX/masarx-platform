-- Fail-closed tenant operation guard for Console and FieldOps writes.
-- Billing and recovery tables are deliberately outside the trigger allowlist so
-- a blocked tenant can still restore its subscription.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;

CREATE OR REPLACE FUNCTION public.assert_tenant_entitlement_operation_v1(
  p_organization_id uuid,
  p_operation text DEFAULT 'write'
)
RETURNS void
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_organization_id uuid := coalesce(p_organization_id, public.current_user_org_id());
  v_billing_status text;
  v_summary jsonb;
  v_state text;
BEGIN
  IF lower(coalesce(p_operation, 'write')) IN ('read', 'billing', 'recovery') THEN
    RETURN;
  END IF;

  -- Service jobs and platform support actions are independently authorized and
  -- must continue to settle existing work or repair a tenant.
  IF public.request_role_is_service_v1() OR public.is_platform_user() THEN
    RETURN;
  END IF;
  IF v_organization_id IS NULL THEN
    RAISE EXCEPTION 'tenant_entitlement_unresolved' USING ERRCODE = '42501';
  END IF;

  SELECT o.billing_status INTO v_billing_status
    FROM public.organizations o
   WHERE o.id = v_organization_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'tenant_not_found' USING ERRCODE = 'P0002';
  END IF;

  v_summary := public.saas_organization_plan_summary_v1(v_organization_id);
  v_state := public.ui_entitlement_state_v1(v_summary, v_billing_status);
  IF v_state NOT IN ('healthy', 'soft_limit', 'trial') THEN
    RAISE EXCEPTION 'tenant_entitlement_read_only'
      USING ERRCODE = '42501',
            DETAIL = jsonb_build_object('code', 'tenant_entitlement_read_only', 'state', v_state)::text,
            HINT = 'Open Plan and billing to restore tenant operations.';
  END IF;
END;
$function$;

REVOKE ALL ON FUNCTION public.assert_tenant_entitlement_operation_v1(uuid, text)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.assert_tenant_entitlement_operation_v1(uuid, text)
  TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.enforce_tenant_entitlement_write_v1()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_row jsonb := CASE WHEN TG_OP = 'DELETE' THEN to_jsonb(OLD) ELSE to_jsonb(NEW) END;
  v_organization_id uuid;
BEGIN
  v_organization_id := NULLIF(v_row->>'organization_id', '')::uuid;
  IF v_organization_id IS NOT NULL THEN
    PERFORM public.assert_tenant_entitlement_operation_v1(v_organization_id, 'write');
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END;
$function$;

REVOKE ALL ON FUNCTION public.enforce_tenant_entitlement_write_v1() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.enforce_tenant_entitlement_write_v1() TO authenticated, service_role;

DO $attach$
DECLARE
  v_table text;
BEGIN
  FOR v_table IN
    SELECT c.relname
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public'
       AND c.relkind IN ('r', 'p')
       AND EXISTS (
         SELECT 1 FROM pg_attribute a
          WHERE a.attrelid = c.oid AND a.attname = 'organization_id'
            AND a.attnum > 0 AND NOT a.attisdropped
       )
       AND c.relname NOT IN (
         'organizations', 'saas_subscriptions', 'saas_invoices',
         'saas_invoice_lines', 'saas_payment_methods', 'saas_payments',
         'saas_usage_counters', 'usage_events', 'decision_log',
         'audit_events', 'tenant_support_sessions', 'organization_lifecycle'
       )
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_trigger t
      WHERE t.tgrelid = format('public.%I', v_table)::regclass
        AND t.tgname = 'enforce_tenant_entitlement_write'
        AND NOT t.tgisinternal
    ) THEN
      EXECUTE format(
        'CREATE TRIGGER enforce_tenant_entitlement_write BEFORE INSERT OR UPDATE OR DELETE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.enforce_tenant_entitlement_write_v1()',
        v_table
      );
    END IF;
  END LOOP;
END;
$attach$;

COMMENT ON FUNCTION public.assert_tenant_entitlement_operation_v1(uuid, text)
  IS 'Fail-closed tenant operation guard. Hard-limit, past-due, suspended, and unknown states block writes while billing/recovery remain available.';

COMMIT;
