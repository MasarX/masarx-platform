-- Portal senders and client admins create shipments with recipient and cash on delivery.
-- shipments.create is narrower than shipments.write: it only adds shipments in the caller's own scope.
-- Additive: one capability key, one nullable recipient column, private validators and one read.
-- The prior release keeps working: signatures are unchanged and callers that send neither object are unaffected.
BEGIN;
SET LOCAL search_path TO public, workflow_handlers, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

-------------------------------------------------------------------------------
-- 1) Capability: shipments.create, granted to sender_user and client_admin.
-------------------------------------------------------------------------------

INSERT INTO public.lookup_values (lookup_definition_id, value, label, description, status, metadata)
SELECT ld.id,
       'shipments.create',
       'Shipments Create',
       'Create a new shipment in the caller''s own client or sender scope. Does not allow editing, status changes or cancellation.',
       'active',
       '{"resource":"shipments","action":"create"}'::jsonb
  FROM public.lookup_definitions ld
 WHERE ld.category = 'rbac_permission'
ON CONFLICT (lookup_definition_id, value) DO NOTHING;

INSERT INTO public.rbac_role_template_permissions (role_template_id, permission_id, metadata)
SELECT template.id, permission.id, jsonb_build_object('seed', TRUE, 'source', 'portal_sender_shipment_create_v1')
  FROM public.rbac_role_templates template
  JOIN public.lookup_definitions definition ON definition.category = 'rbac_permission'
  JOIN public.lookup_values permission ON permission.lookup_definition_id = definition.id
   AND permission.organization_id IS NULL AND permission.value = 'shipments.create'
 WHERE template.key = 'super_admin'
ON CONFLICT (role_template_id, permission_id) DO NOTHING;

DO $grant_shipment_create$
DECLARE
  v_actor CONSTANT TEXT := 'migration:20261224230000_portal_sender_shipment_create_v1.sql';
  v_key CONSTANT TEXT := 'shipments.create';
  v_row RECORD;
  v_value JSONB;
  v_roles JSONB;
  v_capabilities JSONB;
  v_entry JSONB;
  v_keys JSONB;
  v_next_roles JSONB;
BEGIN
  FOR v_row IN
    SELECT s.scope_type, s.scope_id, sv.value, COALESCE(sv.schema_version, 1) AS schema_version
      FROM public.settings s
      JOIN public.settings_versions sv ON sv.id = s.settings_version_id
     WHERE s.category = 'access_control_policy'
       AND jsonb_typeof(sv.value) = 'object'
     ORDER BY s.scope_type, s.scope_id
  LOOP
    v_value := v_row.value;
    v_roles := v_value->'roles';

    -- Only rows that define one of these roles carry its capability list.
    IF jsonb_typeof(v_roles) IS DISTINCT FROM 'array' OR NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements(v_roles) AS role_item WHERE role_item->>'key' IN ('sender_user', 'client_admin')
    ) THEN
      CONTINUE;
    END IF;

    v_next_roles := '[]'::jsonb;
    FOR v_entry IN SELECT role_item FROM jsonb_array_elements(v_roles) AS role_item LOOP
      IF v_entry->>'key' IN ('sender_user', 'client_admin') THEN
        v_keys := CASE
          WHEN jsonb_typeof(v_entry->'capability_keys') = 'array' THEN v_entry->'capability_keys'
          ELSE '[]'::jsonb
        END;
        IF NOT (v_keys ? v_key) THEN
          v_entry := jsonb_set(v_entry, '{capability_keys}', v_keys || to_jsonb(v_key), TRUE);
        END IF;
      END IF;
      v_next_roles := v_next_roles || jsonb_build_array(v_entry);
    END LOOP;
    v_value := jsonb_set(v_value, '{roles}', v_next_roles, TRUE);

    v_capabilities := v_value->'capabilities';
    IF jsonb_typeof(v_capabilities) = 'array' AND NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements(v_capabilities) AS item WHERE item->>'key' = v_key
    ) THEN
      v_value := jsonb_set(
        v_value,
        '{capabilities}',
        v_capabilities || jsonb_build_array(jsonb_build_object(
          'key', v_key,
          'label', 'Shipments create'
        )),
        TRUE
      );
    END IF;

    IF v_value IS DISTINCT FROM v_row.value THEN
      PERFORM public.upsert_settings_value_v1(
        'access_control_policy',
        v_row.scope_type,
        v_row.scope_id,
        v_value,
        v_actor,
        v_row.schema_version,
        'Grant shipments.create to sender_user and client_admin'
      );
    END IF;
  END LOOP;
END;
$grant_shipment_create$;

-------------------------------------------------------------------------------
-- 2) Recipients entered for one sender stay that sender's.
--    The client-wide phone match would hand a sender the name and email another sender recorded.
--    phone_number_normalized stays the client-wide match key, unique per client, so it is NULL on a
--    sender's own rows. Code that must see every row for a number compares normalize_phone_number(phone_number).
-------------------------------------------------------------------------------

ALTER TABLE public.recipients
  ADD COLUMN owner_sender_id UUID REFERENCES public.senders(id);

COMMENT ON COLUMN public.recipients.owner_sender_id
  IS 'Sender that entered this recipient while creating a shipment. NULL for recipients shared by the whole client.';

CREATE OR REPLACE FUNCTION public.recipients_set_phone_normalized_trg()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $function$
BEGIN
  NEW.phone_number_normalized := CASE
    WHEN NEW.owner_sender_id IS NULL THEN public.normalize_phone_number(NEW.phone_number)
  END;
  RETURN NEW;
END;
$function$;

