-- Organization settings: own value, platform default, reset, one time zone, and invitation domains.
BEGIN;
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
SELECT plan(45);

CREATE TEMP TABLE ids AS SELECT
  gen_random_uuid() AS org_a, gen_random_uuid() AS org_b,
  gen_random_uuid() AS admin_a, gen_random_uuid() AS admin_b, gen_random_uuid() AS driver_a;
GRANT SELECT ON ids TO authenticated;

INSERT INTO public.organizations (id, name, slug)
SELECT org_a, 'Org settings A', 'org-settings-a-' || left(org_a::text, 8) FROM ids
UNION ALL SELECT org_b, 'Org settings B', 'org-settings-b-' || left(org_b::text, 8) FROM ids;
INSERT INTO public.users (id, organization_id, email, full_name, user_type, access_scope_type)
SELECT admin_a, org_a, 'admin-a-' || left(admin_a::text, 8) || '@example.com', 'Admin A', 'ops_admin', 'tenant' FROM ids
UNION ALL SELECT admin_b, org_b, 'admin-b-' || left(admin_b::text, 8) || '@example.com', 'Admin B', 'ops_admin', 'tenant' FROM ids
UNION ALL SELECT driver_a, org_a, 'driver-a-' || left(driver_a::text, 8) || '@example.com', 'Driver A', 'driver', 'tenant' FROM ids;

CREATE FUNCTION pg_temp.as_user(p_user uuid) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('request.jwt.claim.sub', p_user::text, true);
  PERFORM set_config('request.jwt.claims', json_build_object('role', 'authenticated', 'sub', p_user)::text, true);
END $$;
-- True where the caller sees this own value.
CREATE FUNCTION pg_temp.setting(p_category text) RETURNS jsonb LANGUAGE sql AS $$
  SELECT to_jsonb(r) FROM api.organization_settings_read_v1(ARRAY[p_category]) r
$$;

-- Grants
SELECT ok(has_function_privilege('authenticated', 'api.organization_settings_read_v1(text[])', 'EXECUTE'), 'signed-in users may call the read');
SELECT ok(NOT has_function_privilege('anon', 'api.organization_settings_read_v1(text[])', 'EXECUTE'), 'anonymous users may not read');
SELECT ok(has_function_privilege('authenticated', 'api.organization_settings_reset_v1(text,text)', 'EXECUTE'), 'signed-in users may call the reset');
SELECT ok(NOT has_function_privilege('anon', 'api.organization_settings_reset_v1(text,text)', 'EXECUTE'), 'anonymous users may not reset');
SELECT ok(NOT has_function_privilege('authenticated', 'public.assert_organization_email_allowed_v1(uuid,text,text)', 'EXECUTE'), 'the domain check does not answer users');
SELECT ok(NOT has_function_privilege('authenticated', 'api.assert_organization_email_allowed_v1(uuid,text,text)', 'EXECUTE'), 'nor through the api schema');
SELECT ok(has_function_privilege('service_role', 'api.assert_organization_email_allowed_v1(uuid,text,text)', 'EXECUTE'), 'the invite function may ask');

-- Start on the platform default
SELECT is((SELECT timezone FROM public.organizations WHERE id = (SELECT org_a FROM ids)),
  public.organization_timezone_v1(NULL), 'a new organization starts on the platform time zone');

SELECT pg_temp.as_user((SELECT admin_a FROM ids));
SET LOCAL ROLE authenticated;
SELECT is(pg_temp.setting('tenant_currency')->>'in_force', 'global', 'currency starts on the platform default');
SELECT is(pg_temp.setting('tenant_currency')->'own_value', 'null'::jsonb, 'no own currency yet');
SELECT is(pg_temp.setting('tenant_currency')->'can_change', 'true'::jsonb, 'an administrator may change it');
SELECT is((SELECT count(*) FROM api.organization_settings_read_v1() r WHERE NOT r.allowed_scopes ? 'tenant'), 0::bigint, 'platform-only settings are not listed');

