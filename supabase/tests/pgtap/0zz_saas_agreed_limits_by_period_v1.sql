BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT no_plan();

SELECT is(has_function_privilege(role_name, 'public.upsert_settings_value_v1(text,text,uuid,jsonb,integer,text)', 'EXECUTE'),
  role_name = 'service_role', role_name || ' retains the canonical settings writer boundary')
FROM (VALUES ('authenticated'), ('anon'), ('service_role')) AS roles(role_name);

CREATE FUNCTION pg_temp.uid(n INTEGER) RETURNS UUID LANGUAGE sql IMMUTABLE AS
  $$ SELECT ('00000000-0000-4000-8000-5aa510000' || lpad(n::text, 3, '0'))::uuid $$;
CREATE FUNCTION pg_temp.act_as(n INTEGER) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', pg_temp.uid(n), 'role', 'authenticated')::text, TRUE);
  PERFORM set_config('request.jwt.claim.sub', pg_temp.uid(n)::text, TRUE);
  SET LOCAL ROLE authenticated;
END $$;
CREATE FUNCTION pg_temp.patch(changes JSONB) RETURNS JSONB LANGUAGE sql AS $$
  SELECT jsonb_build_object('version_id', api.saas_admin_organization_v1(pg_temp.uid(1))#>'{agreed_limits,version_id}',
    'changes', changes)
$$;
GRANT EXECUTE ON FUNCTION pg_temp.uid(INTEGER), pg_temp.act_as(INTEGER), pg_temp.patch(JSONB) TO authenticated;

INSERT INTO organizations (id, name, slug) VALUES
  (pg_temp.uid(1), 'Agreed A', 'agreed-a'), (pg_temp.uid(2), 'Agreed B', 'agreed-b'),
  (pg_temp.uid(3), 'Agreed Platform', 'agreed-platform');
INSERT INTO users (id, organization_id, email, full_name, user_type, access_scope_type) VALUES
  (pg_temp.uid(12), pg_temp.uid(2), 'b@example.test', 'B', 'ops_admin', 'tenant'),
  (pg_temp.uid(13), pg_temp.uid(3), 'staff@example.test', 'Staff', 'super_admin', 'platform');

CREATE TEMP TABLE original AS SELECT '{
  "version":1,"enabled":false,"enforcement_mode":"log_only","features":{"example":true},"note":"preserve",
  "limits":[
    {"metric_key":"shipments.created","period":"day","max":3,"unit":"shipment","metadata":{"a":true}},
    {"metric_key":"shipments.created","period":"month","max":9,"is_active":false,"unit":"old"},
    {"metric_key":"clients.active","period":"month","max":10},
    {"metric_key":"shipments.created","period":"month","max":30,"unit":"shipment","is_active":true},
    {"metric_key":"shipments.created","period":"year","max":350,"is_active":null},
    {"metric_key":"drivers.active","period":"day","max":2},
    {"metric_key":"drivers.active","period":"day","max":4}
  ]
}'::jsonb AS policy;
SELECT upsert_settings_value_v1('saas_entitlements_policy','tenant',pg_temp.uid(1),policy,
  'test:agreed_limits',1,'Contract fixture') FROM original;
SELECT pg_temp.act_as(12);
SELECT throws_ok($$ SELECT api.saas_save_billing_settings_v1('{}', NULL) $$, '42501', NULL,
  'tenant authorization is checked before validating a missing enforcement choice');
SELECT throws_ok($$ SELECT api.saas_admin_organization_v1(pg_temp.uid(1)) $$, '42501', NULL,
  'tenant staff cannot read another organization’s policy');
SELECT throws_ok($$ SELECT api.saas_save_agreed_limits_v1(pg_temp.uid(1),
  '{"version_id":"other","changes":[{"metric_key":"clients.active","period":"day","max":1}]}', 'x') $$,
  '42501', NULL, 'tenant staff cannot change another organization’s policy or probe its version');

