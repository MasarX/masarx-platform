-- AUD-03: structured, redacted audit contracts for billing, developer keys and integrations.
-- Raw row snapshots are disabled for these records. The trigger below emits only the
-- allowlisted lifecycle fields into audit_events, so credentials, contact data and
-- payment references never enter the readable trail.
BEGIN;
SET LOCAL lock_timeout = '30s';
SET LOCAL search_path TO public, extensions, pg_temp;
SELECT pg_advisory_xact_lock(hashtext('20261230102004_aud03_structured_billing_api_oauth_audit_v1'));

CREATE OR REPLACE FUNCTION public.audit_aud03_change_v1(p_old JSONB, p_new JSONB, p_field TEXT, p_hidden BOOLEAN DEFAULT FALSE)
RETURNS JSONB LANGUAGE sql IMMUTABLE SECURITY INVOKER SET search_path TO public, pg_temp AS $function$
  SELECT CASE WHEN COALESCE(p_old->p_field, 'null'::jsonb) IS NOT DISTINCT FROM COALESCE(p_new->p_field, 'null'::jsonb) THEN '{}'::jsonb
    ELSE jsonb_build_object(p_field, CASE WHEN p_hidden THEN jsonb_build_object('hidden', TRUE)
      ELSE jsonb_build_object('from', p_old->p_field, 'to', p_new->p_field) END) END;