-- Own value
SELECT is(api.ui_apply_settings_value_v1('tenant_currency', 'tenant', (SELECT org_a FROM ids), '{"iso_code":"AED"}', 'test')->>'ok', 'true', 'an administrator sets the currency');
SELECT is(pg_temp.setting('tenant_currency')->>'in_force', 'tenant', 'the own currency is in force');
SELECT is(pg_temp.setting('tenant_currency')->'value'->>'iso_code', 'AED', 'with the own value');
SELECT isnt(pg_temp.setting('tenant_currency')->'platform_value'->>'iso_code', 'AED', 'next to the platform default');
SELECT throws_ok(format($q$SELECT api.ui_apply_settings_value_v1('tenant_currency','tenant',%L,'{"iso_code":"ZZZ"}','test')$q$, (SELECT org_a FROM ids)),
  '22023', 'organization_setting:unknown_currency', 'an unknown currency is refused');
SELECT throws_ok(format($q$SELECT api.ui_apply_settings_value_v1('tenant_default_timezone','tenant',%L,'{"iana":"Mars/Base"}','test')$q$, (SELECT org_a FROM ids)),
  '22023', 'organization_setting:unknown_timezone', 'an unknown time zone is refused');
SELECT throws_ok(format($q$SELECT api.ui_apply_settings_value_v1('organization_business_profile','tenant',%L,'{"website":"javascript:alert(1)"}','test')$q$, (SELECT org_a FROM ids)),
  '22023', 'organization_setting:invalid_company_details', 'a website that is not https is refused');
SELECT throws_ok(format($q$SELECT api.ui_apply_settings_value_v1('organization_sign_in_policy','tenant',%L,'{"allowed_email_domains":["@Bad"]}','test')$q$, (SELECT org_a FROM ids)),
  '22023', 'organization_setting:invalid_email_domain', 'a malformed email domain is refused');
SELECT throws_ok(format($q$SELECT api.ui_apply_settings_value_v1('tenant_currency','tenant',%L,'{"iso_code":"AED"}','test')$q$, (SELECT org_b FROM ids)),
  '42501', NULL, 'another organization cannot be changed');

-- Other organization is untouched
RESET ROLE;
SELECT pg_temp.as_user((SELECT admin_b FROM ids));
SET LOCAL ROLE authenticated;
SELECT is(pg_temp.setting('tenant_currency')->'own_value', 'null'::jsonb, 'organization B does not see the value of A');
SELECT is(api.organization_settings_reset_v1('tenant_currency')->>'changed', 'false', 'resetting without an own value changes nothing');

-- A driver may not
RESET ROLE;
SELECT pg_temp.as_user((SELECT driver_a FROM ids));
SET LOCAL ROLE authenticated;
SELECT throws_ok($q$SELECT * FROM api.organization_settings_read_v1()$q$, '42501', NULL, 'a driver may not read organization settings');
SELECT throws_ok($q$SELECT api.organization_settings_reset_v1('tenant_currency')$q$, '42501', NULL, 'a driver may not reset them');

-- One time zone
RESET ROLE;
SELECT pg_temp.as_user((SELECT admin_a FROM ids));
SET LOCAL ROLE authenticated;
SELECT is(api.ui_apply_settings_value_v1('tenant_default_timezone', 'tenant', (SELECT org_a FROM ids), '{"iana":"Asia/Dubai"}', 'test')->>'ok', 'true', 'the setting changes the time zone');
RESET ROLE;
SELECT is((SELECT timezone FROM public.organizations WHERE id = (SELECT org_a FROM ids)), 'Asia/Dubai', 'and the organization row follows');
UPDATE public.organizations SET timezone = 'Asia/Kuwait' WHERE id = (SELECT org_a FROM ids);
SELECT is(public.organization_timezone_v1((SELECT org_a FROM ids)), 'Asia/Kuwait', 'a write to the organization row becomes the setting');
SELECT throws_ok(format($q$UPDATE public.organizations SET timezone = 'Mars/Base' WHERE id = %L$q$, (SELECT org_a FROM ids)),
  '22023', NULL, 'the organization row refuses an unknown time zone');
