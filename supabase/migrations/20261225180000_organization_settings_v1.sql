-- Organization settings: every organization can set its own values in the shared settings store.
--   * Currency and time zone gain an organization level. They were platform-only.
--   * Time zone has one owner, the setting. organizations.timezone is a copy that triggers keep equal,
--     so readers of either agree and an earlier release can still write the column.
--   * New organizations inherit these settings. Until now they got a copy that hid later changes.
--   * Two new organization settings: company details, and who may be invited by email domain.
--   * One read returns the platform default, the organization's own value and the value in force;
--     one command goes back to the platform default.
-- Rows are only added or widened, so the previous release keeps working.

BEGIN;

SELECT pg_advisory_xact_lock(hashtext('20261225180000_organization_settings_v1'));
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

-- 1. Categories ---------------------------------------------------------------------------------

UPDATE public.settings_category_registry
   SET allowed_scopes = '["global", "tenant"]'::jsonb,
       description = CASE category
         WHEN 'tenant_currency' THEN 'Default currency. The platform default, unless the organization sets its own.'
         ELSE 'Default time zone. The platform default, unless the organization sets its own.'
       END
 WHERE category IN ('tenant_currency', 'tenant_default_timezone');

INSERT INTO public.settings_category_registry (
  category, description, requires_schema, requires_global_default, side_effecting,
  safe_missing_behavior, allowed_scopes, request_capability
) VALUES
  ('organization_business_profile',
   'Company details of an organization: legal names, registration and tax numbers, address and contacts.',
   TRUE, FALSE, FALSE, 'return_null', '["tenant"]'::jsonb, 'organizations.write'),
  ('organization_sign_in_policy',
   'Who may join an organization. When email domains are listed, staff can only be invited from them.',
   TRUE, TRUE, FALSE, 'return_null', '["global", "tenant"]'::jsonb, 'users.manage')
ON CONFLICT (category) DO NOTHING;

INSERT INTO public.schema_registry (category, version, schema, description, is_active) VALUES
  ('organization_business_profile', 1, $schema${
    "type": "object",
    "properties": {
      "legal_name": {"type": "string", "maxLength": 200},
      "legal_name_ar": {"type": "string", "maxLength": 200},
      "registration_number": {"type": "string", "maxLength": 50},
      "tax_number": {"type": "string", "maxLength": 50},
      "address": {"type": "string", "maxLength": 500},
      "website": {"type": "string", "maxLength": 300, "pattern": "^(https://[^[:space:]]+)?$"},
      "contact_email": {"type": "string", "maxLength": 254},
      "contact_phone": {"type": "string", "maxLength": 30}
    },
    "additionalProperties": false
  }$schema$::jsonb, 'Company details of an organization', TRUE),
  ('organization_sign_in_policy', 1, $schema${
    "type": "object",
    "properties": {
      "allowed_email_domains": {
        "type": "array", "maxItems": 50, "uniqueItems": true,
        "items": {"type": "string", "pattern": "^[a-z0-9-]+([.][a-z0-9-]+)+$"}
      }
    },
    "required": ["allowed_email_domains"],
    "additionalProperties": false
  }$schema$::jsonb, 'Who may join an organization', TRUE)
ON CONFLICT (category, version) DO NOTHING;

-- 2. Values are checked on every write path -----------------------------------------------------

