-- Removing a settings value kept for an organization or a client, so the level above applies again.
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
SELECT no_plan();

SELECT set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);
INSERT INTO public.organizations (id, name, slug) VALUES
  ('5a170620-0a00-4000-8000-000000000001', 'Fixture A override-removal', 'override-removal-a'),
  ('5a170620-0a00-4000-8000-000000000002', 'Fixture B override-removal', 'override-removal-b');
INSERT INTO public.clients (id, organization_id, name, slug, status) VALUES
  ('5a170620-0a00-4000-8000-000000000011', '5a170620-0a00-4000-8000-000000000001', 'Client one', 'override-removal-c1', 'active'),
  ('5a170620-0a00-4000-8000-000000000012', '5a170620-0a00-4000-8000-000000000001', 'Client two', 'override-removal-c2', 'active'),
  ('5a170620-0a00-4000-8000-000000000013', '5a170620-0a00-4000-8000-000000000002', 'Client other', 'override-removal-c3', 'active');
INSERT INTO public.users (id, organization_id, email, full_name, user_type, access_scope_type, access_scope_id, status) VALUES
  ('5a170620-0a00-4000-8000-0000000000a1', '5a170620-0a00-4000-8000-000000000001', 'override-removal-a1@example.test', 'Ops One', 'ops_admin', 'tenant', NULL, 'active'),
  ('5a170620-0a00-4000-8000-0000000000a2', '5a170620-0a00-4000-8000-000000000001', 'override-removal-a2@example.test', 'Ops Two', 'ops_admin', 'tenant', NULL, 'active'),
  ('5a170620-0a00-4000-8000-0000000000a3', '5a170620-0a00-4000-8000-000000000001', 'override-removal-a3@example.test', 'Finance Viewer', 'finance_viewer', 'tenant', NULL, 'active'),
  ('5a170620-0a00-4000-8000-0000000000c1', '5a170620-0a00-4000-8000-000000000001', 'override-removal-c1@example.test', 'Client Admin One', 'client_admin', 'client', '5a170620-0a00-4000-8000-000000000011', 'active'),
  ('5a170620-0a00-4000-8000-0000000000c2', '5a170620-0a00-4000-8000-000000000001', 'override-removal-c2@example.test', 'Client Admin Two', 'client_admin', 'client', '5a170620-0a00-4000-8000-000000000012', 'active'),
  ('5a170620-0a00-4000-8000-0000000000b1', '5a170620-0a00-4000-8000-000000000002', 'override-removal-b1@example.test', 'Other Ops', 'ops_admin', 'tenant', NULL, 'active');

INSERT INTO public.users (id, organization_id, email, full_name, user_type, access_scope_type, access_scope_id, status) VALUES
  ('5a170620-0a00-4000-8000-0000000000a4', '5a170620-0a00-4000-8000-000000000001', 'override-removal-a4@example.test', 'Owner', 'super_admin', 'tenant', NULL, 'active');

-- Runs one statement as a signed-in person, or as anon, and gives back its JSON or the refusal.
CREATE FUNCTION pg_temp.ask(p_who text, p_sql text) RETURNS jsonb LANGUAGE plpgsql AS $f$
DECLARE v_result jsonb; v_id text := '5a170620-0a00-4000-8000-0000000000' || p_who;
BEGIN
  PERFORM set_config('request.jwt.claim.sub', CASE WHEN p_who = 'anon' THEN '' ELSE v_id END, true);
  PERFORM set_config('request.jwt.claims', CASE WHEN p_who = 'anon' THEN '{"role":"anon"}'
    ELSE json_build_object('sub', v_id, 'role', 'authenticated')::text END, true);
  EXECUTE 'SET LOCAL ROLE ' || CASE WHEN p_who = 'anon' THEN 'anon' ELSE 'authenticated' END;
  BEGIN
    EXECUTE p_sql INTO v_result;
  EXCEPTION WHEN OTHERS THEN
    v_result := jsonb_build_object('error', SQLERRM, 'code', SQLSTATE);
  END;
  RESET ROLE;
  PERFORM set_config('request.jwt.claims', '', true);
  PERFORM set_config('request.jwt.claim.sub', '', true);
  RETURN v_result;
