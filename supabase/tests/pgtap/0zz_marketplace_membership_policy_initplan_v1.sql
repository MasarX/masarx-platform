-- Focused catalog and isolation checks for the marketplace membership RLS initPlan.
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
SELECT no_plan();

-- pg_get_expr leaves out the schema of anything on the search path, so match the call with or without it.
SELECT matches(
  (SELECT pg_get_expr(polqual, polrelid)
     FROM pg_policy
    WHERE polrelid = 'public.marketplace_participant_memberships'::regclass
      AND polname = 'marketplace_participant_memberships_read_policy'),
  '^\(\( SELECT (public\.)?user_has_resource_capability_v1\(''marketplace_participants''::text, ''read''::text\)[^)]*\) AND \(EXISTS ',
  'membership capability predicate is wrapped as a scalar initPlan expression'
);

-- The shared read function evaluates this rule as ui_rpc_executor, so every function in it must be callable by that role.
SELECT is_empty(
  $$SELECT p.oid::regprocedure::text, r.rolname
      FROM pg_policy pol
      JOIN pg_depend d ON d.classid = 'pg_policy'::regclass AND d.objid = pol.oid AND d.refclassid = 'pg_proc'::regclass
      JOIN pg_proc p ON p.oid = d.refobjid
      JOIN pg_roles r ON r.oid = ANY (pol.polroles)
     WHERE pol.polrelid = 'public.marketplace_participant_memberships'::regclass
       AND NOT has_function_privilege(r.oid, p.oid, 'EXECUTE')$$,
  'every role of the membership policies can run the functions they call'
);

SELECT is(
  (SELECT p.provolatile FROM pg_proc p
    WHERE p.oid = 'public.user_has_resource_capability_v1(text,text,text,uuid)'::regprocedure),
  's',
  'capability helper is STABLE before initPlan caching'
);

SELECT ok(
  EXISTS (
    SELECT 1
      FROM pg_index i
      JOIN pg_class c ON c.oid = i.indexrelid
     WHERE i.indrelid = 'public.marketplace_participant_profiles'::regclass
       AND i.indisprimary
  ),
  'profile ownership lookup retains the existing primary-key index'
);

SELECT ok(
  has_table_privilege('authenticated', 'public.marketplace_participant_memberships', 'SELECT')
  AND NOT has_table_privilege('anon', 'public.marketplace_participant_memberships', 'SELECT'),
  'authenticated has the read grant while anon remains denied by default'
);

-- What each kind of account reads, both directly and through the shared read function.
CREATE TEMP TABLE mpm(key text PRIMARY KEY, id uuid DEFAULT gen_random_uuid());
INSERT INTO mpm(key) VALUES ('own'), ('other'), ('client'), ('sender'), ('user');
GRANT SELECT ON mpm TO authenticated, service_role;
CREATE FUNCTION pg_temp.i(text) RETURNS uuid LANGUAGE sql AS $$ SELECT id FROM mpm WHERE key = $1 $$;

INSERT INTO public.organizations(id, name, slug)
  SELECT id, 'Memberships ' || key, 'mpm-' || id FROM mpm WHERE key IN ('own', 'other');
INSERT INTO public.clients(id, organization_id, name, slug, status)
  VALUES (pg_temp.i('client'), pg_temp.i('own'), 'Memberships', 'mpm-' || pg_temp.i('client'), 'active');
INSERT INTO public.senders(id, client_id, name, status) VALUES (pg_temp.i('sender'), pg_temp.i('client'), 'Memberships', 'active');
INSERT INTO public.users(id, organization_id, email, full_name, user_type, status, access_scope_type)
  VALUES (pg_temp.i('user'), pg_temp.i('own'), pg_temp.i('user') || '@example.test', 'Memberships', 'ops_admin', 'active', 'tenant');
-- Profile and membership of one organization share that organization's id.
INSERT INTO public.marketplace_participant_profiles(id, organization_id, participant_type_key, status, display_name)
  SELECT id, id, (SELECT participant_type_supply_key FROM public.marketplace_request_kinds ORDER BY kind_key LIMIT 1), 'approved', key
    FROM mpm WHERE key IN ('own', 'other');
INSERT INTO public.marketplace_participant_memberships(id, participant_profile_id, user_id)
  SELECT id, id, pg_temp.i('user') FROM mpm WHERE key IN ('own', 'other');

CREATE FUNCTION pg_temp.seen(p_user_type text, p_scope text, p_via text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE v_seen text;
BEGIN
  UPDATE public.users SET user_type = p_user_type, access_scope_type = p_scope,
    access_scope_id = CASE WHEN p_scope IN ('client', 'sender') THEN pg_temp.i(p_scope) END
   WHERE id = pg_temp.i('user');
  PERFORM set_config('request.jwt.claim.sub', pg_temp.i('user')::text, true), set_config('request.jwt.claim.role', 'authenticated', true),
    set_config('request.jwt.claims', jsonb_build_object('sub', pg_temp.i('user'), 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  BEGIN
    IF p_via = 'direct' THEN
      SELECT string_agg(k.key, ',' ORDER BY k.key) INTO v_seen
        FROM public.marketplace_participant_memberships m JOIN mpm k ON k.id = m.id;
    ELSE
      SELECT string_agg(k.key, ',' ORDER BY k.key) INTO v_seen
        FROM jsonb_array_elements(public.ui_list_resource_v1('marketplace_participant_memberships')->'items') r
        JOIN mpm k ON k.id = (r->>'id')::uuid;
    END IF;
  EXCEPTION WHEN insufficient_privilege THEN v_seen := 'denied: ' || SQLERRM;
  END;
  RESET ROLE;
  RETURN COALESCE(v_seen, 'none');
END;
$$;

SELECT CASE WHEN via = 'list' AND expected IS NULL
    THEN matches(pg_temp.seen(user_type, scope, via), '^denied: ', user_type || ' is refused by the shared read function')
    ELSE is(pg_temp.seen(user_type, scope, via), COALESCE(expected, 'none'),
      format('%s reads %s: %s', user_type, CASE via WHEN 'list' THEN 'through the shared read function' ELSE 'directly' END, COALESCE(expected, 'none'))) END
  FROM (VALUES
    ('super_admin', 'platform', 'other,own'),
    ('ops_admin', 'tenant', 'own'), ('account_manager', 'tenant', 'own'), ('driver', 'tenant', 'own'),
    ('client_admin', 'client', NULL), ('sender_user', 'sender', NULL),
    ('fleet_manager', 'tenant', NULL), ('billing_viewer', 'tenant', NULL), ('finance_viewer', 'tenant', NULL),
    ('fieldops_money_driver', 'tenant', NULL)
  ) AS v(user_type, scope, expected)
  CROSS JOIN (VALUES ('direct'), ('list')) AS w(via);

SELECT * FROM finish();
ROLLBACK;