CREATE OR REPLACE FUNCTION public.validate_organization_setting_v1()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_text_limits CONSTANT JSONB := '{"legal_name":200,"legal_name_ar":200,"registration_number":50,"tax_number":50,"address":500,"website":300,"contact_email":254,"contact_phone":30}';
BEGIN
  IF jsonb_typeof(NEW.value) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'organization_setting:invalid_value' USING ERRCODE = '22023';
  END IF;

  CASE NEW.category
    WHEN 'tenant_default_timezone' THEN
      IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_timezone_names z WHERE z.name = NEW.value->>'iana') THEN
        RAISE EXCEPTION 'organization_setting:unknown_timezone' USING ERRCODE = '22023';
      END IF;
    WHEN 'tenant_currency' THEN
      -- The currencies the platform knows how to round and print.
      IF NOT EXISTS (
        SELECT 1 FROM public.settings s
         WHERE s.category = 'currency_precision_policy' AND s.scope_type = 'global'
           AND s.cached_value->'currencies' ? (NEW.value->>'iso_code')
      ) THEN
        RAISE EXCEPTION 'organization_setting:unknown_currency' USING ERRCODE = '22023';
      END IF;
    WHEN 'organization_sign_in_policy' THEN
      IF jsonb_typeof(NEW.value->'allowed_email_domains') IS DISTINCT FROM 'array'
         OR jsonb_array_length(NEW.value->'allowed_email_domains') > 50
         OR EXISTS (
           SELECT 1 FROM jsonb_array_elements(NEW.value->'allowed_email_domains') d
            WHERE jsonb_typeof(d) <> 'string' OR d #>> '{}' !~ '^[a-z0-9-]+([.][a-z0-9-]+)+$'
         ) THEN
        RAISE EXCEPTION 'organization_setting:invalid_email_domain' USING ERRCODE = '22023';
      END IF;
    WHEN 'organization_business_profile' THEN
      IF EXISTS (
        SELECT 1 FROM jsonb_each(NEW.value) f
         WHERE NOT v_text_limits ? f.key OR jsonb_typeof(f.value) <> 'string'
            OR length(f.value #>> '{}') > (v_text_limits->>f.key)::int
      ) OR COALESCE(NEW.value->>'website', '') !~ '^(https://[^[:space:]]+)?$'
        OR COALESCE(NEW.value->>'contact_email', '') !~ '^([^@[:space:]]+@[^@[:space:]]+)?$' THEN
        RAISE EXCEPTION 'organization_setting:invalid_company_details' USING ERRCODE = '22023';
      END IF;
    ELSE
      NULL;
  END CASE;
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public.validate_organization_setting_v1() FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER validate_organization_setting_v1
  BEFORE INSERT OR UPDATE OF category, value ON public.settings_versions
  FOR EACH ROW
  WHEN (NEW.category IN ('tenant_currency', 'tenant_default_timezone',
                         'organization_business_profile', 'organization_sign_in_policy'))
  EXECUTE FUNCTION public.validate_organization_setting_v1();

SELECT public.upsert_settings_value_v1(
  'organization_sign_in_policy', 'global', NULL, '{"allowed_email_domains": []}'::jsonb,
  'migration:20261225180000_organization_settings_v1.sql', 1, 'Allow every email domain by default'
)
WHERE NOT EXISTS (
  SELECT 1 FROM public.settings WHERE category = 'organization_sign_in_policy' AND scope_type = 'global'
);

-- 3. New organizations follow the platform default instead of copying it ------------------------
-- Onboarding wrote a copy of these settings for every organization, client and sender. A copy hides
-- later changes: a client's copy even wins over the value its organization chooses.

DO $migration$
DECLARE
  v_categories CONSTANT TEXT[] := ARRAY[
    'alert_dispatch_policy', 'comms_scheduling_policy', 'communication_policy', 'organization_sign_in_policy',
    'shipment_created_notification_policy', 'tenant_currency', 'tenant_default_timezone', 'tenant_phone_country_code'
  ];
  v_setting RECORD;
  v_value JSONB;
  v_scope TEXT;
BEGIN
  FOR v_setting IN
    SELECT s.scope_type, s.scope_id, sv.schema_version, sv.value
      FROM public.settings s
      JOIN public.settings_versions sv ON sv.id = s.settings_version_id AND sv.scope_hash = s.scope_hash
     WHERE s.category = 'saas_onboarding_policy'
     ORDER BY s.id
       FOR UPDATE OF s, sv
  LOOP
    v_value := v_setting.value;
    FOREACH v_scope IN ARRAY ARRAY['tenant', 'client', 'sender'] LOOP
      IF jsonb_typeof(v_value #> ARRAY['materialize_defaults', v_scope]) = 'object' THEN
        v_value := jsonb_set(v_value, ARRAY['materialize_defaults', v_scope, 'exclude_categories'], (
          SELECT jsonb_agg(DISTINCT x.category ORDER BY x.category)
            FROM (SELECT unnest(v_categories) AS category
                  UNION ALL
                  SELECT jsonb_array_elements_text(COALESCE(
                    v_value #> ARRAY['materialize_defaults', v_scope, 'exclude_categories'], '[]'::jsonb))) x));
      END IF;
    END LOOP;
    IF v_value IS DISTINCT FROM v_setting.value THEN
      PERFORM public.upsert_settings_value_v1(
        'saas_onboarding_policy', v_setting.scope_type, v_setting.scope_id, v_value,
        'migration:20261225180000_organization_settings_v1.sql', v_setting.schema_version,
        'Organizations inherit these settings instead of copying them'
      );
    END IF;
  END LOOP;

  -- Remove copies nobody edited, and only where the same value is inherited without them.
  -- Their versions stay as history, closed below.
  CREATE TEMP TABLE organization_settings_copies ON COMMIT DROP AS
  SELECT s.id, s.category, s.scope_type, s.scope_id, s.scope_hash,
         COALESCE(c.organization_id, s.scope_id) AS organization_id, sd.client_id
    FROM public.settings s
    JOIN public.settings g ON g.category = s.category AND g.scope_type = 'global' AND g.cached_value = s.cached_value
    LEFT JOIN public.senders sd ON s.scope_type = 'sender' AND sd.id = s.scope_id
    LEFT JOIN public.clients c ON c.id = COALESCE(sd.client_id, CASE WHEN s.scope_type = 'client' THEN s.scope_id END)
   WHERE s.category = ANY (v_categories)
     AND s.scope_type IN ('tenant', 'client', 'sender')
     AND NOT EXISTS (
       SELECT 1 FROM public.settings_versions v
        WHERE v.category = s.category AND v.scope_type = s.scope_type AND v.scope_id = s.scope_id
          AND COALESCE(v.change_reason, '') NOT LIKE 'Onboarding bootstrap (%'
     );
  DELETE FROM pg_temp.organization_settings_copies x
   WHERE EXISTS (
     SELECT 1 FROM public.settings s
      WHERE s.category = x.category
        AND ((x.scope_type IN ('client', 'sender') AND s.scope_type = 'tenant' AND s.scope_id = x.organization_id)
          OR (x.scope_type = 'sender' AND s.scope_type = 'client' AND s.scope_id = x.client_id))
        AND NOT EXISTS (SELECT 1 FROM pg_temp.organization_settings_copies k WHERE k.id = s.id)
   );
  DELETE FROM public.settings s USING pg_temp.organization_settings_copies x WHERE s.id = x.id;
  UPDATE public.settings_versions v
     SET effective_until = GREATEST(clock_timestamp(), v.effective_from + INTERVAL '1 microsecond')
    FROM pg_temp.organization_settings_copies x
   WHERE v.category = x.category AND v.scope_type = x.scope_type AND v.scope_id = x.scope_id
     AND v.scope_hash = x.scope_hash AND v.effective_until IS NULL;
END;
$migration$;

-- 4. One time zone ------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.organization_timezone_v1(p_organization_id UUID)
RETURNS TEXT
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
  SELECT s.cached_value->>'iana'
    FROM public.settings s
   WHERE s.category = 'tenant_default_timezone'
     AND ((s.scope_type = 'tenant' AND s.scope_id = p_organization_id) OR s.scope_type = 'global')
   ORDER BY (s.scope_type = 'tenant') DESC
   LIMIT 1;
$function$;
REVOKE ALL ON FUNCTION public.organization_timezone_v1(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.organization_timezone_v1(UUID) TO service_role;
COMMENT ON FUNCTION public.organization_timezone_v1(UUID) IS
  'The time zone in force for an organization; NULL as the argument gives the platform default.';

-- Organizations that already show another time zone keep it as their own setting. The all-zero
-- system organization cannot own settings and is left as it is.
SELECT public.upsert_settings_value_v1(
  'tenant_default_timezone', 'tenant', o.id, jsonb_build_object('iana', o.timezone),
  'migration:20261225180000_organization_settings_v1.sql', 1, 'Keep the time zone of the organization'
)
FROM public.organizations o
WHERE o.id <> '00000000-0000-0000-0000-000000000000'
  AND o.timezone IS DISTINCT FROM public.organization_timezone_v1(o.id)
  AND EXISTS (SELECT 1 FROM pg_catalog.pg_timezone_names z WHERE z.name = o.timezone);

CREATE OR REPLACE FUNCTION public.settings_timezone_to_organizations_v1()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_org UUID := CASE WHEN TG_OP = 'DELETE' THEN OLD.scope_id ELSE NEW.scope_id END;
BEGIN
  -- A platform change (no scope_id) reaches the organizations that follow the default.
  UPDATE public.organizations o
     SET timezone = public.organization_timezone_v1(o.id), updated_at = now()
   WHERE (v_org IS NULL OR o.id = v_org)
     AND o.id <> '00000000-0000-0000-0000-000000000000'
     AND o.timezone IS DISTINCT FROM public.organization_timezone_v1(o.id)
     AND public.organization_timezone_v1(o.id) IS NOT NULL;
  RETURN NULL;
END;
$function$;
REVOKE ALL ON FUNCTION public.settings_timezone_to_organizations_v1() FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER settings_timezone_to_organizations_write_v1
  AFTER INSERT OR UPDATE OF cached_value ON public.settings
  FOR EACH ROW WHEN (NEW.category = 'tenant_default_timezone')
  EXECUTE FUNCTION public.settings_timezone_to_organizations_v1();
CREATE TRIGGER settings_timezone_to_organizations_delete_v1
  AFTER DELETE ON public.settings
  FOR EACH ROW WHEN (OLD.category = 'tenant_default_timezone')
  EXECUTE FUNCTION public.settings_timezone_to_organizations_v1();

CREATE OR REPLACE FUNCTION public.organizations_timezone_to_settings_v1()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
BEGIN
  IF NEW.id <> '00000000-0000-0000-0000-000000000000'
     AND NEW.timezone IS DISTINCT FROM public.organization_timezone_v1(NEW.id) THEN
    PERFORM public.upsert_settings_value_v1(
      'tenant_default_timezone', 'tenant', NEW.id, jsonb_build_object('iana', NEW.timezone),
      'trigger:organizations.timezone', 1, 'Set with the organization profile'
    );
  END IF;
  RETURN NULL;
END;
$function$;
REVOKE ALL ON FUNCTION public.organizations_timezone_to_settings_v1() FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER organizations_timezone_to_settings_v1
  AFTER INSERT OR UPDATE OF timezone ON public.organizations
  FOR EACH ROW EXECUTE FUNCTION public.organizations_timezone_to_settings_v1();

-- A new organization starts on the platform default, not on a fixed zone.
ALTER TABLE public.organizations ALTER COLUMN timezone SET DEFAULT public.organization_timezone_v1(NULL);

-- 5. Invitations follow the organization's email domains ----------------------------------------

CREATE OR REPLACE FUNCTION public.assert_organization_email_allowed_v1(
  p_organization_id UUID, p_email TEXT, p_access_scope_type TEXT DEFAULT 'tenant'
)
RETURNS VOID
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_domains JSONB;
BEGIN
  -- Client, sender and platform people work for other companies.
  IF p_access_scope_type IS DISTINCT FROM 'tenant' THEN
    RETURN;
  END IF;
  SELECT s.cached_value->'allowed_email_domains' INTO v_domains
    FROM public.settings s
   WHERE s.category = 'organization_sign_in_policy'
     AND ((s.scope_type = 'tenant' AND s.scope_id = p_organization_id) OR s.scope_type = 'global')
   ORDER BY (s.scope_type = 'tenant') DESC
   LIMIT 1;
  IF COALESCE(jsonb_array_length(v_domains), 0) > 0
     AND NOT v_domains ? lower(split_part(btrim(COALESCE(p_email, '')), '@', 2)) THEN
    RAISE EXCEPTION 'organization_sign_in:email_domain_not_allowed' USING ERRCODE = '42501';
  END IF;
END;
$function$;
REVOKE ALL ON FUNCTION public.assert_organization_email_allowed_v1(UUID, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.assert_organization_email_allowed_v1(UUID, TEXT, TEXT) TO service_role;

-- The invite function asks before it sends an email; the triggers below are the guarantee.
CREATE OR REPLACE FUNCTION api.assert_organization_email_allowed_v1(
  p_organization_id UUID, p_email TEXT, p_access_scope_type TEXT DEFAULT 'tenant'
)
RETURNS VOID
LANGUAGE sql
SET search_path TO public, extensions, pg_temp
AS $function$ SELECT public.assert_organization_email_allowed_v1($1, $2, $3); $function$;
REVOKE ALL ON FUNCTION api.assert_organization_email_allowed_v1(UUID, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION api.assert_organization_email_allowed_v1(UUID, TEXT, TEXT) TO service_role;

CREATE OR REPLACE FUNCTION public.enforce_organization_email_domain_v1()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
BEGIN
  PERFORM public.assert_organization_email_allowed_v1(NEW.organization_id, NEW.email, NEW.access_scope_type);
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public.enforce_organization_email_domain_v1() FROM PUBLIC, anon, authenticated, service_role;

-- People who already belong to the organization keep their access when the list changes.
CREATE TRIGGER enforce_organization_email_domain_insert_v1
  BEFORE INSERT ON public.users
  FOR EACH ROW EXECUTE FUNCTION public.enforce_organization_email_domain_v1();
CREATE TRIGGER enforce_organization_email_domain_update_v1
  BEFORE UPDATE OF email, organization_id, access_scope_type ON public.users
  FOR EACH ROW
  WHEN (lower(NEW.email) IS DISTINCT FROM lower(OLD.email)
        OR NEW.organization_id IS DISTINCT FROM OLD.organization_id
        OR NEW.access_scope_type IS DISTINCT FROM OLD.access_scope_type)
  EXECUTE FUNCTION public.enforce_organization_email_domain_v1();

-- Console invitations are recorded here before the email goes out. Resending to a member is unaffected.
CREATE TRIGGER enforce_organization_email_domain_invite_v1
  BEFORE INSERT ON public.tenant_user_invite_requests
  FOR EACH ROW WHEN (NEW.action = 'invite')
  EXECUTE FUNCTION public.enforce_organization_email_domain_v1();

-- 6. Read and reset -----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION api.organization_settings_read_v1(p_categories TEXT[] DEFAULT NULL)
RETURNS TABLE (
  category TEXT,
  description TEXT,
  allowed_scopes JSONB,
  requires_approval BOOLEAN,
  can_change BOOLEAN,
  in_force TEXT,
  value JSONB,
  own_value JSONB,
  platform_value JSONB,
  value_redacted BOOLEAN,
  version INTEGER,
  updated_at TIMESTAMPTZ
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO pg_catalog, pg_temp
AS $function$
#variable_conflict use_column
DECLARE
  v_org UUID := public.current_user_org_id();
BEGIN
  IF current_setting('role', TRUE) IS DISTINCT FROM 'authenticated'
     OR auth.uid() IS NULL OR v_org IS NULL
     OR COALESCE(public.current_user_scope_type(), '') NOT IN ('tenant', 'platform')
     OR NOT COALESCE(public.user_has_capability_v1('settings.read', 'tenant', v_org), FALSE) THEN
    RAISE EXCEPTION 'Organization settings read denied' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT r.category,
         r.description,
         r.allowed_scopes,
         r.side_effecting,
         CASE WHEN NULLIF(btrim(r.request_capability), '') IS NOT NULL
              THEN COALESCE(public.user_has_capability_v1(r.request_capability, 'tenant', v_org), FALSE)
              ELSE COALESCE(public.user_has_capability_v1('settings.write', 'tenant', v_org), FALSE)
                OR COALESCE(public.user_has_capability_v1('system.write', 'tenant', v_org), FALSE)
         END,
         CASE WHEN own.id IS NOT NULL THEN 'tenant' WHEN base.id IS NOT NULL THEN 'global' END,
         public.settings_preview_redact_v1(COALESCE(own.cached_value, base.cached_value)),
         public.settings_preview_redact_v1(own.cached_value),
         public.settings_preview_redact_v1(base.cached_value),
         COALESCE(public.settings_preview_redact_v1(own.cached_value) IS DISTINCT FROM own.cached_value
               OR public.settings_preview_redact_v1(base.cached_value) IS DISTINCT FROM base.cached_value, FALSE),
         sv.version,
         COALESCE(own.last_updated, base.last_updated)
    FROM public.settings_category_registry r
    LEFT JOIN public.settings own
      ON own.category = r.category AND own.scope_type = 'tenant' AND own.scope_id = v_org
    LEFT JOIN public.settings base
      ON base.category = r.category AND base.scope_type = 'global' AND base.scope_id IS NULL
    LEFT JOIN public.settings_versions sv
      ON sv.id = COALESCE(own.settings_version_id, base.settings_version_id)
     AND sv.scope_hash = COALESCE(own.scope_hash, base.scope_hash)
   WHERE r.allowed_scopes ? 'tenant'
     AND (p_categories IS NULL OR r.category = ANY (p_categories))
   ORDER BY r.category;
END;
$function$;
REVOKE ALL ON FUNCTION api.organization_settings_read_v1(TEXT[]) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.organization_settings_read_v1(TEXT[]) TO authenticated;
COMMENT ON FUNCTION api.organization_settings_read_v1(TEXT[]) IS
  'Settings the caller''s own organization may set: platform default, own value and the value in force, with secrets hidden.';

CREATE OR REPLACE FUNCTION api.organization_settings_reset_v1(p_category TEXT, p_change_reason TEXT DEFAULT NULL)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_org UUID := public.current_user_org_id();
  v_rule public.settings_category_registry%ROWTYPE;
  v_row public.settings%ROWTYPE;
  v_reason TEXT := COALESCE(NULLIF(btrim(p_change_reason), ''), 'Back to the platform default');
  v_event UUID;
BEGIN
  IF current_setting('role', TRUE) IS DISTINCT FROM 'authenticated'
     OR auth.uid() IS NULL OR v_org IS NULL
     OR COALESCE(public.current_user_scope_type(), '') NOT IN ('tenant', 'platform') THEN
    RAISE EXCEPTION 'Organization settings change denied' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_rule FROM public.settings_category_registry r WHERE r.category = p_category;
  IF NOT FOUND OR NOT v_rule.allowed_scopes ? 'tenant' OR NOT COALESCE(
    CASE WHEN NULLIF(btrim(v_rule.request_capability), '') IS NOT NULL
         THEN public.user_has_capability_v1(v_rule.request_capability, 'tenant', v_org)
         ELSE public.user_has_capability_v1('settings.write', 'tenant', v_org)
           OR public.user_has_capability_v1('system.write', 'tenant', v_org)
    END, FALSE) THEN
    RAISE EXCEPTION 'Organization settings change denied' USING ERRCODE = '42501';
  END IF;
  IF v_rule.side_effecting THEN
    RAISE EXCEPTION 'organization_setting:approval_required' USING ERRCODE = '42501';
  END IF;
  -- Access and app rollout are stored per organization from onboarding; removing them is not a reset.
  IF p_category = 'access_control_policy' OR COALESCE(public.resolve_saas_onboarding_policy_v1()
       #> '{materialize_defaults,tenant,category_value_overrides}' ? p_category, FALSE) THEN
    RAISE EXCEPTION 'Organization settings change denied' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_row FROM public.settings s
   WHERE s.category = p_category AND s.scope_type = 'tenant' AND s.scope_id = v_org
   FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', TRUE, 'changed', FALSE, 'category', p_category);
  END IF;

  BEGIN
    DELETE FROM public.settings s WHERE s.id = v_row.id;
  EXCEPTION WHEN foreign_key_violation THEN
    -- Received webhooks keep a link to the setting they were judged by.
    RAISE EXCEPTION 'organization_setting:in_use' USING ERRCODE = '23503';
  END;
  -- The history stays: the last version is closed, not removed.
  UPDATE public.settings_versions sv
     SET effective_until = GREATEST(clock_timestamp(), sv.effective_from + INTERVAL '1 microsecond')
   WHERE sv.category = p_category AND sv.scope_type = 'tenant' AND sv.scope_id = v_org
     AND sv.scope_hash = v_row.scope_hash
     AND sv.effective_until IS NULL AND sv.approved_at IS NOT NULL;

  v_event := public.enqueue_domain_event(
    p_organization_id := v_org,
    p_event_type := 'settings_change.applied',
    p_resource_type := 'settings_version',
    p_resource_id := v_row.settings_version_id,
    p_payload := jsonb_build_object(
      'organization_id', v_org, 'settings_version_id', v_row.settings_version_id, 'category', p_category,
      'scope_type', 'tenant', 'scope_id', v_org, 'reset', TRUE, 'reason', v_reason,
      'applied_by_user_id', auth.uid()),
    p_correlation_id := NULL
  );
  PERFORM public.log_decision(
    p_organization_id := v_org,
    p_decision_category := 'settings',
    p_resource_type := 'settings_version',
    p_resource_id := v_row.settings_version_id,
    p_decision_point := 'apply',
    p_decision_outcome := 'applied',
    p_performed_by_system := 'organization_settings_reset_v1',
    p_correlation_id := v_event,
    p_decision_inputs := jsonb_build_object(
      'category', p_category, 'scope_type', 'tenant', 'scope_id', v_org, 'reset', TRUE,
      'applied_by_user_id', auth.uid()),
    p_decision_reason := v_reason
  );
  RETURN jsonb_build_object('ok', TRUE, 'changed', TRUE, 'category', p_category, 'domain_event_id', v_event);
END;
$function$;
REVOKE ALL ON FUNCTION api.organization_settings_reset_v1(TEXT, TEXT) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.organization_settings_reset_v1(TEXT, TEXT) TO authenticated;
COMMENT ON FUNCTION api.organization_settings_reset_v1(TEXT, TEXT) IS
  'Removes the caller''s organization value for a setting, so the platform default is in force again.';

-- 7. Console menu entry -------------------------------------------------------------------------

DO $migration$
DECLARE
  v_item CONSTANT JSONB := '{"id": "platform-organization-settings", "key": "platform-organization-settings", "href": "/platform/organization-settings", "icon": "settings", "label": "Organization settings", "route": "/platform/organization-settings", "capability": "settings.read"}';
  v_setting RECORD;
  v_sections JSONB;
  v_index INT;
BEGIN
  -- An organization with its own menu gets the entry too.
  FOR v_setting IN
    SELECT s.scope_type, s.scope_id, sv.schema_version, sv.value
      FROM public.settings s
      JOIN public.settings_versions sv ON sv.id = s.settings_version_id AND sv.scope_hash = s.scope_hash
     WHERE s.category = 'ui_navigation'
       AND jsonb_typeof(sv.value #> '{apps,console,sections}') = 'array'
     ORDER BY s.id
       FOR UPDATE OF s, sv
  LOOP
    v_sections := v_setting.value #> '{apps,console,sections}';
    SELECT (x.o - 1)::int INTO v_index
      FROM jsonb_array_elements(v_sections) WITH ORDINALITY x(section, o)
     WHERE x.section->>'id' = 'platform' AND jsonb_typeof(x.section->'items') = 'array'
     LIMIT 1;
    CONTINUE WHEN v_index IS NULL
      OR v_sections #> ARRAY[v_index::text, 'items'] @> '[{"href": "/platform/organization-settings"}]'::jsonb;
    PERFORM public.upsert_settings_value_v1(
      'ui_navigation', v_setting.scope_type, v_setting.scope_id,
      jsonb_insert(v_setting.value, ARRAY['apps', 'console', 'sections', v_index::text, 'items', '0'], v_item),
      'migration:20261225180000_organization_settings_v1.sql', v_setting.schema_version,
      'Add organization settings to the Console menu'
    );
  END LOOP;
END;
$migration$;

-- 8. Shared resource writes ---------------------------------------------------------------------
-- The generic update function writes users and organizations as ui_rpc_executor, which must be able
-- to run their new triggers. Both are trigger functions, so nobody can call them directly.

GRANT EXECUTE ON FUNCTION public.organizations_timezone_to_settings_v1() TO ui_rpc_executor;
GRANT EXECUTE ON FUNCTION public.enforce_organization_email_domain_v1() TO ui_rpc_executor;

DO $receipt$
DECLARE
  v_seal TEXT;
  v_digest TEXT;
  v_before JSONB;
  v_after JSONB;
  v_added JSONB;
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

  SELECT jsonb_agg(jsonb_build_object('object_kind', 'function', 'object_id', signature::regprocedure::oid,
      'privilege', 'EXECUTE', 'column_name', NULL) ORDER BY signature::regprocedure::oid)
    INTO v_added
    FROM unnest(ARRAY['public.organizations_timezone_to_settings_v1()',
                      'public.enforce_organization_email_domain_v1()']) signature;

  INSERT INTO public.marketplace_review_readback_state_v1(key, value)
  VALUES ('organization_settings_v1', jsonb_build_object('predecessor_seal', v_seal,
    'plan_before', v_before, 'plan_after', v_after, 'added', v_added));
  UPDATE public.marketplace_review_readback_state_v1 SET value = (
    SELECT jsonb_agg(entry ORDER BY entry->>'object_kind', (entry->>'object_id')::oid,
      entry->>'privilege', entry->>'column_name')
    FROM jsonb_array_elements(value || v_added) entry
  ) WHERE key IN ('plan_before', 'plan_after');

  IF (SELECT jsonb_agg(to_jsonb(p) ORDER BY object_kind, object_id, privilege, column_name)
        FROM public.ui_rpc_executor_privilege_plan_v1() p)
     IS DISTINCT FROM (SELECT value FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_after') THEN
    RAISE EXCEPTION 'Unexpected privilege change for the organization settings triggers';
  END IF;

  SELECT encode(sha256(convert_to(jsonb_object_agg(key, value ORDER BY key)::text, 'UTF8')), 'hex')
    INTO v_digest FROM public.marketplace_review_readback_state_v1;
  EXECUTE format('COMMENT ON TABLE public.marketplace_review_readback_state_v1 IS %L',
    'marketplace_review_readback_state_v1:sha256:' || v_digest);
END;
$receipt$;

NOTIFY pgrst, 'reload schema';
COMMIT;
