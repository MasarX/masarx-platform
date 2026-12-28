-- Who writes an organization, and which organization the parts of three smaller records belong to.
--
--   1. organizations: only platform staff and the server functions write the table. An organization edits its name, time
--      zone, locale and branding through ui_update_organization_profile_v1, as Console does.
--      File imports of organizations follow the same rule.
--   2. driver_documents: the file belongs to the organization of the document, as on vehicle_documents.
--   3. address_versions: a direct insert needs addresses.write, as on addresses.
--   4. fieldops_user_roles: the person belongs to the organization of the row, as on driver_profiles.
--
-- Callers checked: no app, Edge Function or invoker function writes organizations, address_versions, driver_documents or
-- fieldops_user_roles directly. The functions that do are SECURITY DEFINER and keep their grants, so the prior release
-- keeps working.
--
-- Effective access:
--   organizations_update: platform staff with organizations.write, for direct writes and for the shared editor, which runs
--     as ui_rpc_executor. Table grants, column grants and the other policies do not change.
--   tabular_import_permission_v1(text, text, uuid): replaced from the live definition with one rule added. Imports of
--     organizations need platform staff or service_role, to prepare and to start. Its grants do not change.
--   address_versions_insert: the same organization rule, and addresses.write.
--   fieldops_user_roles_enforce_org_match_v1(): new trigger function, EXECUTE for its owner only.
--   driver_documents_enforce_org_match_v1(): replaced from the live definition with the file check added, grants unchanged.
BEGIN;
SET LOCAL lock_timeout = '10s';

ALTER POLICY organizations_update ON public.organizations
  USING (public.user_has_resource_capability_v1('organizations', 'write') AND public.is_platform_user())
  WITH CHECK (public.user_has_resource_capability_v1('organizations', 'write') AND public.is_platform_user());

CREATE OR REPLACE FUNCTION public.tabular_import_permission_v1(p_resource_key text, p_capability text, p_organization_id uuid)
 RETURNS TABLE(capability text, scope_type text, scope_id uuid)
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_create_only BOOLEAN := public.shipment_import_create_only_v1(p_resource_key);
BEGIN
  IF p_capability LIKE 'support.%'
     AND NOT public.request_role_is_service_v1()
     AND public.current_user_scope_type() IN ('client', 'sender') THEN
    RAISE EXCEPTION 'tabular import: support imports are for staff' USING ERRCODE = '42501';
  END IF;
  IF p_resource_key = 'organizations'
     AND NOT public.request_role_is_service_v1()
     AND public.is_platform_user() IS NOT TRUE THEN
    RAISE EXCEPTION 'tabular_import_prepare_v1 organizations cannot be imported here: only platform staff can import it'
      USING ERRCODE = '42501';
  END IF;
  RETURN QUERY SELECT
    CASE WHEN v_create_only AND p_capability = 'shipments.write' THEN 'shipments.create' ELSE p_capability END,
    CASE WHEN v_create_only THEN public.current_user_scope_type() ELSE 'tenant' END,
    CASE WHEN v_create_only THEN public.current_user_scope_id() ELSE p_organization_id END;
END;
$function$;

ALTER POLICY address_versions_insert ON public.address_versions
  WITH CHECK (
    public.user_has_resource_capability_v1('addresses', 'write')
    AND (
      public.is_platform_user()
      OR (public.current_user_scope_type() = 'tenant' AND organization_id = public.current_user_org_id())
    )
  );

CREATE OR REPLACE FUNCTION public.driver_documents_enforce_org_match_v1()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_user_org UUID;
  v_verified_org UUID;
BEGIN
  SELECT u.organization_id
    INTO v_user_org
    FROM public.users u
   WHERE u.id = NEW.user_id;

  IF v_user_org IS NULL THEN
    RAISE EXCEPTION 'driver_documents: user % not found', NEW.user_id
      USING ERRCODE = '23503';
  END IF;

  IF v_user_org IS DISTINCT FROM NEW.organization_id THEN
    RAISE EXCEPTION 'driver_documents: organization mismatch (doc org %, user org %)', NEW.organization_id, v_user_org
      USING ERRCODE = '23514';
  END IF;

  IF NEW.verified_by_user_id IS NOT NULL THEN
    SELECT u.organization_id
      INTO v_verified_org
      FROM public.users u
     WHERE u.id = NEW.verified_by_user_id;

    IF v_verified_org IS NULL THEN
      RAISE EXCEPTION 'driver_documents: verified_by_user % not found', NEW.verified_by_user_id
        USING ERRCODE = '23503';
    END IF;

    IF v_verified_org IS DISTINCT FROM NEW.organization_id THEN
      RAISE EXCEPTION 'driver_documents: organization mismatch (doc org %, verified_by org %)', NEW.organization_id, v_verified_org
        USING ERRCODE = '23514';
    END IF;
  END IF;

  -- A missing file and a file of another organization get the same answer.
  IF NEW.artifact_id IS NOT NULL
     AND (TG_OP = 'INSERT' OR NEW.artifact_id IS DISTINCT FROM OLD.artifact_id OR NEW.organization_id IS DISTINCT FROM OLD.organization_id)
     AND NOT EXISTS (
       SELECT 1 FROM public.artifacts a WHERE a.id = NEW.artifact_id AND a.organization_id = NEW.organization_id
     ) THEN
    RAISE EXCEPTION 'driver_documents: file not found in the organization of the document'
      USING ERRCODE = '23503';
  END IF;

  RETURN NEW;
END;
$function$;

CREATE FUNCTION public.fieldops_user_roles_enforce_org_match_v1()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
BEGIN
  -- An unknown person and a person of another organization get the same answer.
  IF NOT EXISTS (SELECT 1 FROM public.users u WHERE u.id = NEW.user_id AND u.organization_id = NEW.organization_id) THEN
    RAISE EXCEPTION 'fieldops_user_roles: person not found in the organization of the role'
      USING ERRCODE = '23503';
  END IF;
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public.fieldops_user_roles_enforce_org_match_v1() FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER trg_fieldops_user_roles_enforce_org_match
  BEFORE INSERT OR UPDATE OF organization_id, user_id ON public.fieldops_user_roles
  FOR EACH ROW EXECUTE FUNCTION public.fieldops_user_roles_enforce_org_match_v1();

COMMIT;