SELECT public.upsert_settings_value_v1('tenant_default_timezone', 'global', NULL, '{"iana":"Asia/Bahrain"}', 'test:organization_settings', 1, 'test');
SELECT is((SELECT timezone FROM public.organizations WHERE id = (SELECT org_b FROM ids)), 'Asia/Bahrain', 'a new platform default reaches organizations that follow it');
SELECT is((SELECT timezone FROM public.organizations WHERE id = (SELECT org_a FROM ids)), 'Asia/Kuwait', 'and leaves an own time zone alone');

-- Reset
SET LOCAL ROLE authenticated;
SELECT is(api.organization_settings_reset_v1('tenant_default_timezone', 'test')->>'changed', 'true', 'the time zone goes back to the default');
SELECT is(pg_temp.setting('tenant_default_timezone')->>'in_force', 'global', 'the platform default is in force again');
SELECT throws_ok($q$SELECT api.organization_settings_reset_v1('shipment_created_notification_policy')$q$, '42501', 'organization_setting:approval_required', 'a setting that needs approval cannot be reset directly');
SELECT is(public.user_has_capability_v1('access_policy.request', 'tenant', (SELECT org_a FROM ids)), TRUE, 'the administrator may ask for access changes');
SELECT throws_ok($q$SELECT api.organization_settings_reset_v1('access_control_policy')$q$, '42501', 'Organization settings change denied', 'but the access policy cannot be reset');
SELECT throws_ok($q$SELECT api.organization_settings_reset_v1('mobile_shell_policy')$q$, '42501', 'Organization settings change denied', 'nor can the driver app rollout');
RESET ROLE;
SELECT is((SELECT timezone FROM public.organizations WHERE id = (SELECT org_a FROM ids)), 'Asia/Bahrain', 'the organization row follows the reset');
SELECT is((SELECT count(*) FROM public.settings_versions WHERE category = 'tenant_default_timezone' AND scope_id = (SELECT org_a FROM ids) AND effective_until IS NULL), 0::bigint, 'the last own version is closed');
SELECT cmp_ok((SELECT count(*) FROM public.settings_versions WHERE category = 'tenant_default_timezone' AND scope_id = (SELECT org_a FROM ids)), '>=', 2::bigint, 'and the history is kept');
SET LOCAL ROLE authenticated;
SELECT is(api.ui_apply_settings_value_v1('tenant_default_timezone', 'tenant', (SELECT org_a FROM ids), '{"iana":"Asia/Dubai"}', 'test')->>'ok', 'true', 'an own value can be set again after a reset');

-- Invitation domains
SELECT is(api.ui_apply_settings_value_v1('organization_sign_in_policy', 'tenant', (SELECT org_a FROM ids), '{"allowed_email_domains":["example.org"]}', 'test')->>'ok', 'true', 'an administrator limits email domains');
RESET ROLE;
SELECT throws_ok(format($q$INSERT INTO public.users (id, organization_id, email, full_name, user_type, access_scope_type) VALUES (gen_random_uuid(), %L, 'x@example.com', 'X', 'dispatcher', 'tenant')$q$, (SELECT org_a FROM ids)),
  '42501', 'organization_sign_in:email_domain_not_allowed', 'staff from another domain cannot be added');
SELECT lives_ok(format($q$INSERT INTO public.users (id, organization_id, email, full_name, user_type, access_scope_type) VALUES (gen_random_uuid(), %L, 'X-%s@Example.org', 'X', 'dispatcher', 'tenant')$q$, (SELECT org_a FROM ids), left(gen_random_uuid()::text, 8)),
  'staff from a listed domain can');
SELECT lives_ok(format($q$UPDATE public.users SET full_name = 'Renamed' WHERE id = %L$q$, (SELECT admin_a FROM ids)),
  'people who already belong keep working');

SELECT * FROM finish();
ROLLBACK;
