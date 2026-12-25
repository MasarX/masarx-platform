-- pgTAP: the Console home figures follow the period, the tenant and the caller's read access.
BEGIN;
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;

SELECT plan(16);

CREATE FUNCTION pg_temp.act_as(p_user uuid) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('request.jwt.claim.sub', COALESCE(p_user::text, ''), true);
  PERFORM set_config('request.jwt.claim.role', CASE WHEN p_user IS NULL THEN '' ELSE 'authenticated' END, true);
  PERFORM set_config('request.jwt.claims', CASE WHEN p_user IS NULL THEN ''
    ELSE json_build_object('sub', p_user, 'role', 'authenticated')::text END, true);
END;
$$;

-- Calls the browser wrapper as the caller, with the real SQL role.
CREATE FUNCTION pg_temp.figures(p_user uuid, p_minutes int, p_org uuid DEFAULT NULL) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  v_result jsonb;
BEGIN
  PERFORM pg_temp.act_as(p_user);
  EXECUTE 'SET LOCAL ROLE authenticated';
  v_result := api.ui_dashboard_period_figures_v1(p_minutes, p_org);
  EXECUTE 'RESET ROLE';
  RETURN v_result;
END;
$$;

-- "value/previous" of one figure; NULL when it is left out.
CREATE FUNCTION pg_temp.fig(p_result jsonb, p_key text) RETURNS text LANGUAGE sql AS $$
  SELECT concat_ws('/', f->>'value', f->>'previous') FROM jsonb_array_elements(p_result->'figures') f WHERE f->>'key' = p_key;
$$;

CREATE FUNCTION pg_temp.check_figures() RETURNS SETOF text LANGUAGE plpgsql AS $$
DECLARE
  v_org uuid := gen_random_uuid();
  v_other_org uuid := gen_random_uuid();
  v_client uuid := gen_random_uuid();
  v_client_x uuid := gen_random_uuid();
  v_ops uuid := gen_random_uuid();
  v_bare uuid := gen_random_uuid();
  v_client_user uuid := gen_random_uuid();
  v_other_ops uuid := gen_random_uuid();
  v_user record;
  v_role uuid;
  v_type uuid;
  v_day jsonb;
  v_week jsonb;
