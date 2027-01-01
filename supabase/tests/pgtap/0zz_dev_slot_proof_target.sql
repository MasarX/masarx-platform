BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
SELECT plan(28);

-- Model enrollment without creating a login or requiring the image's migration owner.
CREATE ROLE masarx_dev_proof NOLOGIN NOINHERIT;
GRANT masarx_dev_proof TO postgres WITH INHERIT FALSE, SET TRUE;
CREATE SCHEMA masarx_dev_slot;
CREATE TABLE masarx_dev_slot.identity (slot_id uuid PRIMARY KEY);
INSERT INTO masarx_dev_slot.identity VALUES (gen_random_uuid());
GRANT USAGE ON SCHEMA masarx_dev_slot TO masarx_dev_proof;
GRANT SELECT (slot_id) ON masarx_dev_slot.identity TO masarx_dev_proof;
\ir ../../../config/ops/images/dev-runtime/proof-bootstrap.sql
\ir ../../../config/ops/images/dev-runtime/proof.sql
SELECT is((SELECT count(*) FROM masarx_dev_slot.proof_target()), 0::bigint, 'unbound slots fail closed');

-- Simulate a prior release with the active-client policy and a stale workflow entry point.
ALTER POLICY dev_proof_clients ON public.clients USING (status = 'active');
CREATE OR REPLACE FUNCTION masarx_dev_slot.start_workflow_run(template uuid, context jsonb)
RETURNS uuid LANGUAGE sql AS $$ SELECT template $$;
\ir ../../../config/ops/images/dev-runtime/proof.sql
\ir ../../../config/ops/images/dev-runtime/proof.sql
SELECT ok(NOT has_function_privilege(r, 'masarx_dev_slot.proof_target()', 'EXECUTE')
  AND NOT has_function_privilege(r, 'masarx_dev_slot.start_workflow_run(uuid,jsonb)', 'EXECUTE'),
  r || ' cannot use slot proof functions') FROM unnest(ARRAY['anon','authenticated','service_role']) r;
SELECT ok(NOT has_any_column_privilege('masarx_dev_proof', 'public.organizations', 'SELECT')
  AND NOT has_any_column_privilege('masarx_dev_proof', 'public.organization_lifecycle', 'SELECT')
  AND NOT has_function_privilege('masarx_dev_proof', 'public.organization_access_open_v1(uuid)', 'EXECUTE')
  AND NOT has_any_column_privilege('masarx_dev_proof', 'masarx_dev_slot.identity', 'UPDATE')
  AND NOT has_column_privilege('masarx_dev_proof', 'masarx_dev_slot.identity', 'proof_client_id', 'SELECT'),
  'proof cannot inspect other tenants or modify the slot binding');

CREATE FUNCTION pg_temp.exercise_proof() RETURNS SETOF text LANGUAGE plpgsql AS $test$
DECLARE
  tenant uuid := gen_random_uuid();
  client uuid := gen_random_uuid();
  template uuid := gen_random_uuid();
  payload jsonb := jsonb_build_object('organization_id', tenant, 'client_id', client,
    'proof', 'masarx.deployed-api-caller-guarded-egress.v3', 'managed_by', 'integration_plugin',
    'proof_run_id', gen_random_uuid());
  scenario record;
  selected boolean;
  visible bigint;
  started uuid;
BEGIN
  UPDATE masarx_dev_slot.identity SET proof_organization_id = tenant, proof_client_id = client;
  -- An absent tenant has no suspension record. Model an orphan only for this assertion.
  SET LOCAL session_replication_role = replica;
  INSERT INTO public.clients(id, organization_id, name, slug, status)
    VALUES (client, tenant, 'Orphan', 'orphan-' || client, 'active');
  SET LOCAL session_replication_role = origin;
  RETURN NEXT ok(public.organization_access_open_v1(tenant)
    AND NOT EXISTS (SELECT FROM masarx_dev_slot.proof_target()), 'the tenant row itself must exist');
  SET LOCAL session_replication_role = replica;
  DELETE FROM public.clients WHERE id = client;
  SET LOCAL session_replication_role = origin;

  PERFORM set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);
  INSERT INTO public.organizations(id, name, slug) VALUES (tenant, 'Proof tenant', 'proof-' || tenant);
  PERFORM set_config('app.organization_onboarding_source', '', true);
  INSERT INTO public.clients(id, organization_id, name, slug, status)
    VALUES (client, tenant, 'Proof client', 'proof-' || client, 'active'),
           (gen_random_uuid(), tenant, 'Other client', 'other-' || client, 'active');
  INSERT INTO public.workflow_templates(id, name, status, scope_type, scope_id)
    VALUES (template, 'workflow-template-' || template, 'active', 'tenant', tenant);
  INSERT INTO public.workflow_template_steps(workflow_template_id, sequence_order, operation_name,
    transition_condition, handler_key, handler_version, metadata, enabled)
    VALUES (template, 1, 'workflow_control', 'always', 'workflow_control', 'v1', '{}', true);

  FOR scenario IN SELECT * FROM (VALUES
    ('suspended billing', 'suspended', NULL, 'active', false),
    ('trial billing', 'trial', NULL, 'active', false),
    ('suspended access', 'active', 'suspended', 'active', false),
    ('closed access', 'active', 'closed', 'active', false),
    ('erased tenant', 'active', 'erased', 'active', false),
    ('inactive client', 'active', NULL, 'suspended', false),
    ('healthy fixture', 'active', NULL, 'active', true)
  ) AS cases(label, billing, lifecycle, client_status, eligible) LOOP
    DELETE FROM public.organization_lifecycle WHERE organization_id = tenant;
    UPDATE public.organizations SET billing_status = scenario.billing WHERE id = tenant;
    UPDATE public.clients SET status = scenario.client_status WHERE id = client;
    IF scenario.lifecycle IS NOT NULL THEN
      INSERT INTO public.organization_lifecycle(organization_id, status) VALUES (tenant, scenario.lifecycle);
    END IF;

    SET LOCAL ROLE masarx_dev_proof;
    SELECT EXISTS (SELECT FROM masarx_dev_slot.proof_target() WHERE id = client AND organization_id = tenant)
      INTO selected;
    SELECT count(id) INTO visible FROM public.clients;
    BEGIN
      started := masarx_dev_slot.start_workflow_run(template, payload);
      IF started IS NULL THEN RAISE EXCEPTION 'Expected a run or an explicit denial'; END IF;
    EXCEPTION WHEN insufficient_privilege THEN
      IF SQLERRM <> 'Invalid synthetic proof workflow' THEN RAISE; END IF;
      started := NULL;
    END;
    RESET ROLE;
    RETURN NEXT is(selected, scenario.eligible, scenario.label || ' preflight');
    RETURN NEXT is(visible, scenario.eligible::integer::bigint, scenario.label || ' client visibility');
    RETURN NEXT is(started IS NOT NULL, scenario.eligible, scenario.label || ' workflow authorization');
    IF scenario.eligible THEN
      RETURN NEXT ok(EXISTS (SELECT FROM public.workflow_runs r WHERE r.id = started
        AND r.workflow_template_id = template AND r.context @> payload), 'the real workflow received the proof context');
    END IF;
  END LOOP;
END;
$test$;

SELECT * FROM pg_temp.exercise_proof();
SELECT * FROM finish();
ROLLBACK;
