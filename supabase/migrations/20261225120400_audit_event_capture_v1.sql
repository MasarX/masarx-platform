-- Record important changes in the audit trail wherever they come from.
--
-- One trigger function covers every surface (Console, Portal, driver app, API, imports and jobs), because each of
-- them changes these tables. The trigger names the area, the record type, the column with a readable name, and the
-- columns worth recording. A column marked "!" is recorded as changed without its value: message text, settings,
-- contact details, credentials. A write that changes none of the listed columns records nothing.
--
-- The triggers fire only for the listed columns, so frequent writes to other columns pay nothing.
-- Shipment progress, scans and locations stay out: they have their own histories and far higher volume.
--
-- Effective grants: EXECUTE on audit_capture_event_v1 to ui_rpc_executor, as for every trigger on a table the shared
-- write functions change. It returns trigger, so a direct call fails. Nothing for PUBLIC, anon, authenticated or
-- service_role, and nothing at all on audit_row_organization_v1. The sealed privilege receipt gains that one entry.
BEGIN;
SET LOCAL lock_timeout = '30s';
SET LOCAL search_path TO public, extensions, pg_temp;

-- The organization a row belongs to. NULL means the platform itself.
CREATE FUNCTION public.audit_row_organization_v1(p_table TEXT, p_row JSONB)
RETURNS UUID LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, pg_temp
AS $function$
DECLARE
  v_scope_type TEXT := p_row->>'scope_type';
  v_scope_id UUID;
BEGIN
  IF p_table = 'organizations' THEN
    RETURN (p_row->>'id')::uuid;
  ELSIF p_row->>'organization_id' IS NOT NULL THEN
    RETURN (p_row->>'organization_id')::uuid;
  ELSIF p_table = 'senders' THEN
    RETURN (SELECT c.organization_id FROM public.clients c WHERE c.id = (p_row->>'client_id')::uuid);
  ELSIF p_table = 'branch_memberships' THEN
    RETURN (SELECT b.organization_id FROM public.branches b WHERE b.id = (p_row->>'branch_id')::uuid);
  ELSIF p_table = 'webhook_rules' THEN
    RETURN (SELECT w.organization_id FROM public.webhook_sources w WHERE w.id = (p_row->>'webhook_source_id')::uuid);
  END IF;
  v_scope_id := (p_row->>'scope_id')::uuid;
  RETURN CASE v_scope_type
    WHEN 'tenant' THEN v_scope_id
    WHEN 'client' THEN (SELECT c.organization_id FROM public.clients c WHERE c.id = v_scope_id)
    WHEN 'sender' THEN (SELECT c.organization_id FROM public.senders s JOIN public.clients c ON c.id = s.client_id
      WHERE s.id = v_scope_id)
  END;
END;
$function$;
REVOKE ALL ON FUNCTION public.audit_row_organization_v1(TEXT, JSONB) FROM PUBLIC, anon, authenticated, service_role;

-- Arguments: area, record type, name column or '', then the recorded columns.
CREATE FUNCTION public.audit_capture_event_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_old JSONB := CASE WHEN TG_OP <> 'INSERT' THEN to_jsonb(OLD) END;
  v_new JSONB := CASE WHEN TG_OP <> 'DELETE' THEN to_jsonb(NEW) END;
  v_row JSONB := COALESCE(v_new, v_old);
  v_changes JSONB := '{}'::jsonb;
  v_metadata JSONB := '{}'::jsonb;
  v_reason TEXT;
  v_label TEXT := NULLIF(v_row->>NULLIF(TG_ARGV[2], ''), '');
  v_column TEXT;
  v_hidden BOOLEAN;
  i INTEGER;
