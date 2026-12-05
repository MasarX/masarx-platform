-- pgTAP: resolve_settings_scope_context_v1 defaults tenant scope_id to org
SET search_path TO public, pgtap, extensions, pg_temp;
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(3);

CREATE FUNCTION pg_temp.run_checks()
RETURNS SETOF text
LANGUAGE plpgsql
AS $$
DECLARE
  v_org UUID := gen_random_uuid();
  v_user UUID := gen_random_uuid();
  v_client UUID := gen_random_uuid();
  v_sender UUID := gen_random_uuid();
  v_scope_type TEXT;
  v_scope_id UUID;
  v_org_id UUID;
BEGIN
  EXECUTE 'SET LOCAL ROLE postgres';

  PERFORM set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);

  INSERT INTO organizations (id, name, slug)
  VALUES (v_org, 'Scope Context Org', 'scope-context-org-' || left(v_org::text, 8));

  PERFORM set_config('app.organization_onboarding_source', '', true);

  INSERT INTO clients (id, organization_id, name, slug, status)
  VALUES (
    v_client,
    v_org,
    'Scope Context Client',
    'scope-context-client-' || left(v_client::text, 8),
    'active'
  );

  INSERT INTO senders (id, client_id, name, brand_name, auto_provisioned, status)
  VALUES (
    v_sender,
    v_client,
    'Scope Context Sender',
    'Scope Context Sender',
    TRUE,
    'active'
  );

  PERFORM bootstrap_tenant_onboarding_v1(
    v_org,
    'pgtap:settings-scope-context-fixture-bootstrap'
  );

  INSERT INTO users (id, organization_id, email, full_name, access_scope_type, access_scope_id)
  VALUES (
    v_user,
    v_org,
    'scope-context-' || left(v_user::text, 8) || '@example.com',
    'Scope Context User',
    'tenant',
    NULL
  );

  EXECUTE 'SET CONSTRAINTS ALL IMMEDIATE';

  PERFORM set_config('request.jwt.claim.sub', v_user::text, true);
  EXECUTE 'SET LOCAL ROLE authenticated';

  SELECT scope_type, scope_id, organization_id
    INTO v_scope_type, v_scope_id, v_org_id
    FROM public.resolve_settings_scope_context_v1('tenant', NULL)
    LIMIT 1;

  RETURN NEXT is(v_scope_type, 'tenant', 'tenant scope type preserved');
  RETURN NEXT is(v_scope_id, v_org, 'tenant scope_id defaults to org id');
  RETURN NEXT is(v_org_id, v_org, 'organization_id resolves from tenant scope');

  EXECUTE 'RESET ROLE';
END;
$$;

SELECT * FROM pg_temp.run_checks();

SELECT * FROM finish();
ROLLBACK;
