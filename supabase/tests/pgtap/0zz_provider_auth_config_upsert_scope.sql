-- pgTAP: provider credential writes stay inside the organization that owns the credential.
SET search_path TO public, pgtap, extensions, pg_temp;

BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(12);

DO $$
DECLARE
  v_org_a UUID := '00000000-0000-0000-0000-00000000b701';
  v_org_b UUID := '00000000-0000-0000-0000-00000000b702';
  v_ops_a UUID := '00000000-0000-0000-0000-00000000b703';
  v_provider_a UUID := '00000000-0000-0000-0000-00000000b704';
  v_provider_b UUID := '00000000-0000-0000-0000-00000000b705';
  v_config_b UUID := '00000000-0000-0000-0000-00000000b706';
BEGIN
  EXECUTE 'SET LOCAL ROLE postgres';

  INSERT INTO public.organizations (id, name, slug)
  VALUES
    (v_org_a, 'Provider Upsert Scope A', 'provider-upsert-scope-a'),
    (v_org_b, 'Provider Upsert Scope B', 'provider-upsert-scope-b')
  ON CONFLICT (id) DO NOTHING;

  INSERT INTO public.users (id, organization_id, email, full_name, user_type, access_scope_type, access_scope_id)
  VALUES (
    v_ops_a,
    v_org_a,
    'provider-upsert-scope-a@example.com',
    'Provider Upsert Scope A Ops',
    'ops_admin',
    'tenant',
    NULL
  )
  ON CONFLICT (id) DO NOTHING;

  INSERT INTO public.providers (id, organization_id, name, provider_type)
  VALUES
    (v_provider_a, v_org_a, 'Provider Upsert Scope A', 'http'),
    (v_provider_b, v_org_b, 'Provider Upsert Scope B', 'http')
  ON CONFLICT (id) DO NOTHING;

  INSERT INTO public.provider_auth_configs (id, provider_id, auth_type, credentials)
  VALUES (v_config_b, v_provider_b, 'api_key', jsonb_build_object('key', 'tenant-b-secret'))
  ON CONFLICT (id) DO UPDATE
    SET provider_id = EXCLUDED.provider_id,
        auth_type = EXCLUDED.auth_type,
        credentials = EXCLUDED.credentials;

  PERFORM set_config('test.provider_upsert_scope_ops_a', v_ops_a::text, true);
  PERFORM set_config('test.provider_upsert_scope_provider_a', v_provider_a::text, true);
  PERFORM set_config('test.provider_upsert_scope_config_b', v_config_b::text, true);

  EXECUTE 'RESET ROLE';
END $$;

SELECT set_config('request.jwt.claim.sub', current_setting('test.provider_upsert_scope_ops_a'), true);
SET LOCAL ROLE authenticated;

SELECT throws_ok(
  $$ SELECT public.ui_upsert_provider_auth_config_v1(jsonb_build_object(
       'config_id', current_setting('test.provider_upsert_scope_config_b'),
       'provider_id', current_setting('test.provider_upsert_scope_provider_a'),
       'auth_type', 'api_key',
       'credentials', jsonb_build_object('key', 'attempted-cross-tenant-update')
     )) $$,
  '42501',
  NULL,
  'upsert rejects cross-tenant config_id with in-scope provider_id'
);

RESET ROLE;

SELECT is(
  (
    SELECT credentials->>'key'
      FROM public.provider_auth_configs
     WHERE id = current_setting('test.provider_upsert_scope_config_b')::uuid
  ),
  'tenant-b-secret',
  'cross-tenant provider_auth_configs row remains unchanged'
);

-- A Vault id, a platform provider or a narrower user scope does not reach credentials of another owner.
CREATE FUNCTION pg_temp.ownership_checks()
RETURNS SETOF text
LANGUAGE plpgsql
AS $test$
DECLARE
  v_org_a UUID := '00000000-0000-0000-0000-00000000b701';
  v_org_b UUID := '00000000-0000-0000-0000-00000000b702';
  v_ops_a UUID := '00000000-0000-0000-0000-00000000b703';
  v_provider_a UUID := '00000000-0000-0000-0000-00000000b704';
  v_config_b UUID := '00000000-0000-0000-0000-00000000b706';
  v_ops_b UUID := gen_random_uuid();
  v_manager_a UUID := gen_random_uuid();
  v_client_a UUID := gen_random_uuid();
  v_config_a UUID := gen_random_uuid();
  v_platform_provider UUID := gen_random_uuid();
  v_vault_a UUID;
  v_vault_b UUID;
  v_bound_b UUID;
  v_result JSONB;