BEGIN
  -- Creating an organization, client or sender makes other triggers copy in hundreds of defaults. The creation is
  -- the event; the copies are not. New people and role grants always count, however they came about.
  IF pg_trigger_depth() > 1 AND (TG_OP = 'INSERT' OR TG_ARGV[0] IN ('settings', 'integrations'))
     AND TG_TABLE_NAME NOT IN ('users', 'rbac_user_role_assignments', 'fieldops_user_roles') THEN
    RETURN NULL;
  END IF;
  FOR i IN 3 .. TG_NARGS - 1 LOOP
    v_hidden := left(TG_ARGV[i], 1) = '!';
    v_column := ltrim(TG_ARGV[i], '!');
    CONTINUE WHEN (v_old->v_column) IS NOT DISTINCT FROM (v_new->v_column)
      OR (jsonb_typeof(COALESCE(v_old->v_column, 'null')) = 'null' AND jsonb_typeof(COALESCE(v_new->v_column, 'null')) = 'null');
    v_changes := v_changes || jsonb_build_object(v_column, CASE WHEN v_hidden THEN jsonb_build_object('hidden', true)
      ELSE jsonb_build_object('from', v_old->v_column, 'to', v_new->v_column) END);
  END LOOP;
  IF TG_OP = 'UPDATE' AND v_changes = '{}'::jsonb THEN
    RETURN NULL;
  END IF;

  IF TG_TABLE_NAME = 'settings' THEN
    -- Version numbers say what changed without exposing the setting's value.
    SELECT jsonb_build_object('version', jsonb_build_object(
      'from', (SELECT sv.version FROM public.settings_versions sv WHERE sv.id = (v_old->>'settings_version_id')::uuid AND sv.scope_hash = (v_old->>'scope_hash')::uuid),
      'to', (SELECT sv.version FROM public.settings_versions sv WHERE sv.id = (v_new->>'settings_version_id')::uuid AND sv.scope_hash = (v_new->>'scope_hash')::uuid)))
      INTO v_changes;
    SELECT sv.change_reason INTO v_reason FROM public.settings_versions sv
      WHERE sv.id = (v_new->>'settings_version_id')::uuid AND sv.scope_hash = (v_new->>'scope_hash')::uuid;
  END IF;
  -- A link between two records is only readable by the name of the role or branch it links to.
  IF TG_TABLE_NAME = 'fieldops_user_roles' THEN
    v_label := v_row->>'role_id';
  ELSIF TG_ARGV[1] IN ('role_permission', 'user_role', 'user_invite') THEN
    v_label := (SELECT r.name FROM public.rbac_roles r WHERE r.id = (v_row->>'role_id')::uuid);
  ELSIF TG_ARGV[1] = 'branch_membership' THEN
    v_label := (SELECT b.name FROM public.branches b WHERE b.id = (v_row->>'branch_id')::uuid);
  END IF;
  IF v_row->>'scope_type' IS NOT NULL THEN
    v_metadata := jsonb_build_object('scope_type', v_row->'scope_type', 'scope_id', v_row->'scope_id');
  END IF;

  PERFORM public.audit_append_v1(
    public.audit_row_organization_v1(TG_TABLE_NAME, v_row),
    TG_ARGV[0] || '.' || TG_ARGV[1] || CASE TG_OP WHEN 'INSERT' THEN '_created' WHEN 'DELETE' THEN '_deleted' ELSE '_updated' END,
    'success', TG_ARGV[1], v_row->>'id', v_label, NULLIF(v_changes, '{}'::jsonb), v_metadata,
    v_reason, NULL);
  RETURN NULL;
END;
$function$;
COMMENT ON FUNCTION public.audit_capture_event_v1() IS
  'Trigger: writes one audit event for a change to the listed columns. Arguments: area, record type, name column, columns ("!" hides the value).';
REVOKE ALL ON FUNCTION public.audit_capture_event_v1() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.audit_capture_event_v1() TO ui_rpc_executor;

CREATE TRIGGER audit_event_capture AFTER INSERT OR DELETE OR UPDATE OF status, user_type, access_scope_type, access_scope_id, email, full_name
  ON public.users FOR EACH ROW
  EXECUTE FUNCTION public.audit_capture_event_v1('access', 'user', '', 'status', 'user_type', 'access_scope_type', 'access_scope_id', '!email', '!full_name');
CREATE TRIGGER audit_event_capture AFTER INSERT OR DELETE OR UPDATE OF name, is_active
  ON public.rbac_roles FOR EACH ROW
  EXECUTE FUNCTION public.audit_capture_event_v1('access', 'role', 'name', 'name', 'is_active');
CREATE TRIGGER audit_event_capture AFTER INSERT OR DELETE OR UPDATE OF role_id, permission_id
  ON public.rbac_role_permissions FOR EACH ROW
  EXECUTE FUNCTION public.audit_capture_event_v1('access', 'role_permission', '', 'role_id', 'permission_id');
CREATE TRIGGER audit_event_capture AFTER INSERT OR DELETE OR UPDATE OF user_id, role_id, revoked_at
  ON public.rbac_user_role_assignments FOR EACH ROW
  EXECUTE FUNCTION public.audit_capture_event_v1('access', 'user_role', '', 'user_id', 'role_id', 'revoked_at');
CREATE TRIGGER audit_event_capture AFTER INSERT OR DELETE OR UPDATE OF user_id, role_id, is_active
  ON public.fieldops_user_roles FOR EACH ROW
  EXECUTE FUNCTION public.audit_capture_event_v1('access', 'user_role', '', 'user_id', 'role_id', 'is_active');