END $f$;

SELECT public.bootstrap_tenant_onboarding_v1('5a170620-0a00-4000-8000-000000000001', 'pgtap:override-removal');
SELECT public.upsert_tenant_domain_event_policy('5a170620-0a00-4000-8000-000000000001', jsonb_build_object('settings_change.requested',
  jsonb_build_object('workflow_template_id', '99990000-0000-0000-0000-000000560020')));
SELECT public.upsert_settings_value_v1('client_webhook_policy', 'client', c, '{"version":1,"enabled":true,"method":"PUT"}', 'pgtap', 1, 'fixture')
FROM unnest(ARRAY['5a170620-0a00-4000-8000-000000000011', '5a170620-0a00-4000-8000-000000000012', '5a170620-0a00-4000-8000-000000000013']::uuid[]) c;
SELECT public.upsert_settings_value_v1('workflow_binding_policy', 'tenant', o, '{"version":1,"bindings":{"marketing_lead":{"stages":{"review_requested":{"enabled":false}}}}}', 'pgtap', 1, 'fixture')
FROM unnest(ARRAY['5a170620-0a00-4000-8000-000000000001', '5a170620-0a00-4000-8000-000000000002']::uuid[]) o;

INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id, assigned_by_user_id, metadata)
SELECT '5a170620-0a00-4000-8000-000000000001', who, r.role_id, who, '{"source":"pgtap"}'
FROM (SELECT role_id FROM public.provision_rbac_roles_from_templates_v1('5a170620-0a00-4000-8000-000000000001', ARRAY['ops_admin'], '5a170620-0a00-4000-8000-0000000000a2') LIMIT 1) r,
  unnest(ARRAY['5a170620-0a00-4000-8000-0000000000a1', '5a170620-0a00-4000-8000-0000000000a2']::uuid[]) who;

CREATE FUNCTION pg_temp.remove(p_who text, p_category text, p_scope text, p_id uuid, p_more jsonb DEFAULT '{"reason":"Back to the default"}')
RETURNS jsonb LANGUAGE sql AS $f$
  SELECT pg_temp.ask(p_who, format('SELECT api.remove_settings_override_v1(%L::jsonb)',
    jsonb_build_object('category', p_category, 'scope_type', p_scope, 'scope_id', p_id) || p_more));
$f$;
CREATE FUNCTION pg_temp.kept(p_category text, p_id uuid) RETURNS boolean LANGUAGE sql AS $f$
  SELECT EXISTS (SELECT 1 FROM public.settings WHERE category = p_category AND scope_hash = p_id);
$f$;
CREATE FUNCTION pg_temp.id(p text) RETURNS uuid LANGUAGE sql AS $f$ SELECT ('5a170620-0a00-4000-8000-0000000000' || p)::uuid $f$;

-- A category that applies at once
SELECT is(pg_temp.remove('a3', 'client_webhook_policy', 'client', pg_temp.id('11'))->>'code', '42501', 'removing needs the capability of the category');
SELECT is(pg_temp.remove('c1', 'client_webhook_policy', 'client', pg_temp.id('11'))->>'code', '42501', 'a client admin cannot remove it');
SELECT ok(pg_temp.remove('c2', 'client_webhook_policy', 'client', pg_temp.id('11')) ? 'error', 'another client''s admin cannot remove it');
SELECT ok(pg_temp.remove('b1', 'client_webhook_policy', 'client', pg_temp.id('11')) ? 'error', 'another organization cannot remove it');
SELECT is(pg_temp.remove('a1', 'client_webhook_policy', 'client', pg_temp.id('11'), '{"reason":" "}')->>'error', 'settings_override_reason_required', 'a reason is needed');
SELECT is(pg_temp.remove('a1', 'client_webhook_policy', 'client', pg_temp.id('11'),
  jsonb_build_object('reason', 'x', 'expected_version_id', gen_random_uuid()))->>'error', 'settings_override_changed', 'a value changed since it was read is not removed');
