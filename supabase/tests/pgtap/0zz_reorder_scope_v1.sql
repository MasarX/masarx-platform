-- pgTAP: only an account whose scope contains a workflow template reorders its steps. Shared templates are for platform
-- accounts.
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(9);

CREATE TEMP TABLE ros(key text PRIMARY KEY, id uuid NOT NULL DEFAULT gen_random_uuid());
GRANT SELECT ON ros TO authenticated;
INSERT INTO ros(key) VALUES ('org_a'), ('org_b'), ('client_a'), ('client_a2'), ('client_b'), ('ops_a'), ('admin_a'),
  ('tpl_client_a'), ('tpl_client_a2'), ('tpl_a'), ('tpl_b'), ('tpl_global');
CREATE FUNCTION pg_temp.i(k text) RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT id FROM ros WHERE key = k $$;

SELECT set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);
INSERT INTO organizations (id, name, slug)
SELECT id, 'Reorder ' || key, 'ros-' || id FROM ros WHERE key IN ('org_a', 'org_b');
SELECT set_config('app.organization_onboarding_source', '', true);
INSERT INTO clients (id, organization_id, name, slug, status)
SELECT id, pg_temp.i(CASE key WHEN 'client_b' THEN 'org_b' ELSE 'org_a' END), key, 'ros-' || id, 'active'
  FROM ros WHERE key LIKE 'client%';
INSERT INTO users (id, organization_id, email, full_name, user_type, status, access_scope_type, access_scope_id) VALUES
  (pg_temp.i('ops_a'), pg_temp.i('org_a'), pg_temp.i('ops_a') || '@example.test', 'Operator', 'ops_admin', 'active', 'tenant', NULL),
  (pg_temp.i('admin_a'), pg_temp.i('org_a'), pg_temp.i('admin_a') || '@example.test', 'Client admin', 'client_admin', 'active', 'client', pg_temp.i('client_a'));
SELECT provision_rbac_roles_from_templates_v1(pg_temp.i('org_a'), ARRAY['ops_admin'], pg_temp.i('ops_a'));
INSERT INTO rbac_user_role_assignments (organization_id, user_id, role_id, assigned_by_user_id)
SELECT r.organization_id, pg_temp.i('ops_a'), r.id, pg_temp.i('ops_a')
  FROM rbac_roles r WHERE r.organization_id = pg_temp.i('org_a') AND r.key = 'ops_admin'
ON CONFLICT DO NOTHING;

INSERT INTO workflow_templates (id, name, version, status, scope_type, scope_id)
SELECT pg_temp.i(k), 'ros ' || k || pg_temp.i(k), 1, 'draft', s, pg_temp.i(o)
  FROM (VALUES ('tpl_client_a', 'client', 'client_a'), ('tpl_client_a2', 'client', 'client_a2'), ('tpl_a', 'tenant', 'org_a'),
    ('tpl_b', 'tenant', 'org_b'), ('tpl_global', get_root_scope_type_key_v1(), NULL)) v(k, s, o);
CREATE TEMP TABLE ros_step AS
WITH added AS (
  INSERT INTO workflow_template_steps (workflow_template_id, sequence_order, operation_name, transition_condition, handler_key)
  SELECT r.id, n, 'step ' || n, 'success', 'workflow_control'
    FROM ros r, generate_series(1, 2) n WHERE r.key LIKE 'tpl%'
  RETURNING id, workflow_template_id, sequence_order)
SELECT r.key, array_agg(a.id::text ORDER BY a.sequence_order DESC) AS reversed
  FROM added a JOIN ros r ON r.id = a.workflow_template_id GROUP BY r.key;
GRANT SELECT ON ros_step TO authenticated;
CREATE FUNCTION pg_temp.reorder(k text) RETURNS text LANGUAGE sql AS $$
  SELECT api.ui_reorder_resource_v1('workflow_template_steps', reversed)->>'status' FROM ros_step WHERE key = k $$;

SELECT set_config('request.jwt.claims', json_build_object('sub', pg_temp.i('admin_a'), 'role', 'authenticated', 'aal', 'aal2')::text, true);
SET LOCAL ROLE authenticated;
SELECT is(pg_temp.reorder('tpl_client_a'), 'reordered', 'a client admin reorders its own template');
SELECT throws_ok(format('SELECT pg_temp.reorder(%L)', k), '42501', NULL, 'a client admin cannot reorder ' || k)
  FROM unnest(ARRAY['tpl_client_a2', 'tpl_a', 'tpl_b', 'tpl_global']) k;
RESET ROLE;

SELECT set_config('request.jwt.claims', json_build_object('sub', pg_temp.i('ops_a'), 'role', 'authenticated', 'aal', 'aal2')::text, true);
SET LOCAL ROLE authenticated;
SELECT is(pg_temp.reorder('tpl_a'), 'reordered', 'an operator reorders its organization''s template');
SELECT throws_ok(format('SELECT pg_temp.reorder(%L)', k), '42501', NULL, 'an operator cannot reorder ' || k)
  FROM unnest(ARRAY['tpl_b', 'tpl_global']) k;
RESET ROLE;
SELECT is((SELECT count(*) FROM ros_step s JOIN workflow_template_steps w ON w.id::text = s.reversed[1]
  WHERE w.sequence_order = 1), 2::bigint, 'only the two allowed templates changed');

SELECT * FROM finish();
ROLLBACK;
