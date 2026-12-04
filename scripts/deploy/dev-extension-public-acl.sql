-- PUBLIC ACL entries distinguish provider grants from project grants without exposing local role names.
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
)
SELECT jsonb_agg(to_jsonb(evidence) ORDER BY relation_name) AS extension_public_acl_report
FROM evidence
\gset