$function$;
REVOKE ALL ON FUNCTION public.audit_aud03_change_v1(JSONB, JSONB, TEXT, BOOLEAN) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.audit_aud03_action_v1(p_table TEXT, p_op TEXT, p_old JSONB, p_new JSONB)
RETURNS TEXT LANGUAGE sql IMMUTABLE SECURITY INVOKER SET search_path TO public, pg_temp AS $function$
  SELECT CASE p_table
    WHEN 'saas_entitlements' THEN 'billing.entitlement_changed'
    WHEN 'saas_plans' THEN 'billing.plan_changed'
    WHEN 'saas_plan_versions' THEN CASE WHEN p_op = 'UPDATE' AND COALESCE(p_old->'published_at', 'null'::jsonb) IS NOT DISTINCT FROM 'null'::jsonb
        AND COALESCE(p_new->'published_at', 'null'::jsonb) IS DISTINCT FROM 'null'::jsonb THEN 'billing.plan_published' ELSE 'billing.plan_version_changed' END
    WHEN 'saas_subscriptions' THEN 'billing.subscription_changed'
    WHEN 'saas_usage_counters' THEN 'billing.credit_changed'
    WHEN 'saas_billing_profiles' THEN 'billing.profile_changed'
    WHEN 'saas_payment_methods' THEN 'billing.payment_method_changed'
    WHEN 'saas_invoices' THEN 'billing.payment_changed'
    WHEN 'saas_payments' THEN 'billing.payment_changed'
    WHEN 'client_api_keys' THEN CASE WHEN p_op = 'INSERT' THEN 'developer.api_key_created'
      WHEN COALESCE(p_old->'stopped_at', 'null'::jsonb) IS NOT DISTINCT FROM 'null'::jsonb
        AND COALESCE(p_new->'stopped_at', 'null'::jsonb) IS DISTINCT FROM 'null'::jsonb THEN 'developer.api_key_revoked'
      WHEN COALESCE(p_old->'replaced_by', 'null'::jsonb) IS DISTINCT FROM COALESCE(p_new->'replaced_by', 'null'::jsonb) THEN 'developer.api_key_rotated'
      ELSE 'developer.api_key_changed' END
    WHEN 'integration_connections' THEN CASE
      WHEN p_new->>'auth_type' ~* '^oauth' AND (p_op = 'INSERT' OR (p_old->>'status' IS DISTINCT FROM 'ready' AND p_new->>'status' = 'ready'))
        THEN 'integrations.oauth_connection_activated'
      WHEN p_new->>'auth_type' ~* '^oauth'
        AND COALESCE(p_old->'revoked_at', 'null'::jsonb) IS NOT DISTINCT FROM 'null'::jsonb
        AND COALESCE(p_new->'revoked_at', 'null'::jsonb) IS DISTINCT FROM 'null'::jsonb
        THEN 'integrations.oauth_connection_revoked'
      WHEN p_new->>'auth_type' ~* '^oauth'
        AND COALESCE(p_old->'last_rotated_at', 'null'::jsonb) IS DISTINCT FROM COALESCE(p_new->'last_rotated_at', 'null'::jsonb)
        THEN 'integrations.oauth_connection_rotated'
      WHEN p_op = 'INSERT' OR (p_old->>'status' IS DISTINCT FROM 'ready' AND p_new->>'status' = 'ready')
        THEN 'integrations.connection_activated'
      ELSE 'integrations.connection_changed' END
    WHEN 'integration_plugins' THEN CASE
      WHEN (p_new->>'status' = 'active' AND (p_op = 'INSERT' OR p_old->>'status' IS DISTINCT FROM 'active'))
        OR (COALESCE(p_new->'active_version_id', 'null'::jsonb) IS DISTINCT FROM 'null'::jsonb
        AND COALESCE(p_old->'active_version_id', 'null'::jsonb) IS DISTINCT FROM COALESCE(p_new->'active_version_id', 'null'::jsonb))
        THEN 'integrations.plugin_activated' ELSE 'integrations.plugin_changed' END
    WHEN 'integration_plugin_versions' THEN CASE
      WHEN (COALESCE(p_old->'activated_at', 'null'::jsonb) IS NOT DISTINCT FROM 'null'::jsonb
          AND COALESCE(p_new->'activated_at', 'null'::jsonb) IS DISTINCT FROM 'null'::jsonb)
        OR (p_old->>'status' IS DISTINCT FROM 'active' AND p_new->>'status' = 'active')
        THEN 'integrations.plugin_version_activated' ELSE 'integrations.plugin_version_changed' END
    WHEN 'integration_plugin_bindings' THEN CASE
      WHEN COALESCE(p_old->'enabled', 'null'::jsonb) IS DISTINCT FROM COALESCE(p_new->'enabled', 'null'::jsonb)
        AND p_new->>'enabled' = 'true'
        THEN 'integrations.plugin_activated'
      WHEN COALESCE(p_old->'enabled', 'null'::jsonb) IS DISTINCT FROM COALESCE(p_new->'enabled', 'null'::jsonb) THEN 'integrations.plugin_deactivated'
      ELSE 'integrations.plugin_binding_changed' END
  END;
$function$;
REVOKE ALL ON FUNCTION public.audit_aud03_action_v1(TEXT, TEXT, JSONB, JSONB) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.audit_capture_aud03_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE
  v_old JSONB := CASE WHEN TG_OP <> 'INSERT' THEN to_jsonb(OLD) END;
  v_new JSONB := CASE WHEN TG_OP <> 'DELETE' THEN to_jsonb(NEW) END;
  v_row JSONB := COALESCE(v_new, v_old);
  v_org UUID := NULLIF(v_row->>'organization_id', '')::UUID;
  v_action TEXT;
  v_resource TEXT;
  v_id TEXT;
  v_label TEXT;
  v_changes JSONB := '{}'::JSONB;
  v_metadata JSONB := '{}'::JSONB;
