-- Portal Audit Explorer for client administrators.
-- The client boundary is resolved from the authenticated account. A requested client id is never accepted.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

INSERT INTO public.lookup_values (lookup_definition_id, value, label, description, status, metadata)
SELECT ld.id, 'client_audit.read', 'Client Audit Read',
  'Read the audit history of the caller''s own client, including changes, correlations and export history.',
  'active', '{"resource":"client_audit","action":"read"}'::jsonb
FROM public.lookup_definitions ld WHERE ld.category = 'rbac_permission'
ON CONFLICT (lookup_definition_id, value) DO NOTHING;

INSERT INTO public.rbac_role_template_permissions (role_template_id, permission_id, metadata)
SELECT t.id, p.id, jsonb_build_object('seed', true, 'source', 'portal_client_audit_explorer_v1')
FROM public.rbac_role_templates t
JOIN public.lookup_definitions d ON d.category = 'rbac_permission'
JOIN public.lookup_values p ON p.lookup_definition_id = d.id
  AND p.organization_id IS NULL AND p.value = 'client_audit.read'
WHERE t.key = 'super_admin'
ON CONFLICT (role_template_id, permission_id) DO NOTHING;

DO $grant$
DECLARE
  r RECORD;
  v JSONB;
  roles JSONB;
  caps JSONB;
  key CONSTANT TEXT := 'client_audit.read';
BEGIN
  FOR r IN
    SELECT s.scope_type, s.scope_id, sv.value, COALESCE(sv.schema_version, 1) schema_version
    FROM public.settings s JOIN public.settings_versions sv ON sv.id = s.settings_version_id
    WHERE s.category = 'access_control_policy' AND jsonb_typeof(sv.value) = 'object'
  LOOP
    IF jsonb_typeof(r.value->'roles') IS DISTINCT FROM 'array'
       OR NOT EXISTS (SELECT 1 FROM jsonb_array_elements(r.value->'roles') x WHERE x->>'key' = 'client_admin') THEN
      CONTINUE;
    END IF;
    SELECT jsonb_agg(CASE WHEN x.item->>'key' = 'client_admin'
      THEN jsonb_set(x.item, '{capability_keys}',
        CASE WHEN COALESCE(x.item->'capability_keys', '[]'::jsonb) ? key THEN COALESCE(x.item->'capability_keys', '[]'::jsonb)
          ELSE COALESCE(x.item->'capability_keys', '[]'::jsonb) || to_jsonb(key) END, true)
      ELSE x.item END ORDER BY x.ord) INTO roles
    FROM jsonb_array_elements(r.value->'roles') WITH ORDINALITY x(item, ord);
    v := jsonb_set(r.value, '{roles}', roles, true);
    caps := COALESCE(v->'capabilities', '[]'::jsonb);
    IF NOT EXISTS (SELECT 1 FROM jsonb_array_elements(caps) x WHERE x->>'key' = key) THEN
      v := jsonb_set(v, '{capabilities}', caps || jsonb_build_array(jsonb_build_object('key', key, 'label', 'Client audit read')), true);
    END IF;
    IF v IS DISTINCT FROM r.value THEN
      PERFORM public.upsert_settings_value_v1('access_control_policy', r.scope_type, r.scope_id, v,
        'migration:20261230102114_portal_client_audit_explorer_v1.sql', r.schema_version,
        'Grant client administrators their own client audit explorer');
    END IF;
  END LOOP;
END;
$grant$;

