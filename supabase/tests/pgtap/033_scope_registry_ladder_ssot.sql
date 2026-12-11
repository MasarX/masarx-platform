-- Test Suite: Scope ladder is registry-driven (SSOT)

BEGIN;

CREATE EXTENSION IF NOT EXISTS pgtap;

SELECT plan(15);

SELECT ok(
  to_regclass('public.scope_type_registry') IS NOT NULL,
  'scope_type_registry exists'
);

SELECT ok(
  to_regclass('public.scope_type_aliases') IS NOT NULL,
  'scope_type_aliases exists'
);

SELECT ok(
  to_regclass('public.scope_ladder_edges') IS NOT NULL,
  'scope_ladder_edges exists'
);

SELECT is(
  (SELECT count(*) FROM public.scope_type_registry WHERE scope_type IN ('global','tenant','client','sender','source','resource')),
  6::bigint,
  'scope_type_registry has core keys'
);

SELECT ok(
  EXISTS (SELECT 1 FROM public.scope_type_registry WHERE scope_type = 'global' AND entity_table IS NULL),
  'root scope_type is global'
);

SELECT ok(
  EXISTS (SELECT 1 FROM public.scope_type_registry WHERE scope_type = 'tenant' AND entity_table = 'organizations'::regclass),
  'tenant scope_type is tenant'
);

SELECT ok(
  EXISTS (
    SELECT 1
    FROM public.scope_ladder_edges
    WHERE child_scope_type = 'sender'
      AND parent_scope_type = 'client'
      AND child_parent_column = 'client_id'
      AND child_table = 'senders'::regclass
  ),
  'edge sender -> client'
);

SELECT ok(
  EXISTS (
    SELECT 1
    FROM public.scope_ladder_edges
    WHERE child_scope_type = 'client'
      AND parent_scope_type = 'tenant'
      AND child_parent_column = 'organization_id'
      AND child_table = 'clients'::regclass
  ),
  'edge client -> tenant'
);

SELECT ok(
  EXISTS (
    SELECT 1
    FROM public.scope_ladder_edges
    WHERE child_scope_type = 'resource'
      AND parent_scope_type = 'tenant'
      AND child_parent_column = 'organization_id'
      AND child_table = 'providers'::regclass
  ),
  'edge resource -> tenant'
);

SELECT ok(
  EXISTS (
    SELECT 1
    FROM public.scope_ladder_edges source_edge
    JOIN public.scope_ladder_edges resource_edge USING (parent_scope_type)
    JOIN public.scope_type_registry source_scope ON source_scope.scope_type = source_edge.child_scope_type
    JOIN public.scope_type_registry resource_scope ON resource_scope.scope_type = resource_edge.child_scope_type
    WHERE source_edge.child_scope_type = 'source'
      AND resource_edge.child_scope_type = 'resource'
      AND source_edge.is_enabled
      AND resource_edge.is_enabled
      AND source_scope.is_enabled
      AND resource_scope.is_enabled
      AND source_scope.ladder_rank = resource_scope.ladder_rank
  ),
  'active source and resource siblings share a rank'
);

SELECT is(
  (SELECT array_agg(scope_type ORDER BY ordinal)
   FROM jsonb_array_elements_text(public.default_allowed_scopes_v1()) WITH ORDINALITY AS scopes(scope_type, ordinal)
   WHERE scope_type IN ('resource', 'source')),
  ARRAY['resource', 'source'],
  'the resolver orders equal ranks by scope type'
);

CREATE FUNCTION pg_temp.run_checks()
RETURNS SETOF text
LANGUAGE plpgsql
AS $$
DECLARE
  v_def TEXT;
BEGIN
  v_def := pg_get_functiondef('public.resolve_settings_row(text,text,uuid)'::regprocedure);
  RETURN NEXT ok(v_def LIKE '%resolve_scope_path_v1%', 'resolve_settings_row delegates to resolve_scope_path_v1');
  RETURN NEXT ok(v_def NOT LIKE '%p_scope_type = ''source''%', 'resolve_settings_row has no hardcoded source branch');
END;
$$;

SELECT * FROM pg_temp.run_checks();

CREATE FUNCTION pg_temp.run_checks_2()
RETURNS SETOF text
LANGUAGE plpgsql
AS $$
DECLARE
  v_def TEXT;
BEGIN
  v_def := pg_get_functiondef('public.resolve_webhook_ingest_policy(uuid)'::regprocedure);
  RETURN NEXT ok(v_def LIKE '%resolve_settings_row%', 'resolve_webhook_ingest_policy delegates to resolve_settings_row');
  RETURN NEXT ok(v_def NOT LIKE '%UNION ALL%', 'resolve_webhook_ingest_policy has no hardcoded UNION priorities');
END;
$$;

SELECT * FROM pg_temp.run_checks_2();

SELECT finish();

ROLLBACK;