SELECT is(pg_temp.remove('a1', 'client_webhook_policy', 'global', NULL)->>'error', 'settings_override_not_removable', 'the platform default cannot be removed');
SELECT is(pg_temp.remove('a1', 'no_such_category', 'tenant', pg_temp.id('01'))->>'error', 'settings_override_not_removable', 'an unknown category is refused');
SELECT is(pg_temp.remove('a1', c, 'tenant', pg_temp.id('01'))->>'error', 'settings_override_not_removable', c || ' of the organization cannot be removed')
FROM unnest(ARRAY['access_control_policy', 'mobile_shell_policy']) c;
SELECT is(pg_temp.remove('a1', c, 'client', pg_temp.id('11'))->>'error', 'settings_override_not_removable', c || ' of a client cannot be removed')
FROM unnest(ARRAY['access_control_policy', 'mobile_shell_policy']) c;
SELECT ok(pg_temp.kept('client_webhook_policy', pg_temp.id('11')), 'after the refusals the value is still there');
SELECT is(pg_temp.remove('a1', 'client_webhook_policy', 'client', pg_temp.id('11'))->>'outcome', 'removed', 'an ops admin removes it');
SELECT ok(NOT pg_temp.kept('client_webhook_policy', pg_temp.id('11')), 'the client has no value of its own');
SELECT is((SELECT scope_type FROM public.resolve_settings_row('client_webhook_policy', 'client', pg_temp.id('11'))), 'global', 'the default applies again');
SELECT is(pg_temp.remove('a1', 'client_webhook_policy', 'client', pg_temp.id('11'))->>'outcome', 'not_set', 'removing again changes nothing');
SELECT ok(pg_temp.kept('client_webhook_policy', pg_temp.id('12')) AND pg_temp.kept('client_webhook_policy', pg_temp.id('13')), 'other clients keep theirs');
SELECT is((SELECT count(*)::int FROM public.settings_versions WHERE category = 'client_webhook_policy' AND scope_hash = pg_temp.id('11')
  AND (effective_until IS NULL OR approved_at IS NULL)), 0, 'every version of the client is ended');
SELECT is((SELECT change_reason FROM public.settings_versions WHERE scope_hash = pg_temp.id('11') AND removes_override), 'Back to the default', 'the reason is kept');
SELECT is((SELECT count(*)::int FROM public.decision_log WHERE decision_point = 'remove_override' AND decision_outcome = 'removed'), 1, 'and recorded once');
SELECT lives_ok($$SELECT public.upsert_settings_value_v1('client_webhook_policy', 'client', pg_temp.id('11'), '{"version":1,"enabled":true}', 'pgtap', 1, 'set again')$$,
  'a value can be set again');
SELECT ok(pg_temp.kept('client_webhook_policy', pg_temp.id('11')), 'and it applies');

-- A category that waits for approval
SELECT is(pg_temp.remove(who, 'workflow_binding_policy', 'tenant', pg_temp.id('01'))->>'code', '42501', who || ' cannot ask to remove a workflow binding')
FROM unnest(ARRAY['a3', 'c1']) who;
SELECT ok(pg_temp.remove('b1', 'workflow_binding_policy', 'tenant', pg_temp.id('01')) ? 'error', 'another organization cannot ask');
SELECT is(pg_temp.remove('a1', 'workflow_binding_policy', 'tenant', pg_temp.id('01'))->>'outcome', 'requested', 'an ops admin asks');
SELECT ok(pg_temp.kept('workflow_binding_policy', pg_temp.id('01')), 'the value stays until somebody approves');
SELECT is(pg_temp.remove('a2', 'workflow_binding_policy', 'tenant', pg_temp.id('01'))->'already_requested', 'true'::jsonb, 'asking again returns the open request');
CREATE TEMP TABLE review AS SELECT t.id, t.metadata FROM public.tasks t JOIN public.settings_versions sv ON sv.id = t.resource_id AND sv.removes_override
  WHERE sv.scope_hash = pg_temp.id('01');
