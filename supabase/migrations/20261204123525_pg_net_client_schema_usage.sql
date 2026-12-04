DO $$
BEGIN
  BEGIN
    REVOKE USAGE ON SCHEMA net FROM anon, authenticated;
  EXCEPTION WHEN insufficient_privilege THEN
    -- The platform can own the schema. Report effective grants below.
    NULL;
  END;

  RAISE NOTICE 'pg_net schema USAGE after revoke: anon=%, authenticated=%',
    has_schema_privilege('anon', 'net', 'USAGE'),
    has_schema_privilege('authenticated', 'net', 'USAGE');
END;
$$;