CREATE TRIGGER audit_event_capture AFTER INSERT OR DELETE OR UPDATE OF user_id, branch_id, role_key, is_active
  ON public.branch_memberships FOR EACH ROW
  EXECUTE FUNCTION public.audit_capture_event_v1('access', 'branch_membership', '', 'user_id', 'branch_id', 'role_key', 'is_active');
CREATE TRIGGER audit_event_capture AFTER INSERT OR DELETE OR UPDATE OF status, capability_key, target_user_id
  ON public.capability_grant_requests FOR EACH ROW
  EXECUTE FUNCTION public.audit_capture_event_v1('access', 'access_request', 'capability_key', 'status', 'capability_key', 'target_user_id');
CREATE TRIGGER audit_event_capture AFTER INSERT OR DELETE OR UPDATE OF action, role_id, access_scope_type, membership_state
  ON public.tenant_user_invite_requests FOR EACH ROW
  EXECUTE FUNCTION public.audit_capture_event_v1('access', 'user_invite', '', 'action', 'role_id', 'access_scope_type', 'membership_state');
CREATE TRIGGER audit_event_capture AFTER INSERT OR DELETE OR UPDATE OF status, target_user_id
  ON public.password_reset_intents FOR EACH ROW
  EXECUTE FUNCTION public.audit_capture_event_v1('access', 'password_reset', '', 'status', 'target_user_id');
CREATE TRIGGER audit_event_capture AFTER INSERT OR DELETE OR UPDATE OF status, target_user_id
  ON public.revocation_audit FOR EACH ROW
  EXECUTE FUNCTION public.audit_capture_event_v1('access', 'session_revocation', '', 'status', 'target_user_id');
CREATE TRIGGER audit_event_capture AFTER UPDATE OF revoked_at
  ON public.user_devices FOR EACH ROW
  EXECUTE FUNCTION public.audit_capture_event_v1('access', 'device', 'device_platform', 'user_id', 'revoked_at');
CREATE TRIGGER audit_event_capture AFTER INSERT OR DELETE OR UPDATE OF settings_version_id
  ON public.settings FOR EACH ROW
  EXECUTE FUNCTION public.audit_capture_event_v1('settings', 'setting', 'category', 'settings_version_id');
CREATE TRIGGER audit_event_capture AFTER INSERT OR DELETE OR UPDATE OF enabled, rollout_percentage, scope_type, scope_id, conditions
  ON public.feature_flags FOR EACH ROW
  EXECUTE FUNCTION public.audit_capture_event_v1('settings', 'feature_flag', 'name', 'enabled', 'rollout_percentage', 'scope_type', 'scope_id', '!conditions');
CREATE TRIGGER audit_event_capture AFTER INSERT OR DELETE OR UPDATE OF enabled, priority, deleted_at, trigger_conditions
  ON public.alert_rules FOR EACH ROW
  EXECUTE FUNCTION public.audit_capture_event_v1('settings', 'alert_rule', 'rule_name', 'enabled', 'priority', 'deleted_at', '!trigger_conditions');
CREATE TRIGGER audit_event_capture AFTER INSERT OR DELETE OR UPDATE OF archived, urgency_level, subject, body_template
  ON public.message_templates FOR EACH ROW
  EXECUTE FUNCTION public.audit_capture_event_v1('settings', 'message_template', 'template_name', 'archived', 'urgency_level', '!subject', '!body_template');
CREATE TRIGGER audit_event_capture AFTER INSERT OR DELETE OR UPDATE OF status, version
  ON public.workflow_templates FOR EACH ROW
  EXECUTE FUNCTION public.audit_capture_event_v1('settings', 'workflow_template', 'name', 'status', 'version');
CREATE TRIGGER audit_event_capture AFTER INSERT OR DELETE OR UPDATE OF enabled, schedule
  ON public.workflow_schedule_triggers FOR EACH ROW
  EXECUTE FUNCTION public.audit_capture_event_v1('settings', 'workflow_schedule', '', 'enabled', '!schedule');
CREATE TRIGGER audit_event_capture AFTER INSERT OR DELETE OR UPDATE OF name, slug, timezone, locale, billing_status
  ON public.organizations FOR EACH ROW
  EXECUTE FUNCTION public.audit_capture_event_v1('organization', 'organization', 'name', 'name', 'slug', 'timezone', 'locale', 'billing_status');
