-- PUBLIC ACL entries distinguish provider grants from project grants without exposing local role names.
-- Keep retired targets in the inventory so the validator can require explicit evidence of absence.
WITH targets (relation_name) AS (
  VALUES ('net._http_response'), ('net.http_request_queue'),
    ('net.http_request_queue_id_seq'), ('cron.job_run_details')
), evidence AS (
  SELECT t.relation_name,
    c.oid IS NOT NULL AS present,
    has_schema_privilege('anon', c.relnamespace, 'USAGE') AS anon_schema_usage,
    has_schema_privilege('authenticated', c.relnamespace, 'USAGE') AS authenticated_schema_usage,
    COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'privilege', a.privilege_type,
        'grantor', CASE r.rolname
          WHEN 'postgres' THEN 'postgres'
          WHEN 'supabase_admin' THEN 'supabase_admin'
          ELSE 'other'
        END
      ) ORDER BY a.privilege_type, a.grantor)
      FROM aclexplode(c.relacl) AS a
      LEFT JOIN pg_roles AS r ON r.oid = a.grantor
      WHERE a.grantee = 0
    ), '[]'::jsonb) AS public_grants
  FROM targets AS t
  LEFT JOIN pg_class AS c ON c.oid = to_regclass(t.relation_name)
), schema_targets (schema_name, extension_name) AS (
  VALUES ('net', 'pg_net'), ('cron', 'pg_cron')
), role_labels AS (
  SELECT oid, rolname, CASE rolname
    WHEN 'postgres' THEN 'postgres'
    WHEN 'supabase_admin' THEN 'supabase_admin'
    WHEN 'anon' THEN 'anon'
    WHEN 'authenticated' THEN 'authenticated'
    WHEN 'service_role' THEN 'service_role'
    ELSE 'other'
  END AS label
  FROM pg_roles
), schema_evidence AS (
  SELECT t.schema_name,
    CASE WHEN n.oid IS NOT NULL THEN COALESCE(o.label, 'other') END AS owner,
    o.rolname = current_user AS migration_role_is_owner,
    pg_has_role(n.nspowner, 'MEMBER') AS migration_role_is_owner_member,
    has_schema_privilege(n.oid, 'USAGE WITH GRANT OPTION') AS migration_role_usage_grant_option,
    COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'grantee', CASE
          WHEN a.grantee = 0 THEN 'PUBLIC'
          WHEN g.label IN ('anon', 'authenticated', 'service_role') THEN g.label
          ELSE 'other'
        END,
        'grantor', r.label,
        'is_grantable', a.is_grantable,
        'migration_role_is_grantor_member', pg_has_role(current_user, a.grantor, 'MEMBER'),
        'migration_role_can_set_grantor', pg_has_role(current_user, a.grantor, 'SET')
      ) ORDER BY a.grantee, a.grantor)
      FROM aclexplode(n.nspacl) AS a
      LEFT JOIN role_labels AS g ON g.oid = a.grantee
      LEFT JOIN role_labels AS r ON r.oid = a.grantor
      WHERE a.privilege_type = 'USAGE'
    ), '[]'::jsonb) AS usage_grants
  FROM schema_targets AS t
  LEFT JOIN pg_namespace AS n ON n.nspname = t.schema_name
  LEFT JOIN role_labels AS o ON o.oid = n.nspowner
), extension_evidence AS (
  SELECT t.extension_name, e.extversion AS version
  FROM schema_targets AS t
  LEFT JOIN pg_extension AS e ON e.extname = t.extension_name
), net_routines AS (
  SELECT p.proname AS routine_name, p.prosecdef,
    has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_execute,
    has_function_privilege('authenticated', p.oid, 'EXECUTE') AS authenticated_execute
  FROM pg_proc AS p
  JOIN pg_namespace AS n ON n.oid = p.pronamespace
  WHERE n.nspname = 'net'
)
SELECT jsonb_build_object(
  'relations', (SELECT jsonb_agg(to_jsonb(evidence) ORDER BY relation_name) FROM evidence),
  'schemas', (SELECT jsonb_agg(to_jsonb(schema_evidence) ORDER BY schema_name) FROM schema_evidence),
  'extensions', (SELECT jsonb_agg(to_jsonb(extension_evidence) ORDER BY extension_name) FROM extension_evidence),
  'net_routines', (SELECT COALESCE(
    jsonb_agg(to_jsonb(net_routines) ORDER BY routine_name, prosecdef, anon_execute, authenticated_execute),
    '[]'::jsonb
  ) FROM net_routines)
) AS extension_public_acl_report
\gset