BEGIN
  v_id := COALESCE(v_row->>'id', v_row->>'source_id', v_row->>'organization_id', v_row->>'key');
  CASE TG_TABLE_NAME
    WHEN 'saas_entitlements' THEN
      v_action := 'billing.entitlement_changed'; v_resource := 'saas_entitlement'; v_id := v_row->>'key';
      v_label := v_row->>'name_en';
      v_changes := v_changes || public.audit_aud03_change_v1(v_old, v_new, 'kind');
      v_changes := v_changes || public.audit_aud03_change_v1(v_old, v_new, 'is_active');
      v_changes := v_changes || public.audit_aud03_change_v1(v_old, v_new, 'name_en');
      v_changes := v_changes || public.audit_aud03_change_v1(v_old, v_new, 'name_ar');
    WHEN 'saas_plans' THEN
      v_action := 'billing.plan_changed'; v_resource := 'saas_plan'; v_id := v_row->>'id'; v_label := v_row->>'name_en';
      v_changes := v_changes || public.audit_aud03_change_v1(v_old, v_new, 'status');
      v_changes := v_changes || public.audit_aud03_change_v1(v_old, v_new, 'is_public');
      v_changes := v_changes || public.audit_aud03_change_v1(v_old, v_new, 'is_default');
    WHEN 'saas_plan_versions' THEN
      v_action := CASE WHEN TG_OP = 'UPDATE'
          AND COALESCE(v_old->'published_at', 'null'::jsonb) IS NOT DISTINCT FROM 'null'::jsonb
          AND COALESCE(v_new->'published_at', 'null'::jsonb) IS DISTINCT FROM 'null'::jsonb
        THEN 'billing.plan_published' ELSE 'billing.plan_version_changed' END;
      v_resource := 'saas_plan_version'; v_id := v_row->>'id'; v_metadata := jsonb_build_object('plan_id', v_row->'plan_id');
      v_changes := v_changes || public.audit_aud03_change_v1(v_old, v_new, 'version');
      v_changes := v_changes || public.audit_aud03_change_v1(v_old, v_new, 'currency');
      v_changes := v_changes || public.audit_aud03_change_v1(v_old, v_new, 'price_month');
      v_changes := v_changes || public.audit_aud03_change_v1(v_old, v_new, 'price_year');
      v_changes := v_changes || public.audit_aud03_change_v1(v_old, v_new, 'trial_days');
      v_changes := v_changes || public.audit_aud03_change_v1(v_old, v_new, 'published_at');
    WHEN 'saas_subscriptions' THEN
      v_action := 'billing.subscription_changed'; v_resource := 'saas_subscription'; v_id := v_row->>'organization_id';
      v_changes := v_changes || public.audit_aud03_change_v1(v_old, v_new, 'plan_version_id');
      v_changes := v_changes || public.audit_aud03_change_v1(v_old, v_new, 'status');
      v_changes := v_changes || public.audit_aud03_change_v1(v_old, v_new, 'billing_interval');
      v_changes := v_changes || public.audit_aud03_change_v1(v_old, v_new, 'cancel_at_period_end');
      v_changes := v_changes || public.audit_aud03_change_v1(v_old, v_new, 'canceled_at');
    WHEN 'saas_usage_counters' THEN
      v_action := 'billing.credit_changed'; v_resource := 'saas_credit'; v_id := v_row->>'id';
      v_changes := v_changes || public.audit_aud03_change_v1(v_old, v_new, 'metric_key');
      v_changes := v_changes || public.audit_aud03_change_v1(v_old, v_new, 'period_start');
      v_changes := v_changes || public.audit_aud03_change_v1(v_old, v_new, 'quantity');
    WHEN 'saas_billing_profiles' THEN
      v_action := 'billing.profile_changed'; v_resource := 'saas_billing_profile'; v_id := v_row->>'organization_id';
      FOREACH v_label IN ARRAY ARRAY['legal_name','vat_number','billing_email','address','purchase_reference'] LOOP
        v_changes := v_changes || public.audit_aud03_change_v1(v_old, v_new, v_label, TRUE);
      END LOOP;
    WHEN 'saas_payment_methods' THEN
      v_action := 'billing.payment_method_changed'; v_resource := 'saas_payment_method'; v_id := v_row->>'id';
      v_changes := v_changes || public.audit_aud03_change_v1(v_old, v_new, 'kind');
      v_changes := v_changes || public.audit_aud03_change_v1(v_old, v_new, 'is_default');
      FOREACH v_label IN ARRAY ARRAY['label','provider','provider_reference','card_last4','card_expires_on'] LOOP
        v_changes := v_changes || public.audit_aud03_change_v1(v_old, v_new, v_label, TRUE);
      END LOOP;
    WHEN 'saas_invoices' THEN
      v_action := 'billing.payment_changed'; v_resource := 'saas_invoice'; v_id := v_row->>'id'; v_label := v_row->>'invoice_number';
      v_changes := v_changes || public.audit_aud03_change_v1(v_old, v_new, 'status');
      v_changes := v_changes || public.audit_aud03_change_v1(v_old, v_new, 'currency');
      v_changes := v_changes || public.audit_aud03_change_v1(v_old, v_new, 'total');
      v_changes := v_changes || public.audit_aud03_change_v1(v_old, v_new, 'paid_at');
      v_changes := v_changes || public.audit_aud03_change_v1(v_old, v_new, 'voided_at');
    WHEN 'saas_payments' THEN
      v_action := 'billing.payment_changed'; v_resource := 'saas_payment'; v_id := v_row->>'id';
      v_changes := v_changes || public.audit_aud03_change_v1(v_old, v_new, 'status');
      v_changes := v_changes || public.audit_aud03_change_v1(v_old, v_new, 'kind');
      v_changes := v_changes || public.audit_aud03_change_v1(v_old, v_new, 'amount');
      v_changes := v_changes || public.audit_aud03_change_v1(v_old, v_new, 'currency');
      FOREACH v_label IN ARRAY ARRAY['reference','review_note'] LOOP
        v_changes := v_changes || public.audit_aud03_change_v1(v_old, v_new, v_label, TRUE);
      END LOOP;
    WHEN 'client_api_keys' THEN
      v_resource := 'client_api_key'; v_id := v_row->>'source_id';
      v_action := CASE WHEN TG_OP = 'INSERT' THEN 'developer.api_key_created'
        WHEN COALESCE(v_old->'stopped_at', 'null'::jsonb) IS NOT DISTINCT FROM 'null'::jsonb
          AND COALESCE(v_new->'stopped_at', 'null'::jsonb) IS DISTINCT FROM 'null'::jsonb THEN 'developer.api_key_revoked'
        WHEN COALESCE(v_old->'replaced_by', 'null'::jsonb) IS DISTINCT FROM COALESCE(v_new->'replaced_by', 'null'::jsonb) THEN 'developer.api_key_rotated'
        ELSE 'developer.api_key_changed' END;
      v_changes := v_changes || public.audit_aud03_change_v1(v_old, v_new, 'rights');
      v_changes := v_changes || public.audit_aud03_change_v1(v_old, v_new, 'expires_at');
      v_changes := v_changes || public.audit_aud03_change_v1(v_old, v_new, 'stopped_at');
      v_changes := v_changes || public.audit_aud03_change_v1(v_old, v_new, 'replaced_by');
      v_changes := v_changes || public.audit_aud03_change_v1(v_old, v_new, 'key_prefix', TRUE);
    WHEN 'integration_connections' THEN
      v_resource := 'oauth_connection'; v_id := v_row->>'id'; v_label := v_row->>'name';
      v_action := CASE WHEN v_new->>'auth_type' ~* '^oauth' AND
          (TG_OP = 'INSERT' OR (v_old->>'status' IS DISTINCT FROM 'ready' AND v_new->>'status' = 'ready'))
        THEN 'integrations.oauth_connection_activated'
        WHEN v_new->>'auth_type' ~* '^oauth'
          AND COALESCE(v_old->'revoked_at', 'null'::jsonb) IS NOT DISTINCT FROM 'null'::jsonb
          AND COALESCE(v_new->'revoked_at', 'null'::jsonb) IS DISTINCT FROM 'null'::jsonb
          THEN 'integrations.oauth_connection_revoked'
        WHEN v_new->>'auth_type' ~* '^oauth'
          AND COALESCE(v_old->'last_rotated_at', 'null'::jsonb) IS DISTINCT FROM COALESCE(v_new->'last_rotated_at', 'null'::jsonb)
          THEN 'integrations.oauth_connection_rotated'
        WHEN TG_OP = 'INSERT' OR (v_old->>'status' IS DISTINCT FROM 'ready' AND v_new->>'status' = 'ready')
          THEN 'integrations.connection_activated'
        ELSE 'integrations.connection_changed' END;
      v_changes := v_changes || public.audit_aud03_change_v1(v_old, v_new, 'provider_id');
      v_changes := v_changes || public.audit_aud03_change_v1(v_old, v_new, 'provider_key');
      v_changes := v_changes || public.audit_aud03_change_v1(v_old, v_new, 'auth_type');
      v_changes := v_changes || public.audit_aud03_change_v1(v_old, v_new, 'status');
      v_changes := v_changes || public.audit_aud03_change_v1(v_old, v_new, 'owner_scope_type');
      v_changes := v_changes || public.audit_aud03_change_v1(v_old, v_new, 'expires_at');
      v_changes := v_changes || public.audit_aud03_change_v1(v_old, v_new, 'credential_generation');
    WHEN 'integration_plugins' THEN
      v_resource := 'integration_plugin'; v_id := v_row->>'id'; v_label := v_row->>'name';
      v_action := CASE WHEN (v_new->>'status' = 'active' AND (TG_OP = 'INSERT' OR v_old->>'status' IS DISTINCT FROM 'active'))
        OR (COALESCE(v_new->'active_version_id', 'null'::jsonb) IS DISTINCT FROM 'null'::jsonb
          AND COALESCE(v_old->'active_version_id', 'null'::jsonb) IS DISTINCT FROM COALESCE(v_new->'active_version_id', 'null'::jsonb))
        THEN 'integrations.plugin_activated'
        ELSE 'integrations.plugin_changed' END;
      v_changes := v_changes || public.audit_aud03_change_v1(v_old, v_new, 'plugin_key');
      v_changes := v_changes || public.audit_aud03_change_v1(v_old, v_new, 'plugin_kind');
      v_changes := v_changes || public.audit_aud03_change_v1(v_old, v_new, 'status');
      v_changes := v_changes || public.audit_aud03_change_v1(v_old, v_new, 'active_version_id');
    WHEN 'integration_plugin_versions' THEN
      v_resource := 'integration_plugin_version'; v_id := v_row->>'id'; v_metadata := jsonb_build_object('plugin_id', v_row->'plugin_id');
      v_action := CASE WHEN (COALESCE(v_old->'activated_at', 'null'::jsonb) IS NOT DISTINCT FROM 'null'::jsonb
          AND COALESCE(v_new->'activated_at', 'null'::jsonb) IS DISTINCT FROM 'null'::jsonb)
        OR (v_old->>'status' IS DISTINCT FROM 'active' AND v_new->>'status' = 'active')
        THEN 'integrations.plugin_version_activated' ELSE 'integrations.plugin_version_changed' END;
      v_changes := v_changes || public.audit_aud03_change_v1(v_old, v_new, 'version_no');
      v_changes := v_changes || public.audit_aud03_change_v1(v_old, v_new, 'status');
      v_changes := v_changes || public.audit_aud03_change_v1(v_old, v_new, 'activated_at');
    WHEN 'integration_plugin_bindings' THEN
      v_resource := 'plugin_binding'; v_id := v_row->>'id';
      v_action := CASE WHEN COALESCE(v_old->'enabled', 'null'::jsonb) IS DISTINCT FROM COALESCE(v_new->'enabled', 'null'::jsonb)
        AND v_new->>'enabled' = 'true'
        THEN 'integrations.plugin_activated' WHEN COALESCE(v_old->'enabled', 'null'::jsonb) IS DISTINCT FROM COALESCE(v_new->'enabled', 'null'::jsonb)
        THEN 'integrations.plugin_deactivated' ELSE 'integrations.plugin_binding_changed' END;
      v_changes := v_changes || public.audit_aud03_change_v1(v_old, v_new, 'plugin_version_id');
      v_changes := v_changes || public.audit_aud03_change_v1(v_old, v_new, 'scope_type');
      v_changes := v_changes || public.audit_aud03_change_v1(v_old, v_new, 'binding_type');
      v_changes := v_changes || public.audit_aud03_change_v1(v_old, v_new, 'enabled');
    ELSE
      RETURN NULL;
  END CASE;
  v_action := public.audit_aud03_action_v1(TG_TABLE_NAME, TG_OP, v_old, v_new);
  IF TG_OP = 'UPDATE' AND v_changes = '{}'::JSONB THEN RETURN NULL; END IF;
  PERFORM public.audit_append_v1(v_org, v_action, 'success', v_resource, v_id, v_label,
    NULLIF(v_changes, '{}'::JSONB), v_metadata, NULL, NULL);
  RETURN NULL;
