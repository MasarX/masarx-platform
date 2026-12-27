-- Within one organization, client and sender accounts read only their own geocoding rows, and no sorting rows.
--   geocoding_attempts, geocoding_alias_audit: the rule of geocodes. A client reads its own rows, a sender only those of
--     addresses it can see.
--   mis_sort_exceptions, zone_override_requests: work lists of the organization's staff, with staff notes. No Portal
--     screen reads them.
--
-- Effective access: roles, commands and grants of the four policies stay. Organization, platform and service accounts read
-- what they read before. The prior release keeps working: only Console screens read these rows.
BEGIN;
SET LOCAL lock_timeout = '10s';

ALTER POLICY geocoding_attempts_select_authenticated ON public.geocoding_attempts
  USING (
    organization_id = (SELECT public.current_user_org_id())
    AND (
      (SELECT public.current_user_scope_type()) IN ('tenant', 'platform')
      OR (
        client_id = (SELECT public.current_user_client_id())
        AND EXISTS (SELECT 1 FROM public.addresses a
                     WHERE a.id = geocoding_attempts.address_id AND a.client_id = geocoding_attempts.client_id)
      )
    )
  );

ALTER POLICY geocoding_alias_audit_org_select ON public.geocoding_alias_audit
  USING (
    organization_id = (SELECT public.current_user_org_id())
    AND (
      (SELECT public.current_user_scope_type()) IN ('tenant', 'platform')
      OR (
        client_id = (SELECT public.current_user_client_id())
        AND EXISTS (SELECT 1 FROM public.addresses a
                     WHERE a.id = geocoding_alias_audit.address_id AND a.client_id = geocoding_alias_audit.client_id)
      )
    )
  );

ALTER POLICY mis_sort_exceptions_org_select ON public.mis_sort_exceptions
  USING (
    organization_id = (SELECT public.current_user_org_id())
    AND (SELECT public.current_user_scope_type()) IN ('tenant', 'platform')
  );

ALTER POLICY zone_override_requests_authenticated_select ON public.zone_override_requests
  USING (
    (SELECT public.is_platform_user())
    OR (
      organization_id = (SELECT public.current_user_org_id())
      AND (SELECT public.current_user_scope_type()) = 'tenant'
    )
  );

COMMIT;
