-- AUD-03 P0 repair. Keep subscription-event writes non-null and classify OAuth
-- activation only on the real draft-to-ready transition. The original migration
-- remains immutable, so this follow-up replaces its shared functions in order.
BEGIN;
SET LOCAL lock_timeout = '30s';
SET LOCAL search_path TO public, extensions, pg_temp;
SELECT pg_advisory_xact_lock(hashtext('20261230102014_aud03_subscription_oauth_p0_fix_v1'));

CREATE OR REPLACE FUNCTION public.audit_aud03_action_v1(p_table TEXT, p_op TEXT, p_old JSONB, p_new JSONB)
RETURNS TEXT LANGUAGE sql IMMUTABLE SECURITY INVOKER SET search_path TO public, pg_temp AS $function$
  SELECT CASE p_table
    WHEN 'saas_entitlements' THEN 'billing.entitlement_changed'
    WHEN 'saas_plans' THEN 'billing.plan_changed'
    WHEN 'saas_plan_versions' THEN CASE WHEN p_op = 'UPDATE' AND COALESCE(p_old->'published_at', 'null'::jsonb) IS NOT DISTINCT FROM 'null'::jsonb
        AND COALESCE(p_new->'published_at', 'null'::jsonb) IS DISTINCT FROM 'null'::jsonb THEN 'billing.plan_published' ELSE 'billing.plan_version_changed' END
    WHEN 'saas_subscriptions' THEN 'billing.subscription_changed'
    WHEN 'saas_subscription_events' THEN CASE p_op
      WHEN 'INSERT' THEN 'billing.subscription_event_created'
      WHEN 'DELETE' THEN 'billing.subscription_event_deleted'
      ELSE 'billing.subscription_event_changed' END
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
      WHEN p_new->>'auth_type' ~* '^oauth' AND p_op = 'UPDATE' AND p_old->>'status' = 'draft' AND p_new->>'status' = 'ready'
        THEN 'integrations.oauth_connection_activated'
      WHEN p_new->>'auth_type' ~* '^oauth'
        AND COALESCE(p_old->'revoked_at', 'null'::jsonb) IS NOT DISTINCT FROM 'null'::jsonb
        AND COALESCE(p_new->'revoked_at', 'null'::jsonb) IS DISTINCT FROM 'null'::jsonb
        THEN 'integrations.oauth_connection_revoked'
      WHEN p_new->>'auth_type' ~* '^oauth'
        AND COALESCE(p_old->'last_rotated_at', 'null'::jsonb) IS DISTINCT FROM COALESCE(p_new->'last_rotated_at', 'null'::jsonb)
        THEN 'integrations.oauth_connection_rotated'
      WHEN p_op = 'UPDATE' AND p_old->>'status' = 'draft' AND p_new->>'status' = 'ready'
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
    WHEN 'saas_subscription_events' THEN
      v_action := 'billing.subscription_event_changed'; v_resource := 'saas_subscription_event'; v_id := v_row->>'id'; v_label := v_row->>'event_type';
      v_changes := v_changes || public.audit_aud03_change_v1(v_old, v_new, 'event_type');
      v_changes := v_changes || public.audit_aud03_change_v1(v_old, v_new, 'plan_version_id');
      v_changes := v_changes || public.audit_aud03_change_v1(v_old, v_new, 'actor_user_id');
      v_changes := v_changes || public.audit_aud03_change_v1(v_old, v_new, 'created_at');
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
      v_action := CASE WHEN v_new->>'auth_type' ~* '^oauth' AND TG_OP = 'UPDATE'
          AND v_old->>'status' = 'draft' AND v_new->>'status' = 'ready'
        THEN 'integrations.oauth_connection_activated'
        WHEN v_new->>'auth_type' ~* '^oauth'
          AND COALESCE(v_old->'revoked_at', 'null'::jsonb) IS NOT DISTINCT FROM 'null'::jsonb
          AND COALESCE(v_new->'revoked_at', 'null'::jsonb) IS DISTINCT FROM 'null'::jsonb
          THEN 'integrations.oauth_connection_revoked'
        WHEN v_new->>'auth_type' ~* '^oauth'
          AND COALESCE(v_old->'last_rotated_at', 'null'::jsonb) IS DISTINCT FROM COALESCE(v_new->'last_rotated_at', 'null'::jsonb)
          THEN 'integrations.oauth_connection_rotated'
        WHEN TG_OP = 'UPDATE' AND v_old->>'status' = 'draft' AND v_new->>'status' = 'ready'
          THEN 'integrations.connection_activated'
        ELSE 'integrations.connection_changed' END;
      v_changes := v_changes || public.audit_aud03_change_v1(v_old, v_new, 'provider_id');
      v_changes := v_changes || public.audit_aud03_change_v1(v_old, v_new, 'provider_key');
      v_changes := v_changes || public.audit_aud03_change_v1(v_old, v_new, 'auth_type');
      v_changes := v_changes || public.audit_aud03_change_v1(v_old, v_new, 'status');
      v_changes := v_changes || public.audit_aud03_change_v1(v_old, v_new, 'owner_scope_type');
      v_changes := v_changes || public.audit_aud03_change_v1(v_old, v_new, 'expires_at');
      v_changes := v_changes || public.audit_aud03_change_v1(v_old, v_new, 'credential_generation');
      v_changes := v_changes || public.audit_aud03_change_v1(v_old, v_new, 'last_rotated_at');
      v_changes := v_changes || public.audit_aud03_change_v1(v_old, v_new, 'revoked_at');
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

INSERT INTO public.audit_redaction_rules (table_schema, table_name, mode, columns, redaction_token)
VALUES ('public', 'saas_subscription_events', 'denylist', ARRAY['payload']::TEXT[], '[REDACTED]')
ON CONFLICT (table_schema, table_name) DO UPDATE SET
  mode = 'denylist', columns = ARRAY(SELECT DISTINCT c FROM unnest(audit_redaction_rules.columns || EXCLUDED.columns) c ORDER BY c),
  redaction_token = EXCLUDED.redaction_token, updated_at = now();

COMMIT;