CREATE OR REPLACE FUNCTION public.portal_audit_client_id_v1(p_event public.audit_events)
RETURNS UUID LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE v_id UUID;
BEGIN
  BEGIN v_id := NULLIF(p_event.metadata->>'client_id', '')::uuid; EXCEPTION WHEN invalid_text_representation THEN v_id := NULL; END;
  IF v_id IS NOT NULL THEN RETURN v_id; END IF;
  IF p_event.metadata->>'scope_type' = 'client' THEN
    BEGIN v_id := NULLIF(p_event.metadata->>'scope_id', '')::uuid; EXCEPTION WHEN invalid_text_representation THEN v_id := NULL; END;
    IF v_id IS NOT NULL THEN RETURN v_id; END IF;
  END IF;
  BEGIN
    CASE p_event.resource_type
      WHEN 'client' THEN v_id := NULLIF(p_event.resource_id, '')::uuid;
      WHEN 'sender' THEN SELECT s.client_id INTO v_id FROM public.senders s WHERE s.id = NULLIF(p_event.resource_id, '')::uuid;
      WHEN 'shipment' THEN SELECT s.client_id INTO v_id FROM public.shipments s WHERE s.id = NULLIF(p_event.resource_id, '')::uuid;
      WHEN 'billing_invoice' THEN SELECT i.client_id INTO v_id FROM public.billing_invoices i WHERE i.id = NULLIF(p_event.resource_id, '')::uuid;
      WHEN 'recipient' THEN SELECT r.client_id INTO v_id FROM public.recipients r WHERE r.id = NULLIF(p_event.resource_id, '')::uuid;
      WHEN 'support_case' THEN SELECT c.client_id INTO v_id FROM public.support_cases c WHERE c.id = NULLIF(p_event.resource_id, '')::uuid;
      ELSE NULL;
    END CASE;
  EXCEPTION WHEN undefined_table OR undefined_column OR invalid_text_representation THEN v_id := NULL;
  END;
  RETURN v_id;
END;
$function$;
REVOKE ALL ON FUNCTION public.portal_audit_client_id_v1(public.audit_events) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.portal_client_audit_actor_v1()
RETURNS UUID LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE v_client UUID := public.current_user_client_id();
BEGIN
  IF auth.uid() IS NULL OR public.current_user_org_id() IS NULL OR public.current_user_scope_type() IS DISTINCT FROM 'client' OR v_client IS NULL
     OR NOT COALESCE(public.user_has_capability_v1('client_audit.read', 'client', v_client), false) THEN
    RAISE EXCEPTION 'Capability denied: client_audit.read' USING ERRCODE = '42501';
  END IF;
  RETURN v_client;
END;
$function$;
REVOKE ALL ON FUNCTION public.portal_client_audit_actor_v1() FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.portal_client_audit_page_v1(p_client UUID, p_filters JSONB, p_limit INTEGER,
  p_before_at TIMESTAMPTZ DEFAULT NULL, p_before_id UUID DEFAULT NULL)
RETURNS TABLE(created_at TIMESTAMPTZ, id UUID, event JSONB)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO public, extensions, pg_temp
SET plan_cache_mode TO force_custom_plan
AS $function$
  SELECT e.created_at, e.id, jsonb_build_object(
    'id', e.id, 'created_at', e.created_at, 'category', e.category, 'action', e.action,
    'outcome', e.outcome, 'actor_type', e.actor_type,
    'actor_user_id', CASE WHEN e.actor_type <> 'platform'
      AND (u.access_scope_type IS DISTINCT FROM 'client' OR u.access_scope_id = p_client) THEN e.actor_user_id END,
    'actor_name', CASE WHEN e.actor_type <> 'platform' AND u.organization_id = e.organization_id
      AND (u.access_scope_type IS DISTINCT FROM 'client' OR u.access_scope_id = p_client) THEN u.full_name END,
    'source_app', e.source_app, 'resource_type', e.resource_type, 'resource_id', e.resource_id,
    'resource_label', e.resource_label, 'reason', e.reason, 'changes', e.changes,
    'metadata', e.metadata, 'correlation_id', e.correlation_id, 'seq', e.seq, 'hash', e.hash)
  FROM public.audit_events e LEFT JOIN public.users u ON u.id = e.actor_user_id
  WHERE e.organization_id = (SELECT public.current_user_org_id())
    AND public.portal_audit_client_id_v1(e) = p_client
    AND (NULLIF(p_filters->>'from', '') IS NULL OR e.created_at >= (p_filters->>'from')::timestamptz)
    AND (NULLIF(p_filters->>'to', '') IS NULL OR e.created_at < (p_filters->>'to')::timestamptz)
    AND (NULLIF(p_filters->>'category', '') IS NULL OR e.category = p_filters->>'category')
    AND (NULLIF(p_filters->>'action', '') IS NULL OR e.action = p_filters->>'action')
    AND (NULLIF(p_filters->>'outcome', '') IS NULL OR e.outcome = p_filters->>'outcome')
    AND (NULLIF(p_filters->>'resource_type', '') IS NULL OR e.resource_type = p_filters->>'resource_type')
    AND (NULLIF(p_filters->>'correlation_id', '') IS NULL OR e.correlation_id = (p_filters->>'correlation_id')::uuid)
    AND (NULLIF(p_filters->>'q', '') IS NULL OR e.action ILIKE '%' || (p_filters->>'q') || '%'
      OR e.resource_type ILIKE '%' || (p_filters->>'q') || '%' OR e.resource_id ILIKE '%' || (p_filters->>'q') || '%'
      OR e.resource_label ILIKE '%' || (p_filters->>'q') || '%' OR e.reason ILIKE '%' || (p_filters->>'q') || '%')
    AND (p_before_at IS NULL OR (e.created_at, e.id) < (p_before_at, p_before_id))
  ORDER BY e.created_at DESC, e.id DESC LIMIT p_limit;