END;
$function$;
COMMENT ON FUNCTION public.audit_capture_aud03_v1() IS
  'AUD-03 trigger. Emits allowlisted billing, API-key and OAuth/plugin lifecycle changes with secret-safe fields.';
REVOKE ALL ON FUNCTION public.audit_capture_aud03_v1() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.audit_capture_aud03_v1() TO ui_rpc_executor;

-- Disable raw snapshots and keep the structured event path as the contract for sensitive records.
INSERT INTO public.table_contracts (table_schema, table_name, created_at_required, updated_at_required, audit_enabled, notes)
SELECT 'public', table_name, created_at_required, updated_at_required, FALSE, notes
FROM (VALUES
  ('saas_entitlements', TRUE, TRUE, 'Structured billing entitlement audit events.'),
  ('saas_plans', TRUE, TRUE, 'Structured plan lifecycle audit events.'),
  ('saas_plan_versions', TRUE, TRUE, 'Structured plan publication audit events.'),
  ('saas_subscriptions', TRUE, TRUE, 'Structured subscription lifecycle audit events.'),
  ('saas_subscription_events', TRUE, FALSE, 'Append-only subscription history; structured events are emitted by lifecycle writes.'),
  ('saas_billing_profiles', TRUE, TRUE, 'Structured profile audit events with contact fields hidden.'),
  ('saas_payment_methods', TRUE, TRUE, 'Structured payment-method events with provider fields hidden.'),
  ('saas_invoices', TRUE, TRUE, 'Structured invoice/payment events with buyer and line payloads hidden.'),
  ('saas_payments', TRUE, TRUE, 'Structured payment events with references and notes hidden.'),
  ('saas_usage_counters', FALSE, FALSE, 'Structured credit usage events.'),
  ('client_api_keys', TRUE, TRUE, 'Structured API-key create, rotate and revoke events. Secret material is never captured.'),
  ('integration_connections', TRUE, TRUE, 'Structured OAuth connection events. Credential and configuration payloads are never captured.'),
  ('integration_plugins', TRUE, TRUE, 'Structured plugin activation events.'),
  ('integration_plugin_versions', TRUE, TRUE, 'Structured plugin-version activation events.'),
  ('integration_plugin_bindings', TRUE, TRUE, 'Structured plugin binding activation events.')
) AS v(table_name, created_at_required, updated_at_required, notes)
ON CONFLICT (table_schema, table_name) DO UPDATE SET audit_enabled = FALSE, notes = EXCLUDED.notes, updated_at = now();
SELECT * FROM public.apply_table_contracts('public');
SELECT * FROM public.ensure_audit_triggers();

