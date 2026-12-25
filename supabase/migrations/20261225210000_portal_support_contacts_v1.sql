-- Support WhatsApp, phone and email for the Portal Support page. Set through the normal settings change and its
-- approval; nothing is stored here, so the Portal shows no contact until an organization adds one.
BEGIN;

SET LOCAL lock_timeout = '5s';

UPDATE public.schema_registry
   SET schema = jsonb_set(schema, '{properties,portal_contacts}', $schema${
         "type": "object",
         "additionalProperties": false,
         "properties": {
           "whatsapp": {"type": "string", "pattern": "^(\\+?[1-9][0-9 ()-]{7,24})?$"},
           "phone": {"type": "string", "pattern": "^(\\+?[0-9][0-9 ()-]{2,24})?$"},
           "email": {"type": "string", "maxLength": 254, "pattern": "^([^\\s@]+@[^\\s@]+\\.[^\\s@]+)?$"}
         }
       }$schema$::jsonb, true)
 WHERE category = 'support_policy'
   AND is_active;

CREATE OR REPLACE FUNCTION public.ui_support_contacts_v1()
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_scope_type TEXT := public.current_user_scope_type();
  v_scope_id UUID := public.current_user_scope_id();
  v_contacts JSONB;
BEGIN
  IF v_scope_type IS NULL THEN
    RAISE EXCEPTION 'ui_support_contacts_v1 requires a signed-in user' USING ERRCODE = '42501';
  END IF;
  -- The permission every sender, client and office role has to read what their screens are made of.
  IF NOT public.user_has_capability_v1('console_metadata.read') THEN
    RETURN '{}'::jsonb;
  END IF;
  IF v_scope_type = 'platform' THEN
    v_scope_type := 'tenant';
    v_scope_id := public.current_user_org_id();
  END IF;

  -- New clients and senders get their own copy of support_policy without contacts, so the closest scope that has
  -- a contact is used, not the closest scope that has a row.
  SELECT found.contacts
    INTO v_contacts
    FROM jsonb_array_elements(public.resolve_scope_path_v1(v_scope_type, v_scope_id)) WITH ORDINALITY AS path(entry, position)
    JOIN public.settings s
      ON s.category = 'support_policy'
     AND s.scope_type = path.entry->>'scope_type'
     AND s.scope_id IS NOT DISTINCT FROM (path.entry->>'scope_id')::uuid
    CROSS JOIN LATERAL (
      SELECT jsonb_strip_nulls(jsonb_build_object(
        'whatsapp', NULLIF(btrim(s.cached_value #>> '{portal_contacts,whatsapp}'), ''),
        'phone', NULLIF(btrim(s.cached_value #>> '{portal_contacts,phone}'), ''),
        'email', NULLIF(btrim(s.cached_value #>> '{portal_contacts,email}'), '')
      )) AS contacts
    ) found
   WHERE found.contacts <> '{}'::jsonb
   ORDER BY path.position
   LIMIT 1;

  RETURN COALESCE(v_contacts, '{}'::jsonb);
END;
$function$;

COMMENT ON FUNCTION public.ui_support_contacts_v1()
  IS 'Support WhatsApp, phone and email for the signed-in person: their sender, client, organization, then global. Returns nothing else from support_policy.';

REVOKE ALL ON FUNCTION public.ui_support_contacts_v1() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.ui_support_contacts_v1() TO authenticated;

CREATE OR REPLACE FUNCTION api.ui_support_contacts_v1()
RETURNS JSONB
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path TO public, extensions, pg_temp
AS $function$
  SELECT public.ui_support_contacts_v1();
$function$;

COMMENT ON FUNCTION api.ui_support_contacts_v1()
  IS 'api-schema wrapper exposing public.ui_support_contacts_v1 to browser clients.';

REVOKE ALL ON FUNCTION api.ui_support_contacts_v1() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION api.ui_support_contacts_v1() TO authenticated;

COMMIT;