BEGIN
  PERFORM set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);
  INSERT INTO organizations (id, name, slug) VALUES
    (v_org, 'Figures org', 'figures-' || v_org), (v_other_org, 'Other org', 'figures-' || v_other_org);
  INSERT INTO clients (id, organization_id, name, slug, status) VALUES
    (v_client, v_org, 'Client A', 'figures-' || v_client, 'active'),
    (v_client_x, v_other_org, 'Client X', 'figures-' || v_client_x, 'active');
  INSERT INTO users (id, organization_id, email, full_name, user_type, status, access_scope_type, access_scope_id) VALUES
    (v_ops, v_org, v_ops || '@example.com', 'Ops', 'ops_admin', 'active', 'tenant', NULL),
    (v_bare, v_org, v_bare || '@example.com', 'No access', 'finance_viewer', 'active', 'tenant', NULL),
    (v_client_user, v_org, v_client_user || '@example.com', 'Client user', 'ops_admin', 'active', 'client', v_client),
    (v_other_ops, v_other_org, v_other_ops || '@example.com', 'Other ops', 'ops_admin', 'active', 'tenant', NULL);
  PERFORM set_config('app.organization_onboarding_source', '', true);

  DELETE FROM rbac_user_role_assignments WHERE user_id = v_bare;
  FOR v_user IN SELECT * FROM (VALUES (v_org, v_ops), (v_org, v_client_user), (v_other_org, v_other_ops)) u(org, id) LOOP
    INSERT INTO rbac_roles (organization_id, key, name) VALUES (v_user.org, 'figures_' || v_user.id, 'Reader')
    RETURNING id INTO v_role;
    INSERT INTO rbac_role_permissions (organization_id, role_id, permission_id)
    SELECT v_user.org, v_role, lv.id FROM lookup_values lv JOIN lookup_definitions ld ON ld.id = lv.lookup_definition_id
     WHERE ld.category = 'rbac_permission' AND lv.value IN ('shipments.read', 'tasks.read', 'routes.read');
    INSERT INTO rbac_user_role_assignments (organization_id, user_id, role_id) VALUES (v_user.org, v_user.id, v_role);
  END LOOP;

  PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);
  PERFORM set_config('request.jwt.claim.role', 'service_role', true);
  -- Ages in hours: created, then when the status was set.
  INSERT INTO shipments (id, organization_id, client_id, tracking_number, service_type, status, created_at, status_updated_at)
  SELECT gen_random_uuid(), s.org, s.client, 'FIG-' || gen_random_uuid(), s.kind, s.status,
         now() - make_interval(hours => s.created), now() - make_interval(hours => s.changed)
    FROM (VALUES
      (v_org, v_client, 'delivery', 'pending', 2, 2),
      (v_org, v_client, 'delivery', 'delivered', 30, 3),
      (v_org, v_client, 'delivery', 'delivered', 60, 30),
      (v_org, v_client, 'delivery', 'delivered', 200, 100),
      (v_org, v_client, 'delivery', 'out_for_delivery', 900, 800),
      (v_org, v_client, 'pickup', 'pickup_requested', 1, 1),
      (v_other_org, v_client_x, 'delivery', 'delivered', 2, 1)
    ) s(org, client, kind, status, created, changed);
  INSERT INTO route_runs (organization_id, status, started_at, ended_at)
  SELECT r.org, r.status, now() - interval '900 hours', now() - make_interval(hours => r.ended)
    FROM (VALUES (v_org, 'completed', 5), (v_org, 'completed', 30), (v_org, 'in_progress', NULL), (v_org, 'planned', NULL),
      (v_other_org, 'completed', 5)) r(org, status, ended);
  SELECT id INTO v_type FROM task_types WHERE organization_id = v_org AND key = 'dispatch_exception_review';
  IF v_type IS NULL THEN
    INSERT INTO task_types (organization_id, key, name) VALUES (v_org, 'dispatch_exception_review', 'Exception')
    RETURNING id INTO v_type;
  END IF;
  INSERT INTO tasks (organization_id, client_id, task_type_id, task_type_key, status, priority, created_at)
  VALUES (v_org, v_client, v_type, 'dispatch_exception_review', 'open', 50, now() - interval '1 hour'),
         (v_org, v_client, v_type, 'dispatch_exception_review', 'open', 50, now() - interval '100 hours');

  -- Access
  RETURN NEXT ok(NOT has_function_privilege('anon', 'api.ui_dashboard_period_figures_v1(integer, uuid)', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'public.ui_dashboard_period_figures_v1(integer, uuid)', 'EXECUTE'), 'anon has no EXECUTE');
  RETURN NEXT throws_ok(format('SELECT pg_temp.figures(%L, 1440)', v_client_user), '42501', NULL, 'a client user is denied');
  RETURN NEXT throws_ok(format('SELECT pg_temp.figures(%L, 1440, %L)', v_other_ops, v_org), '42501', NULL, 'another tenant is denied');
  RETURN NEXT throws_ok(format('SELECT pg_temp.figures(%L, 0)', v_ops), '22023', NULL, 'an empty period is refused');
  RETURN NEXT throws_ok(format('SELECT pg_temp.figures(%L, 44641)', v_ops), '22023', NULL, 'a period over 31 days is refused');
  v_day := pg_temp.figures(v_bare, 1440);
  RETURN NEXT ok(v_day->'figures' = '[]'::jsonb AND v_day->'route_runs' = 'null'::jsonb, 'without read access nothing is counted');

  -- Last 24 hours against last 7 days
  v_day := pg_temp.figures(v_ops, 1440);
  v_week := pg_temp.figures(v_ops, 10080);
  RETURN NEXT is(pg_temp.fig(v_day, 'shipments_created'), '1/1', 'new shipments of the day and the day before, without pickups');
  RETURN NEXT is(pg_temp.fig(v_week, 'shipments_created'), '3/1', 'new shipments of the week');
  RETURN NEXT is(pg_temp.fig(v_day, 'shipments_delivered'), '1/1', 'delivered in the day and the day before');
  RETURN NEXT is(pg_temp.fig(v_week, 'shipments_delivered'), '3/0', 'delivered in the week');
  RETURN NEXT is(pg_temp.fig(v_day, 'delivery_problems') || ' ' || pg_temp.fig(v_week, 'delivery_problems'), '1/0 2/0', 'problems by period');
  RETURN NEXT is(pg_temp.fig(v_day, 'runs_completed') || ' ' || pg_temp.fig(v_week, 'runs_completed'), '1/1 2/0', 'finished runs by period');
  RETURN NEXT is(pg_temp.fig(v_day, 'out_for_delivery_now') || ' ' || pg_temp.fig(v_week, 'runs_on_the_road_now'), '1 1',
    'figures of now ignore the period');
  RETURN NEXT is(v_day->'route_runs', '{"completed":1,"in_progress":1,"planned":1}'::jsonb, 'open runs plus those finished in the day');
  RETURN NEXT is(v_week #>> '{route_runs,completed}', '2', 'more finished runs in a week');
  RETURN NEXT is(pg_temp.fig(pg_temp.figures(v_other_ops, 1440), 'shipments_delivered'), '1/0', 'another tenant sees its own');
END;
$$;

SELECT * FROM pg_temp.check_figures();
SELECT * FROM finish();
ROLLBACK;