SELECT is((SELECT count(*)::int FROM review), 1, 'one task waits for a reviewer');
SELECT is((SELECT metadata->'removes_override' FROM review), 'true'::jsonb, 'it says that approving removes the value');
SELECT ok(pg_temp.ask('a1', format('SELECT to_jsonb(public.transition_task_v1(%L, %L, %L, %L::jsonb, %L))', (SELECT id FROM review), 'completed', 'mine',
  '{"action_kind":"approve"}', 'override-removal-own')) ? 'error' AND pg_temp.kept('workflow_binding_policy', pg_temp.id('01')),
  'the person who asked cannot approve it');
SELECT is(pg_temp.ask('a2', format('SELECT to_jsonb(public.transition_task_v1(%L, %L, %L, %L::jsonb, %L))', (SELECT id FROM review), 'completed', 'fine',
  '{"action_kind":"approve"}', 'override-removal-approve'))->>'error', NULL, 'a second person approves');
SELECT ok(NOT pg_temp.kept('workflow_binding_policy', pg_temp.id('01')), 'then the value is gone');
SELECT is((SELECT scope_type FROM public.resolve_settings_row('workflow_binding_policy', 'tenant', pg_temp.id('01'))), 'global', 'and the default applies');
SELECT ok(pg_temp.kept('workflow_binding_policy', pg_temp.id('02')), 'another organization keeps its value');

-- A removal is about the value that was there when it was asked for.
CREATE FUNCTION pg_temp.approve(p_version text, p_key text) RETURNS jsonb LANGUAGE sql AS $f$
  SELECT pg_temp.ask('a2', format('SELECT to_jsonb(public.transition_task_v1(%L, %L, %L, %L::jsonb, %L))',
    (SELECT t.id FROM public.tasks t WHERE t.resource_id = p_version::uuid), 'completed', 'fine', '{"action_kind":"approve"}', p_key));
$f$;
SELECT public.upsert_settings_value_v1('workflow_binding_policy', 'tenant', pg_temp.id('01'), '{"version":1,"bindings":{}}', 'pgtap', 1, 'first');
SELECT set_config('x.old', pg_temp.remove('a1', 'workflow_binding_policy', 'tenant', pg_temp.id('01'))->>'settings_version_id', true);
SELECT public.upsert_settings_value_v1('workflow_binding_policy', 'tenant', pg_temp.id('01'), '{"version":2,"bindings":{}}', 'pgtap', 1, 'newer');
SELECT is(pg_temp.approve(current_setting('x.old'), 'override-removal-stale')->>'error', 'settings_override_changed', 'approving an old request does not take away a newer value');
SELECT is((SELECT cached_value->>'version' FROM public.settings WHERE category = 'workflow_binding_policy' AND scope_hash = pg_temp.id('01')), '2', 'the newer value stays');
SELECT ok((SELECT status NOT IN ('completed', 'rejected') FROM public.tasks WHERE resource_id = current_setting('x.old')::uuid), 'and the task stays open, to be refused');
SELECT set_config('x.new', pg_temp.remove('a1', 'workflow_binding_policy', 'tenant', pg_temp.id('01'))->>'settings_version_id', true);
SELECT isnt(current_setting('x.new'), current_setting('x.old'), 'the newer value can be asked about on its own');
SELECT is(pg_temp.ask('a2', format('SELECT to_jsonb(public.transition_task_v1(%L, %L, %L, %L::jsonb, %L))', (SELECT id FROM public.tasks WHERE resource_id = current_setting('x.old')::uuid),
  'rejected', 'old', '{"action_kind":"reject"}', 'override-removal-refuse'))->>'error', NULL, 'the old request can be refused');
SELECT is(pg_temp.approve(current_setting('x.new'), 'override-removal-new')->>'error', NULL, 'and the new one approved');
SELECT ok(NOT pg_temp.kept('workflow_binding_policy', pg_temp.id('01')), 'which takes the value away');

-- A request to change a value is refused once a later one for the same setting is in use.
CREATE FUNCTION pg_temp.request(p_version int) RETURNS text LANGUAGE sql AS $f$
  SELECT pg_temp.ask('a1', format('SELECT to_jsonb(r) FROM public.request_settings_change_v1(%L, %L, %L, %L::jsonb, %L) r',
    'workflow_binding_policy', 'tenant', pg_temp.id('01'), jsonb_build_object('version', p_version, 'bindings', '{}'::jsonb), 'pgtap'))->>'settings_version_id';
