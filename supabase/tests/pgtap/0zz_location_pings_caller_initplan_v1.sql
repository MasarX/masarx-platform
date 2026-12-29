-- location_pings_select resolves the caller once per statement. The row boundary stays:
-- own organization and own pings only, platform users all, everyone else nothing.
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
SELECT no_plan();

CREATE TEMP TABLE ids AS SELECT
  gen_random_uuid() AS org, gen_random_uuid() AS other_org,
  gen_random_uuid() AS driver, gen_random_uuid() AS peer, gen_random_uuid() AS outsider,
  gen_random_uuid() AS platform;
GRANT SELECT ON ids TO authenticated, anon;

INSERT INTO public.organizations(id, name, slug, billing_status)
  SELECT org, 'Ping own', 'ping-' || org, 'active' FROM ids
  UNION ALL SELECT other_org, 'Ping other', 'ping-' || other_org, 'active' FROM ids;
INSERT INTO public.users(id, organization_id, email, full_name, user_type, status, access_scope_type)
  SELECT driver, org, driver || '@example.invalid', 'Driver', 'driver', 'active', 'tenant' FROM ids
  UNION ALL SELECT peer, org, peer || '@example.invalid', 'Peer', 'driver', 'active', 'tenant' FROM ids
  UNION ALL SELECT outsider, other_org, outsider || '@example.invalid', 'Outsider', 'driver', 'active', 'tenant' FROM ids
  UNION ALL SELECT platform, org, platform || '@example.invalid', 'Platform', 'super_admin', 'active', 'platform' FROM ids;

-- 'mismatch' names the driver as actor inside another organization; 'unowned' has no actor.
INSERT INTO public.location_pings(organization_id, actor_user_id, coordinates, captured_at, metadata)
  SELECT v.org_id, v.actor, ST_SetSRID(ST_MakePoint(46.7, 24.7), 4326)::geography,
         now(), jsonb_build_object('case', v.label)
  FROM ids, LATERAL (VALUES (ids.org, ids.driver, 'driver'), (ids.org, ids.peer, 'peer'),
    (ids.other_org, ids.outsider, 'outsider'), (ids.other_org, ids.driver, 'mismatch'),
    (ids.org, NULL::uuid, 'unowned')) AS v(org_id, actor, label);

CREATE FUNCTION pg_temp.act_as(p_user uuid) RETURNS void LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claims', CASE WHEN p_user IS NULL THEN '{}'
    ELSE jsonb_build_object('sub', p_user, 'role', 'authenticated')::text END, TRUE),
    set_config('request.jwt.claim.sub', COALESCE(p_user::text, ''), TRUE),
    set_config('request.jwt.claim.role', CASE WHEN p_user IS NULL THEN '' ELSE 'authenticated' END, TRUE);
$$;
-- Visible fixture pings, by label.
CREATE FUNCTION pg_temp.seen() RETURNS text LANGUAGE sql VOLATILE AS $$
  SELECT COALESCE(string_agg(p.metadata->>'case', ',' ORDER BY p.metadata->>'case'), '')
  FROM public.location_pings p, ids WHERE p.organization_id IN (ids.org, ids.other_org);
$$;
CREATE FUNCTION pg_temp.plan_of(p_sql text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE v_line text; v_plan text := '';
BEGIN
  FOR v_line IN EXECUTE 'EXPLAIN (COSTS OFF) ' || p_sql LOOP v_plan := v_plan || v_line || E'\n'; END LOOP;
  RETURN v_plan;
END $$;
GRANT EXECUTE ON FUNCTION pg_temp.act_as(uuid), pg_temp.seen(), pg_temp.plan_of(text) TO authenticated, anon;

SELECT results_eq(
  $$SELECT polcmd::text, polpermissive, polroles = ARRAY['authenticated'::regrole::oid], polwithcheck IS NULL
    FROM pg_policy WHERE polrelid = 'public.location_pings'::regclass AND polname = 'location_pings_select'$$,
  $$VALUES ('r'::text, TRUE, TRUE, TRUE)$$,
  'location_pings_select stays a permissive SELECT policy for authenticated');
SELECT matches(pg_get_expr(polqual, polrelid), 'actor_user_id = \( SELECT auth\.uid\(\)',
  'the actor comparison resolves the caller through an init plan')
FROM pg_policy WHERE polrelid = 'public.location_pings'::regclass AND polname = 'location_pings_select';

SELECT ok(
  NOT has_table_privilege('authenticated', 'public.location_pings', 'select'),
  'location_pings keeps its service-only table privilege posture'
);
-- The production contract revokes this grant. Add it only inside this rollback-scoped
-- fixture so the policy can be exercised as authenticated without changing that contract.
GRANT SELECT ON public.location_pings TO authenticated;

SET LOCAL ROLE authenticated;
SELECT pg_temp.act_as(driver) FROM ids;
SELECT unalike(pg_temp.plan_of('SELECT * FROM public.location_pings'), '%request.jwt%',
  'no per-row plan expression reads the JWT');
PREPARE listing AS SELECT pg_temp.seen();

SELECT results_eq('EXECUTE listing', $$VALUES ('driver'::text)$$,
  'a driver reads only their own pings in their own organization');
SELECT pg_temp.act_as(peer) FROM ids;
SELECT results_eq('EXECUTE listing', $$VALUES ('peer'::text)$$,
  'the next caller of a reused plan reads their own pings, not the previous caller''s');
SELECT pg_temp.act_as(outsider) FROM ids;
SELECT results_eq('EXECUTE listing', $$VALUES ('outsider'::text)$$,
  'another organization reads only its own actor pings');
SELECT pg_temp.act_as(platform) FROM ids;
SELECT results_eq('EXECUTE listing', $$VALUES ('driver,mismatch,outsider,peer,unowned'::text)$$,
  'a platform user keeps the platform read');
SELECT pg_temp.act_as(gen_random_uuid());
SELECT results_eq('EXECUTE listing', $$VALUES (''::text)$$, 'an unknown caller reads nothing');
SELECT pg_temp.act_as(NULL);
SELECT results_eq('EXECUTE listing', $$VALUES (''::text)$$, 'missing claims read nothing');

SELECT pg_temp.act_as(driver) FROM ids;
SELECT throws_ok($$DELETE FROM public.location_pings$$, '42501', NULL,
  'authenticated still cannot delete pings');
SELECT throws_ok($$UPDATE public.location_pings SET accuracy_m = 1$$, '42501', NULL,
  'authenticated still cannot update pings');

RESET ROLE;
REVOKE SELECT ON public.location_pings FROM authenticated;
SELECT ok(
  NOT has_table_privilege('authenticated', 'public.location_pings', 'select'),
  'the policy fixture does not leave a direct authenticated grant behind'
);
SET LOCAL ROLE anon;
SELECT throws_ok($$SELECT 1 FROM public.location_pings$$, '42501', NULL, 'anon cannot read pings');

RESET ROLE;
SELECT * FROM finish();
ROLLBACK;