CREATE OR REPLACE TRIGGER trg_recipients_set_phone_normalized
BEFORE INSERT OR UPDATE OF phone_number, owner_sender_id ON public.recipients
FOR EACH ROW
EXECUTE FUNCTION public.recipients_set_phone_normalized_trg();

COMMENT ON COLUMN public.recipients.phone_number_normalized
  IS 'Digits of phone_number for recipients shared by the whole client; NULL when owner_sender_id is set.';

CREATE INDEX idx_recipients_any_phone
  ON public.recipients (public.normalize_phone_number(phone_number), client_id);
CREATE INDEX idx_recipients_owner_sender
  ON public.recipients (owner_sender_id)
  WHERE owner_sender_id IS NOT NULL;

-- Consent and reply windows belong to the phone number, so every row for it carries the same state.
CREATE FUNCTION public.recipients_copy_channel_state_trg()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_number CONSTANT TEXT := public.normalize_phone_number(NEW.phone_number);
BEGIN
  -- Waits for an opt-out in progress on the number, and makes a later one wait for this row.
  PERFORM 1
     FROM public.recipients r
    WHERE r.client_id = NEW.client_id
      AND public.normalize_phone_number(r.phone_number) = v_number
      AND r.id <> NEW.id
    ORDER BY r.id
      FOR SHARE;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  INSERT INTO public.recipient_preferences (recipient_id, channel, is_primary, language, opted_out, opted_out_at)
  SELECT DISTINCT ON (p.channel) NEW.id, p.channel, FALSE, NEW.preferred_language, TRUE, p.opted_out_at
    FROM public.recipients r
    JOIN public.recipient_preferences p ON p.recipient_id = r.id AND p.opted_out
   WHERE r.client_id = NEW.client_id
     AND public.normalize_phone_number(r.phone_number) = v_number
     AND r.id <> NEW.id
   ORDER BY p.channel, p.opted_out_at DESC NULLS LAST
  ON CONFLICT (recipient_id, channel) DO UPDATE
  SET opted_out = TRUE, opted_out_at = EXCLUDED.opted_out_at, updated_at = now()
  WHERE NOT recipient_preferences.opted_out;

  INSERT INTO public.recipient_channel_sessions (recipient_id, channel, last_inbound_at)
  SELECT NEW.id, session.channel, max(session.last_inbound_at)
    FROM public.recipients r
    JOIN public.recipient_channel_sessions session ON session.recipient_id = r.id
   WHERE r.client_id = NEW.client_id
     AND public.normalize_phone_number(r.phone_number) = v_number
     AND r.id <> NEW.id
   GROUP BY session.channel
  ON CONFLICT (recipient_id, channel) DO NOTHING;
  RETURN NULL;
END;
$function$;
REVOKE ALL ON FUNCTION public.recipients_copy_channel_state_trg() FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER trg_recipients_copy_channel_state
AFTER INSERT OR UPDATE OF phone_number ON public.recipients
FOR EACH ROW
EXECUTE FUNCTION public.recipients_copy_channel_state_trg();

DO $patch$
DECLARE
  v_definition TEXT;
  v_patch RECORD;
