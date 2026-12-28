-- Set :empty_target only when the linked target is a known-safe bootstrap catalog.
-- PostgreSQL 17 managed initializers may leave six exact public default ACL rows.
WITH expected_default_acl_grants (owner_name, objtype, grantee_name, privilege_type) AS (
  SELECT owners.owner_name, privileges.objtype, grantees.grantee_name, privileges.privilege_type
  FROM (VALUES ('postgres'), ('supabase_admin')) AS owners(owner_name)
  CROSS JOIN (VALUES ('postgres'), ('anon'), ('authenticated'), ('service_role')) AS grantees(grantee_name)
  CROSS JOIN (VALUES
    ('r', 'DELETE'), ('r', 'INSERT'), ('r', 'MAINTAIN'), ('r', 'REFERENCES'), ('r', 'SELECT'),
    ('r', 'TRIGGER'), ('r', 'TRUNCATE'), ('r', 'UPDATE'),
    ('S', 'SELECT'), ('S', 'UPDATE'), ('S', 'USAGE'),
    ('f', 'EXECUTE')
  ) AS privileges(objtype, privilege_type)
), managed_default_acls AS (
  SELECT d.oid
  FROM pg_default_acl AS d
  JOIN pg_namespace AS n ON n.oid = d.defaclnamespace
  JOIN pg_roles AS owner_role ON owner_role.oid = d.defaclrole
  WHERE n.nspname = 'public'
    AND d.defaclobjtype IN ('r', 'S', 'f')
    AND owner_role.rolname IN ('postgres', 'supabase_admin')
    AND ARRAY(
      SELECT format('%s:%s:%s:%s', grantor.rolname, grantee.rolname,
        acl.privilege_type, acl.is_grantable)
      FROM aclexplode(COALESCE(d.defaclacl, '{}'::aclitem[])) AS acl
      LEFT JOIN pg_roles AS grantor ON grantor.oid = acl.grantor
      LEFT JOIN pg_roles AS grantee ON grantee.oid = acl.grantee
      ORDER BY 1
    ) = ARRAY(
      SELECT format('%s:%s:%s:f', e.owner_name, e.grantee_name, e.privilege_type)
      FROM expected_default_acl_grants AS e
      WHERE e.owner_name = owner_role.rolname
        AND e.objtype = d.defaclobjtype
      ORDER BY 1
    )
), public_catalog AS (
  SELECT
    to_regnamespace('public') AS public_oid,
    (SELECT count(*) FROM pg_default_acl
      WHERE defaclnamespace = to_regnamespace('public')) AS default_acl_count,
    (SELECT count(*) FROM managed_default_acls) AS managed_acl_count,
    (SELECT count(*) FROM pg_depend
      WHERE refclassid = 'pg_namespace'::regclass
        AND refobjid = to_regnamespace('public')) AS public_dependency_count,
    EXISTS (
      SELECT 1 FROM pg_depend
      WHERE refclassid = 'pg_namespace'::regclass
        AND refobjid = to_regnamespace('public')
        AND classid = 'pg_default_acl'::regclass
        AND deptype = 'a'
        AND EXISTS (SELECT 1 FROM managed_default_acls WHERE oid = pg_depend.objid)
    ) AS has_managed_dependency
)
SELECT EXISTS (
         SELECT 1 FROM pg_namespace
          WHERE nspname NOT LIKE 'pg\_%'
            AND nspname NOT IN ('information_schema', 'public', 'supabase_migrations')
            AND nspname <> ALL (string_to_array(:'managed_schemas', ','))
       ) = false
       AND public_oid IS NOT NULL
       AND (
         (default_acl_count = 0 AND public_dependency_count = 0)
         OR (
           default_acl_count = 6
           AND managed_acl_count = 6
           AND public_dependency_count = 6
           AND has_managed_dependency
           AND NOT EXISTS (
             SELECT 1 FROM pg_depend
             WHERE refclassid = 'pg_namespace'::regclass
               AND refobjid = public_oid
               AND NOT (
                 classid = 'pg_default_acl'::regclass
                 AND deptype = 'a'
                 AND EXISTS (SELECT 1 FROM managed_default_acls WHERE oid = pg_depend.objid)
               )
           )
         )
       ) AS empty_target
FROM public_catalog \gset