INSERT INTO public.audit_redaction_rules (table_schema, table_name, mode, columns, redaction_token)
SELECT 'public', table_name, 'denylist', columns, '[REDACTED]'
FROM (VALUES
  ('saas_billing_profiles', ARRAY['legal_name','vat_number','billing_email','address','purchase_reference']::TEXT[]),
  ('saas_payment_methods', ARRAY['label','provider','provider_reference','card_last4','card_expires_on']::TEXT[]),
  ('saas_invoices', ARRAY['lines','seller','buyer','void_reason']::TEXT[]),
  ('saas_payments', ARRAY['reference','review_note']::TEXT[]),
  ('client_api_keys', ARRAY['key_prefix']::TEXT[]),
  ('integration_connections', ARRAY['credentials_vault_id','verifier_secret_hash','secret_hint','runtime_auth_config_id','config','oauth_metadata','metadata']::TEXT[]),
  ('integration_plugins', ARRAY['description','metadata']::TEXT[]),
  ('integration_plugin_versions', ARRAY['source_payload','normalized_contract','inbound_config','mapping_config','workflow_binding','outbound_operations','auth_bindings','validation_summary','metadata']::TEXT[]),
  ('integration_plugin_bindings', ARRAY['activation_payload','metadata']::TEXT[])
) AS v(table_name, columns)
ON CONFLICT (table_schema, table_name) DO UPDATE SET
  mode = 'denylist', columns = ARRAY(SELECT DISTINCT c FROM unnest(audit_redaction_rules.columns || EXCLUDED.columns) c ORDER BY c),
  redaction_token = EXCLUDED.redaction_token, updated_at = now();