BEGIN
  FOR v_patch IN
    SELECT * FROM (VALUES
      ('public.set_recipient_opt_out(uuid,text,boolean)', 1,
       '  v_language := COALESCE(v_language, ''en'');',
       E'  v_language := COALESCE(v_language, ''en'');\n\n'
       '  PERFORM 1\n'
       '     FROM public.recipients target\n'
       '     JOIN public.recipients same_number\n'
       '       ON same_number.client_id = target.client_id\n'
       '      AND public.normalize_phone_number(same_number.phone_number) = public.normalize_phone_number(target.phone_number)\n'
       '    WHERE target.id = p_recipient_id\n'
       '    ORDER BY same_number.id\n'
       '      FOR NO KEY UPDATE OF same_number;'),
      ('public.set_recipient_opt_out(uuid,text,boolean)', 1,
       E'    updated_at = now();\nEND;',
       E'    updated_at = now();\n\n'
       '  -- The same number can have a client-wide row and one per sender.\n'
       '  INSERT INTO public.recipient_preferences (recipient_id, channel, is_primary, language, opted_out, opted_out_at)\n'
       '  SELECT same_number.id, lower(btrim(p_channel)), FALSE, v_language, COALESCE(p_opted_out, FALSE),\n'
       '         CASE WHEN COALESCE(p_opted_out, FALSE) THEN now() END\n'
       '    FROM public.recipients target\n'
       '    JOIN public.recipients same_number\n'
       '      ON same_number.client_id = target.client_id\n'
       '     AND public.normalize_phone_number(same_number.phone_number) = public.normalize_phone_number(target.phone_number)\n'
       '     AND same_number.id <> target.id\n'
       '   WHERE target.id = p_recipient_id\n'
       '  ON CONFLICT (recipient_id, channel) DO UPDATE\n'
       '  SET opted_out = EXCLUDED.opted_out, opted_out_at = EXCLUDED.opted_out_at, updated_at = now();\nEND;'),
      ('public.touch_recipient_channel_session(uuid,text,timestamptz)', 1,
       E'      updated_at = v_now;\nEND;',
       E'      updated_at = v_now;\n\n'
       '  -- The same number can have a client-wide row and one per sender.\n'
       '  INSERT INTO public.recipient_channel_sessions (recipient_id, channel, last_inbound_at, created_at, updated_at)\n'
       '  SELECT same_number.id, v_channel, v_inbound, v_now, v_now\n'
       '    FROM public.recipients target\n'
       '    JOIN public.recipients same_number\n'
       '      ON same_number.client_id = target.client_id\n'
       '     AND public.normalize_phone_number(same_number.phone_number) = public.normalize_phone_number(target.phone_number)\n'
       '     AND same_number.id <> target.id\n'
       '   WHERE target.id = p_recipient_id\n'
       '  ON CONFLICT (recipient_id, channel) DO UPDATE\n'
       '  SET last_inbound_at = GREATEST(\n'
       '        COALESCE(public.recipient_channel_sessions.last_inbound_at, ''-infinity''::timestamptz),\n'
       '        EXCLUDED.last_inbound_at\n'
       '      ),\n'
       '      updated_at = v_now;\nEND;'),
      -- Messages and searches by number reach every row for it. The oldest row keeps an open reply session.
      ('public.enqueue_comms_whatsapp(uuid,text,text,uuid,uuid,jsonb)', 1,
       'AND phone_number_normalized = v_recipient_norm',
       'AND public.normalize_phone_number(phone_number) = v_recipient_norm'),
      ('public.send_comms_reply_core_impl(uuid,uuid,jsonb,uuid)', 1,
       E'AND phone_number_normalized = v_recipient\n         ORDER BY created_at DESC\n',
       E'AND public.normalize_phone_number(phone_number) = v_recipient\n         ORDER BY created_at, id\n'),
      ('public.send_comms_reply_core_impl(uuid,uuid,jsonb,uuid)', 2,
       'AND r.phone_number_normalized = v_recipient',
       'AND public.normalize_phone_number(r.phone_number) = v_recipient'),
      ('public.ui_search_shipment_identifier_ids_v1(text[])', 1,
       'AND r.phone_number_normalized = nq.phone_normalized',
       'AND public.normalize_phone_number(r.phone_number) = nq.phone_normalized'),
      -- Client-wide intake that compares phone_number itself keeps to client-wide recipients.
      ('workflow_handlers.execute_logistics_customer_migration_v1(public.workflow_run_steps,public.workflow_runs,jsonb)', 1,
       'AND r.phone_number = v_phone_number',
       E'AND r.phone_number = v_phone_number\n              AND r.owner_sender_id IS NULL'),
      ('workflow_handlers.process_api_gateway_shipment_create_v1(public.outbound_calls,jsonb,public.api_gateway_requests,public.api_routes)', 1,
       E'    WHERE client_id = v_client\n      AND organization_id = v_org\n      AND (\n        phone_number = v_recipient_phone_e164',
       E'    WHERE client_id = v_client\n      AND organization_id = v_org\n      AND owner_sender_id IS NULL\n      AND (\n        phone_number = v_recipient_phone_e164')
    ) AS patches(signature, expected, before_text, after_text)
  LOOP
    v_definition := pg_get_functiondef(v_patch.signature::regprocedure);
    IF (length(v_definition) - length(replace(v_definition, v_patch.before_text, '')))
       <> v_patch.expected * length(v_patch.before_text) THEN
      RAISE EXCEPTION 'recipient phone lookup changed in %', v_patch.signature;
    END IF;
    EXECUTE replace(v_definition, v_patch.before_text, v_patch.after_text);
  END LOOP;
END;
$patch$;

-------------------------------------------------------------------------------
-- 3) Private validators for the recipient and cod objects.
-------------------------------------------------------------------------------