SELECT pg_temp.act_as(13);
-- On the previous implementation both scalar calls silently removed every period.
SELECT throws_ok($$ SELECT api.saas_save_agreed_limits_v1(pg_temp.uid(1), '{"shipments.created":8}', 'old') $$,
  '22023', NULL, 'legacy scalar cannot collapse multiple periods into a month');
SELECT throws_ok($$ SELECT api.saas_save_agreed_limits_v1(pg_temp.uid(1), '{"shipments.created":null}', 'old') $$,
  '22023', NULL, 'legacy clear cannot erase all periods');
SELECT throws_ok($$ SELECT api.saas_save_agreed_limits_v1(pg_temp.uid(1), '{"clients.active":30,"drivers.active":null}', 'old') $$,
  '22023', NULL, 'legacy whole-form writes fail closed');
SELECT is(api.saas_admin_organization_v1(pg_temp.uid(1))#>'{agreed_limits,rows}', '[
  {"metric_key":"shipments.created","period":"day","max":3},
  {"metric_key":"clients.active","period":"month","max":10},
  {"metric_key":"shipments.created","period":"month","max":30},
  {"metric_key":"shipments.created","period":"year","max":350},
  {"metric_key":"drivers.active","period":"day","max":2},
  {"metric_key":"drivers.active","period":"day","max":4}
]'::jsonb, 'staff see all active periods independently of usage, without private metadata or inactive settings');

CREATE TEMP TABLE draft AS SELECT pg_temp.patch('[{"metric_key":"shipments.created","period":"day","max":0}]') AS patch;
SELECT throws_ok($$ SELECT api.saas_save_agreed_limits_v1(pg_temp.uid(1), (SELECT patch FROM draft), ' ') $$,
  '22023', NULL, 'a reason is mandatory');
SELECT throws_ok($$ SELECT api.saas_save_agreed_limits_v1(pg_temp.uid(1),
  pg_temp.patch('[{"metric_key":"drivers.active","period":"day","max":null}]'), 'x') $$,
  '22023', NULL, 'duplicate active rows are not silently collapsed');
SELECT throws_ok(format('SELECT api.saas_save_agreed_limits_v1(pg_temp.uid(1), pg_temp.patch(%L), %L)', changes, 'x'),
  '22023', NULL, 'reject ' || description) FROM (VALUES
    ('[{"metric_key":"clients.active","period":"week","max":10}]','unknown periods'),
    ('[{"metric_key":"clients.active","period":"day"}]','implicit clears'),
    ('[{"metric_key":"missing","period":"day","max":10}]','unknown metrics'),
    ('[{"metric_key":"clients.active","period":"day","max":-1}]','negative caps'),
    ('[{"metric_key":"clients.active","period":"day","max":"2"}]','string caps'),
    ('[{"metric_key":"clients.active","period":"day","max":2,"is_active":false}]','metadata injection'),
    ('[{"metric_key":"clients.active","period":"day","max":2},{"metric_key":"clients.active","period":"day","max":4}]',
      'duplicate changes')
) AS invalid(changes, description);
SELECT lives_ok($$ SELECT api.saas_save_agreed_limits_v1(pg_temp.uid(1), (SELECT patch FROM draft), '  contract  ') $$,
  'change a daily cap to zero');
SELECT throws_ok($$ SELECT api.saas_save_agreed_limits_v1(pg_temp.uid(1), (SELECT patch FROM draft), 'retry') $$,
  '40001', NULL, 'stale policy version is rejected even on replay');
RESET ROLE;
SELECT is(resolve_settings('saas_entitlements_policy','tenant',pg_temp.uid(1)),
  (SELECT jsonb_set(policy,'{limits,0,max}','0') FROM original),
  'only the daily maximum changes, preserving order, disabled policy, duplicates and all metadata');