$function$;
REVOKE ALL ON FUNCTION public.portal_client_audit_page_v1(UUID, JSONB, INTEGER, TIMESTAMPTZ, UUID) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.ui_portal_client_audit_v1(p_filters JSONB DEFAULT '{}'::jsonb, p_limit INTEGER DEFAULT 100, p_cursor JSONB DEFAULT NULL)
RETURNS JSONB LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE c UUID := public.portal_client_audit_actor_v1(); n INTEGER := LEAST(GREATEST(COALESCE(p_limit, 100), 1), 200); rows JSONB; last JSONB;
BEGIN
  SELECT COALESCE(jsonb_agg(x.event ORDER BY x.created_at DESC, x.id DESC), '[]'::jsonb) INTO rows
  FROM public.portal_client_audit_page_v1(c, COALESCE(p_filters, '{}'::jsonb), n + 1,
    (p_cursor->>'created_at')::timestamptz, (p_cursor->>'id')::uuid) x;
  IF jsonb_array_length(rows) > n THEN last := rows->(n - 1); rows := rows - n; END IF;
  RETURN jsonb_build_object('rows', rows, 'next_cursor', CASE WHEN last IS NULL THEN NULL
    ELSE jsonb_build_object('created_at', last->'created_at', 'id', last->'id') END);
END;
$function$;

CREATE FUNCTION public.ui_portal_client_audit_options_v1()
RETURNS JSONB LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
  SELECT jsonb_build_object('categories', COALESCE(jsonb_agg(DISTINCT e.category), '[]'::jsonb),
    'actions', COALESCE(jsonb_agg(DISTINCT e.action), '[]'::jsonb),
    'resource_types', COALESCE(jsonb_agg(DISTINCT e.resource_type), '[]'::jsonb))
  FROM public.audit_events e
  WHERE e.organization_id = (SELECT public.current_user_org_id())
    AND public.portal_audit_client_id_v1(e) = (SELECT public.portal_client_audit_actor_v1());
$function$;

CREATE FUNCTION public.ui_export_portal_client_audit_v1(p_filters JSONB DEFAULT '{}'::jsonb)
RETURNS JSONB LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE c UUID := public.portal_client_audit_actor_v1(); rows JSONB; max_rows CONSTANT INTEGER := 10000;
BEGIN
  SELECT COALESCE(jsonb_agg(x.event ORDER BY x.created_at DESC, x.id DESC), '[]'::jsonb) INTO rows
  FROM public.portal_client_audit_page_v1(c, COALESCE(p_filters, '{}'::jsonb), max_rows + 1) x;
  IF jsonb_array_length(rows) > max_rows THEN
    RETURN jsonb_build_object('rows', '[]'::jsonb, 'truncated', true);
  END IF;
  PERFORM public.audit_append_v1(public.current_user_org_id(), 'audit.client_exported', 'success', 'audit_log', NULL, NULL, NULL,
    jsonb_build_object('client_id', c, 'rows', jsonb_array_length(rows), 'filters', COALESCE(p_filters, '{}'::jsonb)), NULL, NULL);
  RETURN jsonb_build_object('rows', rows, 'truncated', false);