DROP TRIGGER IF EXISTS audit_event_capture ON public.saas_entitlements;
DROP TRIGGER IF EXISTS audit_aud03_event ON public.saas_entitlements;
CREATE TRIGGER audit_aud03_event AFTER INSERT OR UPDATE OR DELETE ON public.saas_entitlements FOR EACH ROW EXECUTE FUNCTION public.audit_capture_aud03_v1();
DROP TRIGGER IF EXISTS audit_event_capture ON public.saas_plans;
DROP TRIGGER IF EXISTS audit_aud03_event ON public.saas_plans;
CREATE TRIGGER audit_aud03_event AFTER INSERT OR UPDATE OR DELETE ON public.saas_plans FOR EACH ROW EXECUTE FUNCTION public.audit_capture_aud03_v1();
DROP TRIGGER IF EXISTS audit_event_capture ON public.saas_plan_versions;
DROP TRIGGER IF EXISTS audit_aud03_event ON public.saas_plan_versions;
CREATE TRIGGER audit_aud03_event AFTER INSERT OR UPDATE OR DELETE ON public.saas_plan_versions FOR EACH ROW EXECUTE FUNCTION public.audit_capture_aud03_v1();
DROP TRIGGER IF EXISTS audit_event_capture ON public.saas_subscriptions;
DROP TRIGGER IF EXISTS audit_aud03_event ON public.saas_subscriptions;
CREATE TRIGGER audit_aud03_event AFTER INSERT OR UPDATE OR DELETE ON public.saas_subscriptions FOR EACH ROW EXECUTE FUNCTION public.audit_capture_aud03_v1();
DROP TRIGGER IF EXISTS audit_event_capture ON public.saas_subscription_events;
DROP TRIGGER IF EXISTS audit_aud03_event ON public.saas_subscription_events;
CREATE TRIGGER audit_aud03_event AFTER INSERT OR UPDATE OR DELETE ON public.saas_subscription_events FOR EACH ROW EXECUTE FUNCTION public.audit_capture_aud03_v1();
DROP TRIGGER IF EXISTS audit_event_capture ON public.saas_billing_profiles;
DROP TRIGGER IF EXISTS audit_aud03_event ON public.saas_billing_profiles;
CREATE TRIGGER audit_aud03_event AFTER INSERT OR UPDATE OR DELETE ON public.saas_billing_profiles FOR EACH ROW EXECUTE FUNCTION public.audit_capture_aud03_v1();
DROP TRIGGER IF EXISTS audit_event_capture ON public.saas_payment_methods;
DROP TRIGGER IF EXISTS audit_aud03_event ON public.saas_payment_methods;
CREATE TRIGGER audit_aud03_event AFTER INSERT OR UPDATE OR DELETE ON public.saas_payment_methods FOR EACH ROW EXECUTE FUNCTION public.audit_capture_aud03_v1();
DROP TRIGGER IF EXISTS audit_event_capture ON public.saas_invoices;
DROP TRIGGER IF EXISTS audit_aud03_event ON public.saas_invoices;
CREATE TRIGGER audit_aud03_event AFTER INSERT OR UPDATE OR DELETE ON public.saas_invoices FOR EACH ROW EXECUTE FUNCTION public.audit_capture_aud03_v1();
DROP TRIGGER IF EXISTS audit_event_capture ON public.saas_payments;
DROP TRIGGER IF EXISTS audit_aud03_event ON public.saas_payments;
CREATE TRIGGER audit_aud03_event AFTER INSERT OR UPDATE OR DELETE ON public.saas_payments FOR EACH ROW EXECUTE FUNCTION public.audit_capture_aud03_v1();
DROP TRIGGER IF EXISTS audit_event_capture ON public.saas_usage_counters;
DROP TRIGGER IF EXISTS audit_aud03_event ON public.saas_usage_counters;
CREATE TRIGGER audit_aud03_event AFTER INSERT OR UPDATE OR DELETE ON public.saas_usage_counters FOR EACH ROW EXECUTE FUNCTION public.audit_capture_aud03_v1();
DROP TRIGGER IF EXISTS audit_event_capture ON public.client_api_keys;
DROP TRIGGER IF EXISTS audit_aud03_event ON public.client_api_keys;
CREATE TRIGGER audit_aud03_event AFTER INSERT OR UPDATE OR DELETE ON public.client_api_keys FOR EACH ROW EXECUTE FUNCTION public.audit_capture_aud03_v1();
DROP TRIGGER IF EXISTS audit_event_capture ON public.integration_connections;
DROP TRIGGER IF EXISTS audit_aud03_event ON public.integration_connections;
CREATE TRIGGER audit_aud03_event AFTER INSERT OR UPDATE OR DELETE ON public.integration_connections FOR EACH ROW EXECUTE FUNCTION public.audit_capture_aud03_v1();
DROP TRIGGER IF EXISTS audit_event_capture ON public.integration_plugins;
DROP TRIGGER IF EXISTS audit_aud03_event ON public.integration_plugins;
CREATE TRIGGER audit_aud03_event AFTER INSERT OR UPDATE OR DELETE ON public.integration_plugins FOR EACH ROW EXECUTE FUNCTION public.audit_capture_aud03_v1();
DROP TRIGGER IF EXISTS audit_event_capture ON public.integration_plugin_versions;
DROP TRIGGER IF EXISTS audit_aud03_event ON public.integration_plugin_versions;
CREATE TRIGGER audit_aud03_event AFTER INSERT OR UPDATE OR DELETE ON public.integration_plugin_versions FOR EACH ROW EXECUTE FUNCTION public.audit_capture_aud03_v1();
DROP TRIGGER IF EXISTS audit_event_capture ON public.integration_plugin_bindings;
DROP TRIGGER IF EXISTS audit_aud03_event ON public.integration_plugin_bindings;
CREATE TRIGGER audit_aud03_event AFTER INSERT OR UPDATE OR DELETE ON public.integration_plugin_bindings FOR EACH ROW EXECUTE FUNCTION public.audit_capture_aud03_v1();

COMMIT;