CREATE FUNCTION public.shipment_create_recipient_v1(p_recipient JSONB, p_organization_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_name TEXT;
  v_phone TEXT;
  v_digits TEXT;
  v_country TEXT;
  v_email TEXT;
BEGIN
  IF p_recipient IS NULL OR jsonb_typeof(p_recipient) = 'null' THEN
    RETURN NULL;
  END IF;
  IF jsonb_typeof(p_recipient) <> 'object' THEN
    RAISE EXCEPTION 'recipient_invalid' USING ERRCODE = '22023', HINT = 'recipient must be an object.';
  END IF;

  v_name := NULLIF(regexp_replace(btrim(COALESCE(p_recipient->>'name', '')), '\s+', ' ', 'g'), '');
  IF v_name IS NULL THEN
    RAISE EXCEPTION 'recipient_name_required' USING ERRCODE = '22023';
  END IF;
  IF length(v_name) > 120 THEN
    RAISE EXCEPTION 'recipient_name_too_long' USING ERRCODE = '22023', HINT = 'The limit is 120 characters.';
  END IF;

  v_phone := NULLIF(btrim(translate(
    COALESCE(p_recipient->>'phone', p_recipient->>'phone_number', ''),
    '٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹', '01234567890123456789'
  )), '');
  IF v_phone IS NULL THEN
    RAISE EXCEPTION 'recipient_phone_required' USING ERRCODE = '22023';
  END IF;
  SELECT regexp_replace(COALESCE(setting.value->>'e164_prefix', ''), '\D', '', 'g')
    INTO v_country
    FROM public.resolve_settings_row_from_policy_context_v1(
      'tenant_phone_country_code', jsonb_build_object('organization_id', p_organization_id)
    ) AS setting;
  v_country := COALESCE(v_country, '');
  v_digits := regexp_replace(v_phone, '\D', '', 'g');
  -- The shared normaliser would read a bare local number as another country's; ask for a clear form instead.
  IF v_phone !~ '^\+?[0-9 ().-]+$'
     OR NOT (left(v_phone, 1) = '+' OR left(v_digits, 1) = '0'
             OR (v_country <> '' AND left(v_digits, length(v_country)) = v_country)) THEN
    v_phone := NULL;
  ELSE
    v_phone := public.normalize_phone_number_e164_v1(v_phone, v_country);
  END IF;
  IF v_phone IS NULL THEN
    RAISE EXCEPTION 'recipient_phone_invalid'
      USING ERRCODE = '22023', HINT = 'Use a local number that starts with 0 or an international number that starts with +.';
  END IF;

  v_email := NULLIF(btrim(COALESCE(p_recipient->>'email', '')), '');
  IF v_email IS NOT NULL AND (length(v_email) > 254 OR v_email !~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$') THEN
    RAISE EXCEPTION 'recipient_email_invalid' USING ERRCODE = '22023';
  END IF;

  RETURN jsonb_strip_nulls(jsonb_build_object('name', v_name, 'phone', v_phone, 'email', v_email));
END;
$function$;

CREATE FUNCTION public.shipment_create_currency_v1(p_organization_id UUID)
RETURNS TEXT
LANGUAGE sql
STABLE
SET search_path TO public, extensions, pg_temp
AS $function$
  SELECT upper(btrim(setting.value->>'iso_code'))
    FROM public.resolve_settings_row_from_policy_context_v1(
      'tenant_currency', jsonb_build_object('organization_id', p_organization_id)
    ) AS setting
   WHERE upper(btrim(setting.value->>'iso_code')) ~ '^[A-Z]{3}$'
   LIMIT 1;
$function$;

CREATE FUNCTION public.shipment_create_cod_v1(p_cod JSONB, p_organization_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_amount_text TEXT;
  v_amount NUMERIC;
  v_currency TEXT;
  v_tenant_currency TEXT;
BEGIN
  IF p_cod IS NULL OR jsonb_typeof(p_cod) = 'null' THEN
    RETURN NULL;
  END IF;
  IF jsonb_typeof(p_cod) <> 'object' THEN
    RAISE EXCEPTION 'cod_invalid' USING ERRCODE = '22023', HINT = 'cod must be an object.';
  END IF;

  v_tenant_currency := public.shipment_create_currency_v1(p_organization_id);
  v_currency := COALESCE(NULLIF(upper(btrim(COALESCE(p_cod->>'currency', ''))), ''), v_tenant_currency);
  IF v_currency IS NULL OR v_currency !~ '^[A-Z]{3}$'
     OR v_currency <> COALESCE(v_tenant_currency, v_currency) THEN
    RAISE EXCEPTION 'cod_currency_invalid'
      USING ERRCODE = '22023', HINT = 'Cash on delivery uses the organization currency.';
  END IF;

  v_amount_text := btrim(COALESCE(p_cod->>'amount', ''));
  IF v_amount_text !~ '^[0-9]{1,12}(\.[0-9]{1,6})?$' THEN
    RAISE EXCEPTION 'cod_amount_invalid' USING ERRCODE = '22023';
  END IF;
  v_amount := trim_scale(v_amount_text::NUMERIC);
  IF v_amount <= 0
     OR scale(v_amount) > (CASE WHEN v_currency IN ('BHD', 'IQD', 'JOD', 'KWD', 'LYD', 'OMR', 'TND') THEN 3 ELSE 2 END) THEN
    RAISE EXCEPTION 'cod_amount_invalid'
      USING ERRCODE = '22023', HINT = 'Enter an amount above zero in the currency''s smallest unit.';
  END IF;
  IF v_amount > 100000 THEN
    RAISE EXCEPTION 'cod_amount_too_large' USING ERRCODE = '22023', HINT = 'The limit is 100000.';
  END IF;

  RETURN jsonb_build_object('amount', v_amount, 'currency', v_currency);
END;
$function$;

REVOKE ALL ON FUNCTION public.shipment_create_recipient_v1(JSONB, UUID) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.shipment_create_currency_v1(UUID) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.shipment_create_cod_v1(JSONB, UUID) FROM PUBLIC, anon, authenticated, service_role;

-------------------------------------------------------------------------------
-- 4) Create handler: per-sender recipients, and no reuse when the caller may only create.
-------------------------------------------------------------------------------

DO $patch$
DECLARE
  v_definition TEXT := pg_get_functiondef(
    'workflow_handlers.execute_shipment_create_v1(public.workflow_run_steps,public.workflow_runs,jsonb)'::regprocedure
  );
  v_patch RECORD;
BEGIN
  FOR v_patch IN
    SELECT * FROM (VALUES
      (1,
       '    v_recipient_id UUID := COALESCE(',
       E'    -- Set by ui_create_shipment_v1 and the shipment import, never from a provider payload.\n'
       '    v_reject_existing BOOLEAN := COALESCE(v_ctx#>>''{create_rules,reject_existing}'', '''') = ''true'';\n'
       '    v_owner_sender UUID := CASE\n'
       '      WHEN v_ctx#>>''{create_rules,recipient_owner}'' = ''sender'' THEN v_sender\n'
       '    END;\n'
       '    v_recipient_id UUID := COALESCE('),
      (1,
       E'      SELECT r.id\n        INTO v_recipient_id\n        FROM public.recipients r\n       WHERE r.client_id = v_client\n         AND r.phone_number_normalized = v_recipient_phone_normalized\n       ORDER BY',
       E'      -- A sender''s own entry is reused only when it says the same thing.\n'
       '      SELECT r.id\n        INTO v_recipient_id\n        FROM public.recipients r\n       WHERE r.client_id = v_client\n         AND public.normalize_phone_number(r.phone_number) = v_recipient_phone_normalized\n'
       '         AND r.owner_sender_id IS NOT DISTINCT FROM v_owner_sender\n'
       '         AND (v_owner_sender IS NULL OR (\n'
       '           r.name = v_recipient_name AND r.email IS NOT DISTINCT FROM v_recipient_email\n'
       '         ))\n       ORDER BY'),
      (1,
       E'        external_id,\n        name,\n        phone_number,\n        phone_validation_status,\n        email\n      )',
       E'        external_id,\n        name,\n        phone_number,\n        phone_validation_status,\n        email,\n        owner_sender_id\n      )'),
      (1,
       E'        ''pending'',\n        v_recipient_email\n      )',
       E'        ''pending'',\n        v_recipient_email,\n        v_owner_sender\n      )'),
      (1,
       E'    UPDATE public.shipments\n       SET recipient_id = COALESCE(',
       E'    IF v_reject_existing AND v_operation IN (''reused'', ''reused_client_reference'') THEN\n'
       '      RAISE EXCEPTION ''client_reference_in_use'' USING ERRCODE = ''23505'';\n'
       '    END IF;\n\n'
       '    UPDATE public.shipments\n       SET recipient_id = COALESCE(')
    ) AS patches(expected, before_text, after_text)
  LOOP
    IF (length(v_definition) - length(replace(v_definition, v_patch.before_text, '')))
       <> v_patch.expected * length(v_patch.before_text) THEN
      RAISE EXCEPTION 'Shipment create handler boundary changed: %', left(v_patch.before_text, 80);
    END IF;
    v_definition := replace(v_definition, v_patch.before_text, v_patch.after_text);
  END LOOP;
  EXECUTE v_definition;
END;
$patch$;

-------------------------------------------------------------------------------
-- 5) Create RPC: either capability, recipient and cod objects.
-------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.ui_create_shipment_v1(p_client_id uuid DEFAULT NULL::uuid, p_sender_id uuid DEFAULT NULL::uuid, p_service_type text DEFAULT NULL::text, p_tracking_number text DEFAULT NULL::text, p_client_reference_number text DEFAULT NULL::text, p_carrier_reference_number text DEFAULT NULL::text, p_status text DEFAULT NULL::text, p_metadata jsonb DEFAULT '{}'::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
 SET row_security TO 'on'
AS $function$
DECLARE
  v_scope_type TEXT := public.current_user_scope_type();
  v_scope_id UUID := public.current_user_scope_id();
  v_org_id UUID := public.current_user_org_id();
  v_template_id UUID;
  v_client_id UUID := p_client_id;
  v_sender_id UUID := p_sender_id;
  v_sender_client_id UUID;
  v_sender_status TEXT;
  v_sender_org_id UUID;
  v_service_type TEXT := COALESCE(NULLIF(btrim(COALESCE(p_service_type, '')), ''), 'delivery');
  v_status TEXT := COALESCE(NULLIF(btrim(COALESCE(p_status, '')), ''), 'pending');
  v_tracking_number TEXT := NULLIF(btrim(COALESCE(p_tracking_number, '')), '');
  v_client_reference_number TEXT := NULLIF(btrim(COALESCE(p_client_reference_number, '')), '');
  v_carrier_reference_number TEXT := NULLIF(btrim(COALESCE(p_carrier_reference_number, '')), '');
  v_metadata JSONB := CASE
    WHEN jsonb_typeof(COALESCE(p_metadata, '{}'::jsonb)) = 'object' THEN COALESCE(p_metadata, '{}'::jsonb)
    ELSE '{}'::jsonb
  END;
  v_correlation_id UUID := gen_random_uuid();
  v_run_id UUID;
  v_context JSONB;
  v_run_context JSONB := '{}'::jsonb;
  v_progress JSONB;
  v_create_result JSONB := '{}'::jsonb;
  v_shipment_id UUID;
  v_attempt INT;
  v_workflow_status TEXT;
  v_operation TEXT;
  v_destination_address JSONB := v_metadata->'destination_address';
  v_create_only BOOLEAN := FALSE;
  v_client_status TEXT;
  v_recipient JSONB := v_metadata->'recipient';
  v_cod JSONB := v_metadata->'cod';
  v_existing_id UUID;
  v_existing_tracking TEXT;
  v_existing_sender_id UUID;
  v_offering_id UUID;
  v_recipient_id UUID;
  v_dry_run BOOLEAN := lower(COALESCE(v_metadata#>>'{ui,dry_run}', 'false')) IN ('true', 't', '1', 'yes', 'on');
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'ui_create_shipment_v1 requires authenticated user';
  END IF;

  -- shipments.create is the narrow permission: own scope, new shipments only. Without either key
  -- the original shipments.write denial is raised.
  v_create_only := NOT public.request_role_is_service_v1()
    AND NOT public.user_has_capability_v1('shipments.write', v_scope_type, v_scope_id)
    AND public.user_has_capability_v1('shipments.create', v_scope_type, v_scope_id);
  IF NOT v_create_only THEN
    PERFORM public.assert_capability_v1('shipments.write', v_scope_type, v_scope_id);
  END IF;

  IF v_org_id IS NULL THEN
    RAISE EXCEPTION 'ui_create_shipment_v1 requires organization context';
  END IF;

  IF v_create_only THEN
    IF COALESCE(v_scope_type, '') NOT IN ('client', 'sender') OR v_scope_id IS NULL THEN
      RAISE EXCEPTION 'shipment_create_scope_required'
        USING ERRCODE = '42501', HINT = 'Creating shipments with this permission needs a client or sender account.';
    END IF;
    IF v_tracking_number IS NOT NULL OR v_carrier_reference_number IS NOT NULL THEN
      RAISE EXCEPTION 'shipment_create_identifier_not_allowed'
        USING ERRCODE = '22023', HINT = 'Tracking and carrier numbers are assigned by the system.';
    END IF;
    IF v_metadata ?| ARRAY['recipient_id', 'cod_amount', 'cod_currency'] THEN
      RAISE EXCEPTION 'shipment_create_field_not_allowed'
        USING ERRCODE = '22023', HINT = 'Send recipient and cod objects instead.';
    END IF;
    IF length(v_client_reference_number) > 120 OR length(v_metadata::TEXT) > 16384 THEN
      RAISE EXCEPTION 'shipment_create_input_too_long' USING ERRCODE = '22023';
    END IF;
    IF v_destination_address IS NULL OR jsonb_typeof(v_destination_address) = 'null' THEN
      RAISE EXCEPTION 'destination_address_required' USING ERRCODE = '22023';
    END IF;
    IF v_recipient IS NULL OR jsonb_typeof(v_recipient) = 'null' THEN
      RAISE EXCEPTION 'recipient_required' USING ERRCODE = '22023';
    END IF;
    v_status := 'pending';
    -- Only the fields this path understands are stored on the shipment.
    v_metadata := jsonb_strip_nulls(jsonb_build_object(
      'service_offering_id', v_metadata->'service_offering_id',
      'destination_address', v_destination_address,
      'ui', CASE WHEN v_metadata#>'{ui,dry_run}' IS NOT NULL
        THEN jsonb_build_object('dry_run', v_metadata#>'{ui,dry_run}') END
    ));
    v_dry_run := lower(COALESCE(v_metadata#>>'{ui,dry_run}', 'false')) IN ('true', 't', '1', 'yes', 'on');
  END IF;

  -- Contact and payment inputs go to the workflow, never into stored shipment metadata.
  v_metadata := v_metadata - 'recipient' - 'cod';

  IF v_scope_type = 'client' AND v_scope_id IS NOT NULL THEN
    IF v_client_id IS NOT NULL AND v_client_id <> v_scope_id THEN
      RAISE EXCEPTION 'ui_create_shipment_v1 client scope cannot create for another client';
    END IF;
    v_client_id := v_scope_id;
  END IF;

  IF v_scope_type = 'sender' AND v_scope_id IS NOT NULL THEN
    IF v_sender_id IS NOT NULL AND v_sender_id <> v_scope_id THEN
      RAISE EXCEPTION 'ui_create_shipment_v1 sender scope cannot create for another sender';
    END IF;
    v_sender_id := v_scope_id;
  END IF;

  IF v_sender_id IS NOT NULL THEN
    SELECT s.client_id, c.organization_id, s.status
      INTO v_sender_client_id, v_sender_org_id, v_sender_status
      FROM public.senders s
      JOIN public.clients c ON c.id = s.client_id
     WHERE s.id = v_sender_id
     LIMIT 1;

    IF v_sender_client_id IS NULL THEN
      RAISE EXCEPTION 'ui_create_shipment_v1 sender not found';
    END IF;
    IF v_sender_org_id IS DISTINCT FROM v_org_id THEN
      RAISE EXCEPTION 'ui_create_shipment_v1 sender is outside the current organization';
    END IF;
    IF v_sender_status IS DISTINCT FROM 'active' THEN
      RAISE EXCEPTION 'ui_create_shipment_v1 sender is inactive'
        USING ERRCODE = '42501';
    END IF;
    IF v_client_id IS NULL THEN
      v_client_id := v_sender_client_id;
    ELSIF v_client_id <> v_sender_client_id THEN
      RAISE EXCEPTION 'ui_create_shipment_v1 sender must belong to the selected client';
    END IF;
  END IF;

  IF v_client_id IS NULL THEN
    RAISE EXCEPTION 'ui_create_shipment_v1 requires client_id';
  END IF;

  SELECT c.status
    INTO v_client_status
    FROM public.clients c
   WHERE c.id = v_client_id
     AND c.organization_id = v_org_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'ui_create_shipment_v1 client is outside the current organization';
  END IF;
  IF v_create_only AND v_client_status IS DISTINCT FROM 'active' THEN
    RAISE EXCEPTION 'ui_create_shipment_v1 client is inactive' USING ERRCODE = '42501';
  END IF;

  v_recipient := public.shipment_create_recipient_v1(v_recipient, v_org_id);
  v_cod := public.shipment_create_cod_v1(v_cod, v_org_id);

  SELECT id
    INTO v_template_id
    FROM public.workflow_templates
   WHERE name = 'shipment_manual_create_v1'
   LIMIT 1;

  IF v_template_id IS NULL THEN
    RAISE EXCEPTION 'ui_create_shipment_v1 workflow template shipment_manual_create_v1 not found';
  END IF;

  PERFORM set_config('request.correlation_id', v_correlation_id::text, true);

  v_context := jsonb_strip_nulls(
    jsonb_build_object(
      'trigger_source', 'manual',
      'correlation_id', v_correlation_id,
      'organization_id', v_org_id,
      'client_id', v_client_id,
      'sender_id', v_sender_id,
      'requested_by', auth.uid(),
      'service_type', v_service_type,
      'initial_status', v_status,
      'planned_tracking_number', v_tracking_number,
      'client_reference_number', v_client_reference_number,
      'carrier_reference_number', v_carrier_reference_number,
      'payload', jsonb_build_object(
        'resource', jsonb_strip_nulls(
          jsonb_build_object(
            'type', 'shipment',
            'service_type', v_service_type,
            'tracking_number', v_tracking_number,
            'client_reference_number', v_client_reference_number,
            'carrier_reference_number', v_carrier_reference_number,
            'status', v_status,
            'metadata', jsonb_strip_nulls(
              v_metadata
              || jsonb_build_object(
                'source', 'ui.manual_create',
                'requested_by', auth.uid(),
                'correlation_id', v_correlation_id
              )
            )
          )
        )
      ),
      'ui', jsonb_build_object(
        'source', 'shipment_manual_create',
        'workflow_template_id', v_template_id
      )
    )
  );

  IF v_destination_address IS NOT NULL THEN
    IF jsonb_typeof(v_destination_address) IS DISTINCT FROM 'object'
       OR v_destination_address = '{}'::jsonb THEN
      RAISE EXCEPTION 'destination_address must be a nonempty object' USING ERRCODE = '22023';
    END IF;
    IF NULLIF(btrim(v_destination_address->>'line1'), '') IS NULL
       OR NULLIF(btrim(v_destination_address->>'city'), '') IS NULL THEN
      RAISE EXCEPTION 'destination_address requires line1 and city' USING ERRCODE = '22023';
    END IF;
    PERFORM public.address_coordinates_from_payload_v1(v_destination_address);
    PERFORM public.address_sa_short_code_from_payload_v1(v_destination_address);
    v_context := v_context || jsonb_build_object('destination_address', v_destination_address);
  END IF;

  v_offering_id := NULLIF(btrim(v_metadata->>'service_offering_id'), '')::UUID;
  v_recipient_id := NULLIF(btrim(v_metadata->>'recipient_id'), '')::UUID;

  IF v_offering_id IS NOT NULL THEN
    PERFORM public.resolve_service_offering_context_v1(v_org_id, v_offering_id);
  END IF;

  IF v_recipient_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.recipients r
    WHERE r.id = v_recipient_id AND r.organization_id = v_org_id AND r.client_id = v_client_id
  ) THEN
    RAISE EXCEPTION 'ui_create_shipment_v1 recipient is outside the selected client' USING ERRCODE = '42501';
  END IF;

  IF v_recipient_id IS NOT NULL AND v_recipient IS NOT NULL THEN
    RAISE EXCEPTION 'recipient_ambiguous'
      USING ERRCODE = '22023', HINT = 'Send either recipient or recipient_id.';
  END IF;

  -- A create-only caller never touches an existing shipment. The lock makes a double submit see the first one.
  IF v_create_only AND v_client_reference_number IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtextextended(
      'shipment_create_reference:' || v_client_id::TEXT || ':' || upper(v_client_reference_number), 0));
    SELECT found.shipment_id, s.tracking_number, s.sender_id
      INTO v_existing_id, v_existing_tracking, v_existing_sender_id
      FROM public.find_shipment_by_client_reference_v1(v_client_id, v_client_reference_number) AS found
      JOIN public.shipments s ON s.id = found.shipment_id AND s.client_id = v_client_id
     LIMIT 1;
    IF v_existing_id IS NOT NULL THEN
      IF v_existing_sender_id IS DISTINCT FROM v_sender_id THEN
        RAISE EXCEPTION 'client_reference_in_use'
          USING ERRCODE = '23505', HINT = 'Use a different reference number.';
      END IF;
      RETURN jsonb_build_object(
        'status', 'shipment_exists',
        'operation', 'reused_client_reference',
        'shipment_id', v_existing_id,
        'tracking_number', v_existing_tracking,
        'client_reference_number', v_client_reference_number
      );
    END IF;
  END IF;

  IF v_dry_run THEN
    RETURN jsonb_strip_nulls(jsonb_build_object(
      'status', 'shipment_create_preview',
      'dry_run', TRUE,
      'workflow_template_id', v_template_id,
      'correlation_id', v_correlation_id,
      'organization_id', v_org_id,
      'client_id', v_client_id,
      'sender_id', v_sender_id,
      'recipient_id', v_recipient_id,
      'service_type', v_service_type,
      'service_offering_id', v_offering_id,
      'client_reference_number', v_client_reference_number,
      'carrier_reference_number', v_carrier_reference_number,
      'tracking_number', v_tracking_number,
      'tracking_will_be_reserved', v_tracking_number IS NULL,
      'recipient', v_recipient,
      'cod', v_cod,
      'metadata', v_metadata
    ));
  END IF;

  v_context := jsonb_strip_nulls(v_context || jsonb_build_object(
    'recipient_id', v_recipient_id,
    'shipment', NULLIF(jsonb_strip_nulls(jsonb_build_object(
      'cod_amount', COALESCE(v_cod->'amount', v_metadata->'cod_amount'),
      'cod_currency', COALESCE(v_cod->'currency', v_metadata->'cod_currency')
    )), '{}'::jsonb),
    'recipient', v_recipient,
    'create_rules', NULLIF(jsonb_strip_nulls(jsonb_build_object(
      'reject_existing', CASE WHEN v_create_only THEN TRUE END,
      'recipient_owner', CASE WHEN v_recipient IS NOT NULL AND v_sender_id IS NOT NULL THEN 'sender' END
    )), '{}'::jsonb)
  ));

  v_run_id := public.start_workflow_run(v_template_id, v_context);

  UPDATE public.workflow_runs
     SET triggered_by_request_id = COALESCE(triggered_by_request_id, v_correlation_id),
         updated_at = now()
   WHERE id = v_run_id;

  FOR v_attempt IN 1..6 LOOP
    SELECT public.progress_workflow_run(v_run_id) INTO v_progress;

    SELECT workflow_status, context
      INTO v_workflow_status, v_run_context
      FROM public.workflow_runs
     WHERE id = v_run_id;

    EXIT WHEN v_workflow_status IN ('completed', 'failed', 'waiting', 'blocked');
  END LOOP;

  SELECT step.operation_result
    INTO v_create_result
    FROM public.workflow_run_steps step
   WHERE step.workflow_run_id = v_run_id
     AND step.handler_key = 'shipment_create'
   ORDER BY step.sequence_order
   LIMIT 1;

  BEGIN
    v_shipment_id := COALESCE(
      NULLIF(v_run_context#>>'{shipment,id}', '')::UUID,
      NULLIF(v_run_context#>>'{workflow,context_patch,shipment,id}', '')::UUID,
      NULLIF(v_create_result->>'shipment_id', '')::UUID,
      NULLIF(v_run_context->>'planned_shipment_id', '')::UUID
    );
  EXCEPTION
    WHEN others THEN
      v_shipment_id := NULL;
  END;

  IF v_shipment_id IS NULL AND v_client_id IS NOT NULL AND NOT v_create_only THEN
    SELECT resolved.shipment_id, resolved.operation
      INTO v_shipment_id, v_operation
      FROM public.resolve_shipment_create_duplicate_v1(
        v_client_id,
        COALESCE(NULLIF(v_run_context#>>'{shipment,tracking_number}', ''), v_tracking_number),
        v_client_reference_number
      ) AS resolved
     LIMIT 1;
  END IF;

  -- Workflow runs are readable across the organization, so the contact details leave the run once used.
  IF v_recipient IS NOT NULL AND v_create_result->>'shipment_id' IS NOT NULL THEN
    UPDATE public.workflow_runs SET context = context - 'recipient' WHERE id = v_run_id;
  END IF;

  v_operation := COALESCE(
    v_create_result->>'operation',
    v_operation,
    CASE WHEN v_shipment_id IS NOT NULL THEN 'inserted' ELSE NULL END
  );

  RETURN jsonb_strip_nulls(
    jsonb_build_object(
      'status', CASE
        WHEN v_workflow_status = 'completed' AND v_shipment_id IS NOT NULL THEN 'shipment_created'
        ELSE COALESCE(v_workflow_status, 'workflow_started')
      END,
      'workflow_template_id', v_template_id,
      'workflow_run_id', v_run_id,
      'workflow_status', v_workflow_status,
      'correlation_id', v_correlation_id,
      'shipment_id', v_shipment_id,
      'tracking_number', COALESCE(
        NULLIF(v_run_context#>>'{shipment,tracking_number}', ''),
        NULLIF(v_create_result->>'tracking_number', ''),
        v_tracking_number
      ),
      'operation', v_operation,
      'destination_address_capture', CASE
        WHEN v_destination_address IS NULL OR v_workflow_status IN ('failed', 'blocked', 'cancelled') THEN NULL
        ELSE public.shipment_destination_capture_result_v1(v_shipment_id, v_destination_address, v_workflow_status = 'completed')
      END
    )
  );
END;
$function$;

-------------------------------------------------------------------------------
-- 6) What the create page needs: available services and the organization's money and phone defaults.
--    The service directory itself needs agreements.read, which would also show prices and branches.
-------------------------------------------------------------------------------

CREATE FUNCTION public.shipment_create_options_v1()
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
SET row_security = on
AS $function$
DECLARE
  v_scope_type TEXT := public.current_user_scope_type();
  v_scope_id UUID := public.current_user_scope_id();
  v_org_id UUID := public.current_user_org_id();
BEGIN
  IF NOT public.user_has_capability_v1('shipments.write', v_scope_type, v_scope_id) THEN
    PERFORM public.assert_capability_v1('shipments.create', v_scope_type, v_scope_id);
  END IF;
  IF v_org_id IS NULL THEN
    RAISE EXCEPTION 'shipment_create_options_v1 requires organization context' USING ERRCODE = '42501';
  END IF;

  RETURN jsonb_build_object(
    'service_offerings', (
      SELECT COALESCE(jsonb_agg(jsonb_build_object(
               'id', offering.id,
               'display_name', offering.display_name,
               'service_level_key', offering.service_level_key,
               'service_level_name', offering.service_level_name
             ) ORDER BY offering.priority DESC, offering.display_name, offering.id), '[]'::jsonb)
        FROM (
          SELECT directory.id, directory.display_name, directory.service_level_key,
                 directory.service_level_name, directory.priority
            FROM public.service_offering_directory directory
           WHERE directory.organization_id = v_org_id
             AND directory.is_available IS TRUE
           ORDER BY directory.priority DESC, directory.display_name, directory.id
           LIMIT 200
        ) AS offering
    ),
    'cod', jsonb_build_object('currency', public.shipment_create_currency_v1(v_org_id), 'max_amount', 100000),
    'phone_prefix', (
      SELECT setting.value->>'e164_prefix'
        FROM public.resolve_settings_row_from_policy_context_v1(
          'tenant_phone_country_code', jsonb_build_object('organization_id', v_org_id)
        ) AS setting
       LIMIT 1
    )
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.shipment_create_options_v1() FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.shipment_create_options_v1() TO authenticated;

CREATE FUNCTION api.shipment_create_options_v1()
RETURNS JSONB
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path TO public, extensions, pg_temp
AS $function$
  SELECT public.shipment_create_options_v1();
$function$;

REVOKE ALL ON FUNCTION api.shipment_create_options_v1() FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION api.shipment_create_options_v1() TO authenticated;

COMMENT ON FUNCTION public.shipment_create_options_v1()
  IS 'Create-page options for a caller holding shipments.create or shipments.write: available service offerings of the caller''s organization (id and names only), cod currency and limit, and phone prefix.';
COMMENT ON FUNCTION api.shipment_create_options_v1()
  IS 'API entry point for public.shipment_create_options_v1.';

-- Audit rows carry the partition name (shipments_p0), so the create readback never saw them.
DO $patch$
DECLARE
  v_definition TEXT := pg_get_functiondef('public.ui_shipment_create_readback_v1(uuid,uuid,uuid)'::regprocedure);
  v_before CONSTANT TEXT := 'AND a.table_name = ''shipments'' AND';
BEGIN
  IF position(v_before IN v_definition) = 0 THEN
    RAISE EXCEPTION 'Shipment create readback boundary changed';
  END IF;
  EXECUTE replace(v_definition, v_before, 'AND a.table_name ~ ''^shipments(_p[0-9]+)?$'' AND');
END;
$patch$;

COMMIT;