END;
$function$;

REVOKE ALL ON FUNCTION public.ui_portal_client_audit_v1(JSONB, INTEGER, JSONB) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.ui_portal_client_audit_options_v1() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.ui_export_portal_client_audit_v1(JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.ui_portal_client_audit_v1(JSONB, INTEGER, JSONB) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.ui_portal_client_audit_options_v1() TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.ui_export_portal_client_audit_v1(JSONB) TO authenticated, service_role;

CREATE FUNCTION api.ui_portal_client_audit_v1(p_filters JSONB DEFAULT '{}'::jsonb, p_limit INTEGER DEFAULT 100, p_cursor JSONB DEFAULT NULL)
RETURNS JSONB LANGUAGE sql STABLE SECURITY INVOKER SET search_path TO public, extensions, pg_temp
AS $function$ SELECT public.ui_portal_client_audit_v1(p_filters, p_limit, p_cursor); $function$;
CREATE FUNCTION api.ui_portal_client_audit_options_v1()
RETURNS JSONB LANGUAGE sql STABLE SECURITY INVOKER SET search_path TO public, extensions, pg_temp
AS $function$ SELECT public.ui_portal_client_audit_options_v1(); $function$;
CREATE FUNCTION api.ui_export_portal_client_audit_v1(p_filters JSONB DEFAULT '{}'::jsonb)
RETURNS JSONB LANGUAGE sql VOLATILE SECURITY INVOKER SET search_path TO public, extensions, pg_temp
AS $function$ SELECT public.ui_export_portal_client_audit_v1(p_filters); $function$;
REVOKE ALL ON FUNCTION api.ui_portal_client_audit_v1(JSONB, INTEGER, JSONB) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION api.ui_portal_client_audit_options_v1() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION api.ui_export_portal_client_audit_v1(JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION api.ui_portal_client_audit_v1(JSONB, INTEGER, JSONB) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.ui_portal_client_audit_options_v1() TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.ui_export_portal_client_audit_v1(JSONB) TO authenticated, service_role;

-- Keep the page discoverable for client administrators without exposing it to other Portal scopes.
DO $menu$
DECLARE r RECORD; v JSONB; sections JSONB; section_no INTEGER; item CONSTANT JSONB :=
  '{"id":"portal-audit","href":"/portal/audit","label":"Audit explorer","label_ar":"مستكشف التدقيق","icon":"list","capability":"client_audit.read","menu_scopes":["client"]}'::jsonb;
BEGIN
  FOR r IN SELECT s.scope_type, s.scope_id, sv.value, sv.schema_version
    FROM public.settings s JOIN public.settings_versions sv ON sv.id = s.settings_version_id AND sv.scope_hash = s.scope_hash
    WHERE s.category = 'ui_navigation' LOOP
    sections := r.value #> '{apps,portal,sections}';
    CONTINUE WHEN jsonb_typeof(sections) IS DISTINCT FROM 'array'
      OR EXISTS (SELECT 1 FROM jsonb_path_query(sections, 'lax $[*].**') n WHERE n->>'href' = '/portal/audit');
    SELECT min(ord)::integer - 1 INTO section_no FROM jsonb_array_elements(sections) WITH ORDINALITY x(section, ord)
      WHERE section->>'id' = 'support' AND jsonb_typeof(section->'items') = 'array';
    IF section_no IS NULL THEN CONTINUE; END IF;
    v := jsonb_set(r.value, ARRAY['apps','portal','sections',section_no::text,'items'],
      (sections->section_no->'items') || jsonb_build_array(item), true);
    PERFORM public.upsert_settings_value_v1('ui_navigation', r.scope_type, r.scope_id, v,
      'migration:20261230102114_portal_client_audit_explorer_v1.sql', r.schema_version,
      'Add the client-scoped Audit Explorer to the Portal menu');
  END LOOP;
END;
$menu$;
COMMIT;