CREATE TRIGGER audit_event_capture AFTER INSERT OR DELETE OR UPDATE OF name, code, branch_type, is_active
  ON public.branches FOR EACH ROW
  EXECUTE FUNCTION public.audit_capture_event_v1('organization', 'branch', 'name', 'name', 'code', 'branch_type', 'is_active');
CREATE TRIGGER audit_event_capture AFTER INSERT OR DELETE OR UPDATE OF name, is_active
  ON public.zones FOR EACH ROW
  EXECUTE FUNCTION public.audit_capture_event_v1('organization', 'zone', 'name', 'name', 'is_active');
CREATE TRIGGER audit_event_capture AFTER INSERT OR DELETE OR UPDATE OF name, status, sla_tier, account_manager_id, billing_settings, settings_override
  ON public.clients FOR EACH ROW
  EXECUTE FUNCTION public.audit_capture_event_v1('customers', 'client', 'name', 'name', 'status', 'sla_tier', 'account_manager_id', '!billing_settings', '!settings_override');
CREATE TRIGGER audit_event_capture AFTER INSERT OR DELETE OR UPDATE OF name, status, settings_override
  ON public.senders FOR EACH ROW
  EXECUTE FUNCTION public.audit_capture_event_v1('customers', 'sender', 'name', 'name', 'status', '!settings_override');
CREATE TRIGGER audit_event_capture AFTER INSERT OR DELETE OR UPDATE OF status, effective_from, effective_until
  ON public.commercial_agreements FOR EACH ROW
  EXECUTE FUNCTION public.audit_capture_event_v1('customers', 'agreement', 'agreement_code', 'status', 'effective_from', 'effective_until');
CREATE TRIGGER audit_event_capture AFTER INSERT OR DELETE OR UPDATE OF status, currency, total, amount_paid
  ON public.billing_invoices FOR EACH ROW
  EXECUTE FUNCTION public.audit_capture_event_v1('billing', 'billing_invoice', 'invoice_number', 'status', 'currency', 'total', 'amount_paid');
CREATE TRIGGER audit_event_capture AFTER INSERT OR DELETE OR UPDATE OF plan_key, status, currency, price_amount, starts_at, ends_at
  ON public.subscriptions FOR EACH ROW
  EXECUTE FUNCTION public.audit_capture_event_v1('billing', 'subscription', 'plan_key', 'plan_key', 'status', 'currency', 'price_amount', 'starts_at', 'ends_at');
CREATE TRIGGER audit_event_capture AFTER INSERT OR DELETE OR UPDATE OF status, kind
  ON public.settlement_batches FOR EACH ROW
  EXECUTE FUNCTION public.audit_capture_event_v1('billing', 'settlement_batch', '', 'status', 'kind');
CREATE TRIGGER audit_event_capture AFTER INSERT OR DELETE OR UPDATE OF is_active, currency, iban_sha256, account_sha256
  ON public.bank_accounts FOR EACH ROW
  EXECUTE FUNCTION public.audit_capture_event_v1('billing', 'bank_account', 'name', 'is_active', 'currency', '!iban_sha256', '!account_sha256');
CREATE TRIGGER audit_event_capture AFTER INSERT OR DELETE OR UPDATE OF enabled, rate_limit_per_hour, provider_type, auth_token_hash
  ON public.webhook_sources FOR EACH ROW
  EXECUTE FUNCTION public.audit_capture_event_v1('integrations', 'webhook', 'name', 'enabled', 'rate_limit_per_hour', 'provider_type', '!auth_token_hash');
CREATE TRIGGER audit_event_capture AFTER INSERT OR DELETE OR UPDATE OF enabled, priority, event_type
  ON public.webhook_rules FOR EACH ROW
  EXECUTE FUNCTION public.audit_capture_event_v1('integrations', 'webhook_rule', 'name', 'enabled', 'priority', 'event_type');
CREATE TRIGGER audit_event_capture AFTER INSERT OR DELETE OR UPDATE OF mapping_version, mapping_config
  ON public.mapping_configs FOR EACH ROW
  EXECUTE FUNCTION public.audit_capture_event_v1('integrations', 'mapping_config', 'mapping_key', 'mapping_version', '!mapping_config');
CREATE TRIGGER audit_event_capture AFTER INSERT OR DELETE OR UPDATE OF enabled, method, path_template
  ON public.api_routes FOR EACH ROW
  EXECUTE FUNCTION public.audit_capture_event_v1('integrations', 'api_route', 'route_name', 'enabled', 'method', 'path_template');
CREATE TRIGGER audit_event_capture AFTER INSERT OR DELETE OR UPDATE OF enabled, binding_type
  ON public.integration_plugin_bindings FOR EACH ROW
  EXECUTE FUNCTION public.audit_capture_event_v1('integrations', 'plugin_binding', '', 'enabled', 'binding_type');