$f$;
SELECT set_config('x.older', pg_temp.request(3), true);
SELECT set_config('x.newer', pg_temp.request(4), true);
SELECT is(pg_temp.approve(current_setting('x.newer'), 'superseded-newer')->>'error', NULL, 'the later request is approved first');
SELECT public.upsert_settings_value_v1('workflow_binding_policy', 'tenant', pg_temp.id('01'), '{"version":5,"bindings":{}}', 'pgtap', 1, 'in use');
SELECT is(pg_temp.approve(current_setting('x.older'), 'superseded-older')->>'error', 'settings_change_superseded', 'approving the older request is refused');
SELECT is((SELECT cached_value->>'version' FROM public.settings WHERE category = 'workflow_binding_policy' AND scope_hash = pg_temp.id('01')), '5', 'the value in use stays');
SELECT ok((SELECT approved_at IS NULL FROM public.settings_versions WHERE id = current_setting('x.older')::uuid), 'the older request is not marked approved');
SELECT is(pg_temp.ask('a2', format('SELECT to_jsonb(public.transition_task_v1(%L, %L, %L, %L::jsonb, %L))', (SELECT id FROM public.tasks WHERE resource_id = current_setting('x.older')::uuid),
  'rejected', 'old', '{"action_kind":"reject"}', 'superseded-refuse'))->>'error', NULL, 'and it can be refused');
SELECT set_config('x.next', pg_temp.request(6), true);
SELECT is(pg_temp.approve(current_setting('x.next'), 'superseded-next')->>'error', NULL, 'a new request is approved as before');
SELECT is(has_function_privilege('authenticated', 'public.settings_change_superseded_v1(public.settings_versions)', 'EXECUTE'), FALSE, 'people cannot call the check');

-- Settings of the organization that check their value on every write
SELECT public.upsert_settings_value_v1(c, 'tenant', pg_temp.id('01'), v::jsonb, 'pgtap', 1, 'fixture')
FROM (VALUES ('tenant_currency', '{"iso_code":"AED"}'), ('tenant_default_timezone', '{"iana":"Asia/Dubai"}'), ('organization_sign_in_policy', '{"allowed_email_domains":["example.test"]}')) x(c, v);
SELECT is(public.organization_currency_v1(pg_temp.id('01')), 'AED', 'the organization has its own currency');
SELECT is(pg_temp.remove(CASE WHEN c = 'organization_sign_in_policy' THEN 'a4' ELSE 'a1' END, c, 'tenant', pg_temp.id('01'))->>'outcome', 'removed', c || ' can be removed')
FROM unnest(ARRAY['tenant_currency', 'tenant_default_timezone', 'organization_sign_in_policy']) c;
SELECT is((SELECT scope_type FROM public.resolve_settings_row(c, 'tenant', pg_temp.id('01'))), 'global', c || ' follows the platform again')
FROM unnest(ARRAY['tenant_currency', 'tenant_default_timezone', 'organization_sign_in_policy']) c;
SELECT is(public.organization_currency_v1(pg_temp.id('01')), public.organization_currency_v1(NULL), 'new amounts use the platform currency');
SELECT is((SELECT count(*)::int FROM public.settings_versions WHERE scope_hash = pg_temp.id('01') AND category = 'tenant_currency' AND effective_until IS NULL), 0, 'no version of the old currency stays open');
SELECT lives_ok($$SELECT public.upsert_settings_value_v1('tenant_currency', 'tenant', pg_temp.id('01'), '{"iso_code":"EGP"}', 'pgtap', 1, 'again')$$, 'and a currency can be chosen again');

SELECT is(pg_temp.remove('anon', 'client_webhook_policy', 'client', pg_temp.id('12'))->>'code', '42501', 'anon is refused');
SELECT is(has_function_privilege('authenticated', 'public.settings_override_end_v1(uuid,uuid)', 'EXECUTE'), FALSE, 'the step that ends a value is closed to people');

SELECT * FROM finish();
ROLLBACK;