BEGIN
  SET LOCAL ROLE postgres;
  INSERT INTO public.clients (id, organization_id, name, slug, status)
  VALUES (v_client_a, v_org_a, 'Upsert scope client', 'upsert-scope-' || left(v_client_a::text, 8), 'active');
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, access_scope_type, access_scope_id) VALUES
    (v_ops_b, v_org_b, v_ops_b || '@example.test', 'Upsert scope B', 'ops_admin', 'tenant', NULL),
    (v_manager_a, v_org_a, v_manager_a || '@example.test', 'Upsert scope client manager', 'account_manager', 'client', v_client_a);
  INSERT INTO public.providers (id, organization_id, name, provider_type)
  VALUES (v_platform_provider, '00000000-0000-0000-0000-000000000000', 'Upsert scope platform', 'http');
  INSERT INTO public.settings_category_registry (category, description)
  VALUES ('pgtap_upsert_scope', 'pgTAP provider account category') ON CONFLICT (category) DO NOTHING;
  v_vault_a := vault.create_secret('{"api_key":"value-a"}', 'upsert-scope-a-' || v_org_a);
  v_vault_b := vault.create_secret('{"api_key":"value-b"}', 'upsert-scope-b-' || v_org_b);
  UPDATE public.provider_auth_configs SET credentials = NULL, credentials_vault_id = v_vault_b WHERE id = v_config_b;
  INSERT INTO public.provider_auth_configs (id, provider_id, auth_type, credentials_vault_id)
  VALUES (v_config_a, v_provider_a, 'api_key', v_vault_a);

  PERFORM set_config('request.jwt.claim.sub', v_ops_a::text, true);
  SET LOCAL ROLE authenticated;
  RETURN NEXT throws_ok(format('SELECT api.ui_upsert_provider_auth_config_v1(%L::jsonb)', jsonb_build_object(
      'provider_id', v_provider_a, 'auth_type', 'api_key', 'credentials_vault_id', v_vault_b)),
    '42501', NULL, 'a tenant cannot attach the Vault secret of another tenant');
  RETURN NEXT throws_ok(format('SELECT api.ui_upsert_provider_auth_config_v1(%L::jsonb)', jsonb_build_object(
      'config_id', v_config_a, 'credentials_vault_id', v_vault_b, 'credentials', jsonb_build_object('api_key', 'taken'))),
    '42501', NULL, 'a tenant cannot replace the Vault secret of another tenant');
  RETURN NEXT throws_ok(format('SELECT api.ui_bind_provider_account_credential_v1(%L::jsonb)', jsonb_build_object(
      'provider_id', v_platform_provider, 'provider_account_category', 'pgtap_upsert_scope', 'company_id', 'a',
      'auth_type', 'api_key', 'credentials_vault_id', v_vault_b)),
    '42501', NULL, 'a tenant cannot bind the Vault secret of another tenant');
  RETURN NEXT lives_ok(format('SELECT api.ui_upsert_provider_auth_config_v1(%L::jsonb)', jsonb_build_object(
      'config_id', v_config_a, 'credentials_vault_id', v_vault_a, 'credentials', jsonb_build_object('api_key', 'rotated'))),
    'a tenant still rotates a credential by its own Vault id');
  RESET ROLE;
  SET LOCAL ROLE postgres;
  RETURN NEXT is((SELECT decrypted_secret::jsonb->>'api_key' FROM vault.decrypted_secrets WHERE id = v_vault_b),
    'value-b', 'the secret of the other tenant is unchanged');
  RESET ROLE;

  PERFORM set_config('request.jwt.claim.sub', v_manager_a::text, true);
  SET LOCAL ROLE authenticated;
  RETURN NEXT throws_ok(format('SELECT api.ui_upsert_provider_auth_config_v1(%L::jsonb)', jsonb_build_object(
      'config_id', v_config_a, 'credentials', jsonb_build_object('api_key', 'taken'))),
    '42501', NULL, 'a user of one client cannot replace an organization credential');
  RETURN NEXT throws_ok(format('SELECT api.ui_revoke_provider_auth_config_v1(%L::jsonb)', jsonb_build_object(
      'config_id', v_config_a, 'reason', 'client manager')),
    '42501', NULL, 'a user of one client cannot revoke an organization credential');
  RESET ROLE;

  PERFORM set_config('request.jwt.claim.sub', v_ops_b::text, true);
  SET LOCAL ROLE authenticated;
  v_result := api.ui_bind_provider_account_credential_v1(jsonb_build_object(
    'provider_id', v_platform_provider, 'provider_account_category', 'pgtap_upsert_scope', 'company_id', 'b',
    'auth_type', 'api_key', 'credentials', jsonb_build_object('api_key', 'bound-b')));
  v_bound_b := (v_result->>'auth_config_id')::uuid;
  RESET ROLE;
  PERFORM set_config('request.jwt.claim.sub', v_ops_a::text, true);
  SET LOCAL ROLE authenticated;
  RETURN NEXT throws_ok(format('SELECT api.ui_bind_provider_account_credential_v1(%L::jsonb)', jsonb_build_object(
      'provider_id', v_platform_provider, 'provider_account_category', 'pgtap_upsert_scope', 'company_id', 'a',
      'auth_type', 'api_key', 'auth_config_id', v_bound_b)),
    '42501', NULL, 'a tenant cannot bind a credential that another tenant stored under a platform provider');
  RESET ROLE;
  PERFORM set_config('request.jwt.claim.sub', v_ops_b::text, true);
  SET LOCAL ROLE authenticated;
  RETURN NEXT lives_ok(format('SELECT api.ui_bind_provider_account_credential_v1(%L::jsonb)', jsonb_build_object(
      'provider_id', v_platform_provider, 'provider_account_category', 'pgtap_upsert_scope', 'company_id', 'b',
      'auth_type', 'api_key', 'auth_config_id', v_bound_b)),
    'the tenant that stored it binds it again');
  RETURN NEXT lives_ok(format('SELECT api.ui_revoke_provider_auth_config_v1(%L::jsonb)', jsonb_build_object(
      'config_id', v_bound_b, 'reason', 'owner')),
    'the tenant that stored it revokes it');
  RESET ROLE;
END;
$test$;
SELECT * FROM pg_temp.ownership_checks();

SELECT * FROM finish();
ROLLBACK;