CREATE TRIGGER audit_event_capture AFTER INSERT OR DELETE OR UPDATE OF provider_id, auth_type, expires_at, credentials_vault_id, last_rotated_at
  ON public.provider_auth_configs FOR EACH ROW
  EXECUTE FUNCTION public.audit_capture_event_v1('integrations', 'provider_connection', '', 'provider_id', 'auth_type', 'expires_at', '!credentials_vault_id', '!last_rotated_at');
CREATE TRIGGER audit_event_capture AFTER INSERT OR DELETE OR UPDATE OF status, terminated_at
  ON public.driver_profiles FOR EACH ROW
  EXECUTE FUNCTION public.audit_capture_event_v1('fleet', 'driver', 'driver_code', 'status', 'terminated_at');
CREATE TRIGGER audit_event_capture AFTER INSERT OR DELETE OR UPDATE OF status
  ON public.fieldops_v2_kyc_docs FOR EACH ROW
  EXECUTE FUNCTION public.audit_capture_event_v1('fleet', 'driver_document', 'doc_key', 'status');
CREATE TRIGGER audit_event_capture AFTER INSERT OR DELETE OR UPDATE OF branch_id, is_active, retired_at
  ON public.vehicles FOR EACH ROW
  EXECUTE FUNCTION public.audit_capture_event_v1('fleet', 'vehicle', '', 'branch_id', 'is_active', 'retired_at');
CREATE TRIGGER audit_event_capture AFTER UPDATE OF published_at
  ON public.route_plans FOR EACH ROW
  EXECUTE FUNCTION public.audit_capture_event_v1('operations', 'route_plan', '', 'published_at');
CREATE TRIGGER audit_event_capture AFTER UPDATE OF status
  ON public.tabular_import_runs FOR EACH ROW
  WHEN (NEW.status IN ('completed', 'completed_with_errors', 'failed', 'canceled'))
  EXECUTE FUNCTION public.audit_capture_event_v1('operations', 'import_job', 'resource_key', 'status');
-- Shipments move through many statuses a day and have their own timeline. Only cancelling and deleting are audited.
CREATE TRIGGER audit_event_capture AFTER UPDATE OF status ON public.shipments FOR EACH ROW
  WHEN (NEW.status = 'cancelled' AND OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION public.audit_capture_event_v1('operations', 'shipment', 'tracking_number', 'status');
CREATE TRIGGER audit_event_capture_delete AFTER DELETE ON public.shipments FOR EACH ROW
  EXECUTE FUNCTION public.audit_capture_event_v1('operations', 'shipment', 'tracking_number', 'status');

-- Record the one new EXECUTE grant in the sealed privilege receipt, and stop on any other change.
DO $receipt$
DECLARE
  v_seal text;
  v_digest text;
  v_before jsonb;
  v_after jsonb;
  v_added jsonb := jsonb_build_array(jsonb_build_object('object_kind', 'function',
    'object_id', 'public.audit_capture_event_v1()'::regprocedure::oid, 'privilege', 'EXECUTE', 'column_name', NULL));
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

  INSERT INTO public.marketplace_review_readback_state_v1(key, value)
  VALUES ('audit_event_capture_v1', jsonb_build_object('predecessor_seal', v_seal,
    'plan_before', v_before, 'plan_after', v_after, 'added', v_added));
  UPDATE public.marketplace_review_readback_state_v1 SET value = (
    SELECT jsonb_agg(entry ORDER BY entry->>'object_kind', (entry->>'object_id')::oid,
      entry->>'privilege', entry->>'column_name')
    FROM jsonb_array_elements(value || v_added) entry
  ) WHERE key IN ('plan_before', 'plan_after');

  IF (SELECT jsonb_agg(to_jsonb(p) ORDER BY object_kind, object_id, privilege, column_name)
        FROM public.ui_rpc_executor_privilege_plan_v1() p)
     IS DISTINCT FROM (SELECT value FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_after') THEN
    RAISE EXCEPTION 'Unexpected privilege change for the audit triggers';
  END IF;

  SELECT encode(sha256(convert_to(jsonb_object_agg(key, value ORDER BY key)::text, 'UTF8')), 'hex')
    INTO v_digest FROM public.marketplace_review_readback_state_v1;
  EXECUTE format('COMMENT ON TABLE public.marketplace_review_readback_state_v1 IS %L',
    'marketplace_review_readback_state_v1:sha256:' || v_digest);
END;
$receipt$;

COMMIT;