SELECT is((SELECT payload FROM saas_subscription_events WHERE organization_id = pg_temp.uid(1)
  AND actor_user_id = pg_temp.uid(13) AND event_type = 'limits.agreed'),
  (SELECT jsonb_build_object('limits', patch, 'reason', 'contract') FROM draft),
  'only a successful change is audited with the actor, reason and exact patch');
SELECT is((SELECT sv.system_actor FROM settings s JOIN settings_versions sv ON sv.id = s.settings_version_id
  WHERE s.category = 'saas_entitlements_policy' AND s.scope_id = pg_temp.uid(1)),
  'saas_save_agreed_limits_v1:' || pg_temp.uid(13), 'the settings version retains attribution');

SELECT pg_temp.act_as(13);
SELECT lives_ok($$ SELECT api.saas_save_agreed_limits_v1(pg_temp.uid(1), pg_temp.patch('[
  {"metric_key":"shipments.created","period":"month","max":null},
  {"metric_key":"shipments.created","period":"year","max":500},
  {"metric_key":"clients.active","period":"day","max":3}
]'), 'renewal') $$, 'clear one active period, edit another and append one new row atomically');
RESET ROLE;
SELECT is(resolve_settings('saas_entitlements_policy','tenant',pg_temp.uid(1)),
  (SELECT jsonb_set(policy, '{limits}', jsonb_set(jsonb_set(policy->'limits','{0,max}','0'),
    '{4,max}','500') - 3 || '[{"metric_key":"clients.active","period":"day","max":3}]'::jsonb)
    FROM original),
  'the inactive monthly row survives the clear and all other rows remain intact');
SELECT is(resolve_settings('saas_entitlements_policy','tenant',pg_temp.uid(2)),
  resolve_settings('saas_entitlements_policy','global',NULL), 'another organization still inherits its original policy');
SELECT pg_temp.act_as(13);
SELECT lives_ok($$ SELECT api.saas_save_agreed_limits_v1(pg_temp.uid(2), '{"clients.active":3}', 'first') $$,
  'a first, unambiguous monthly scalar still works');
RESET ROLE;
SELECT is(resolve_settings('saas_entitlements_policy','tenant',pg_temp.uid(2))->'limits',
  '[{"metric_key":"clients.active","period":"month","max":3}]'::jsonb, 'legacy creation remains monthly');
-- Give the global policy a cap too, so both scope checks detect a lost limits array.
SELECT upsert_settings_value_v1('saas_entitlements_policy', 'global', NULL,
  jsonb_set(resolve_settings('saas_entitlements_policy', 'global', NULL), '{limits}',
    '[{"metric_key":"users.active","period":"year","max":700,"unit":"account"}]'),
  'test:agreed_limits', 1, 'Global cap fixture');
CREATE TEMP VIEW policy_state AS
  SELECT s.category, s.scope_type, s.scope_id, s.cached_value, s.settings_version_id,
    (SELECT count(*) FROM settings_versions sv WHERE sv.category = s.category
      AND sv.scope_type = s.scope_type AND sv.scope_id IS NOT DISTINCT FROM s.scope_id) AS versions
  FROM settings s WHERE s.category IN ('saas_entitlements_policy', 'saas_billing_policy');
CREATE TEMP TABLE before_enable AS TABLE policy_state;
SELECT pg_temp.act_as(13);
SELECT throws_ok($$ SELECT api.saas_save_agreed_limits_v1(pg_temp.uid(2), '{"clients.active":4}', 'stale') $$,
  '22023', NULL, 'an unversioned save cannot silently replace an existing monthly cap');
CREATE TEMP TABLE before_switch AS SELECT pg_temp.patch('[{"metric_key":"clients.active","period":"day","max":10}]') AS patch;
SELECT lives_ok($$ SELECT api.saas_save_billing_settings_v1(api.saas_admin_overview_v1()->'billing_policy', TRUE) $$,
  'the enforcement switch can still change policies');
SELECT throws_ok($$ SELECT api.saas_save_agreed_limits_v1(pg_temp.uid(1), (SELECT patch FROM before_switch), 'stale') $$,
  '40001', NULL, 'changing enforcement invalidates earlier drafts');
RESET ROLE;
SELECT is(resolve_settings('saas_entitlements_policy','tenant',pg_temp.uid(1))->>'enforcement_mode',
  'hard_fail', 'a stale edit does not undo the switch');
SELECT results_eq(
  $$ SELECT scope_type, scope_id, cached_value FROM policy_state WHERE category = 'saas_entitlements_policy'
     ORDER BY scope_type, scope_id $$,
  $$ SELECT scope_type, scope_id, cached_value || '{"enforcement_mode":"hard_fail"}'::jsonb
     FROM before_enable WHERE category = 'saas_entitlements_policy' ORDER BY scope_type, scope_id $$,
  'explicit true changes only enforcement on global and tenant policies');
CREATE TEMP TABLE enforced AS TABLE policy_state;
SELECT pg_temp.act_as(13);
SELECT throws_ok($$ SELECT api.saas_save_billing_settings_v1(
  jsonb_set(api.saas_admin_overview_v1()->'billing_policy', '{invoice_prefix}', '"NULLTEST"'), NULL) $$,
  '22023', 'saas_enforcement_required', 'a missing choice cannot disable enforcement or write billing settings');
RESET ROLE;
SELECT results_eq($$ SELECT * FROM policy_state ORDER BY category, scope_type, scope_id $$,
  $$ SELECT * FROM enforced ORDER BY category, scope_type, scope_id $$,
  'NULL leaves billing, global and tenant values, caps, version pointers and history counts unchanged');

SELECT pg_temp.act_as(13);
SELECT throws_ok($$ SELECT api.saas_save_billing_settings_v1(
  jsonb_set(api.saas_admin_overview_v1()->'billing_policy', '{fx_policy}',
    '{"mode":"explicit_rates","rates":{"SAR_USD":-1}}'), FALSE) $$,
  '22023', 'saas_billing_policy_invalid', 'invalid FX cannot be combined with an enforcement change');
RESET ROLE;
SELECT results_eq($$ SELECT * FROM policy_state ORDER BY category, scope_type, scope_id $$,
  $$ SELECT * FROM enforced ORDER BY category, scope_type, scope_id $$,
  'invalid FX changes neither policy nor version history');

SELECT pg_temp.act_as(13);
SELECT lives_ok($$ SELECT api.saas_save_billing_settings_v1(
  jsonb_set((api.saas_admin_overview_v1()->'billing_policy') - 'fx_policy', '{invoice_prefix}', '"CAPS"'), FALSE) $$,
  'an older client can explicitly disable enforcement and update the invoice prefix');
RESET ROLE;
SELECT results_eq(
  $$ SELECT scope_type, scope_id, cached_value FROM policy_state WHERE category = 'saas_entitlements_policy'
     ORDER BY scope_type, scope_id $$,
  $$ SELECT scope_type, scope_id, cached_value || '{"enforcement_mode":"log_only"}'::jsonb
     FROM enforced WHERE category = 'saas_entitlements_policy' ORDER BY scope_type, scope_id $$,
  'explicit false preserves global and tenant caps, metadata and inactive settings');
SELECT is(resolve_settings('saas_billing_policy', 'global', NULL),
  (SELECT jsonb_set(cached_value, '{invoice_prefix}', '"CAPS"') FROM enforced WHERE category = 'saas_billing_policy'),
  'a legacy save retains the entire installed policy including any FX settings');
SELECT is((SELECT sv.schema_version FROM settings_versions sv JOIN policy_state s ON s.settings_version_id = sv.id
    WHERE s.category = 'saas_billing_policy'),
  (SELECT version FROM schema_registry WHERE category = 'saas_billing_policy' AND is_active),
  'a legacy client cannot downgrade the active billing schema');
SELECT * FROM finish();
ROLLBACK;
