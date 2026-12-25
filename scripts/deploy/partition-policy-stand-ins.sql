-- Give every partition in :names the trusted executor policy that the migration alters. A partition
-- that is gone gets an empty stand-in table. With :remove on, take back exactly what was added here.
BEGIN;
SET LOCAL lock_timeout = '10s';
SET LOCAL statement_timeout = '60s';
SET LOCAL search_path = pg_catalog;
SELECT set_config('deploy.stand_in_names', :'names', true), set_config('deploy.stand_in_remove', :'remove', true) \g /dev/null
DO $stand_ins$
DECLARE
  marker CONSTANT text := 'deploy stand-in for list_read_access_once_per_statement_v1';
  partition_name text;
  relation regclass;
BEGIN
  FOREACH partition_name IN ARRAY string_to_array(current_setting('deploy.stand_in_names'), ' ') LOOP
    relation := to_regclass(format('public.%I', partition_name));
    IF current_setting('deploy.stand_in_remove')::boolean THEN
      IF obj_description(relation, 'pg_class') = marker THEN
        EXECUTE format('DROP TABLE public.%I', partition_name);
      ELSIF EXISTS (SELECT FROM pg_policy WHERE polrelid = relation AND polname = 'ui_rpc_executor_trusted'
          AND obj_description(oid, 'pg_policy') = marker) THEN
        EXECUTE format('DROP POLICY ui_rpc_executor_trusted ON public.%I', partition_name);
      END IF;
      CONTINUE;
    END IF;
    IF relation IS NULL THEN
      EXECUTE format('CREATE TABLE public.%I ()', partition_name);
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC, anon, authenticated, service_role', partition_name);
      EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', partition_name);
      EXECUTE format('COMMENT ON TABLE public.%I IS %L', partition_name, marker);
      relation := to_regclass(format('public.%I', partition_name));
    END IF;
    IF NOT EXISTS (SELECT FROM pg_policy WHERE polrelid = relation AND polname = 'ui_rpc_executor_trusted') THEN
      EXECUTE format('CREATE POLICY ui_rpc_executor_trusted ON public.%I TO ui_rpc_executor USING (false)', partition_name);
      EXECUTE format('COMMENT ON POLICY ui_rpc_executor_trusted ON public.%I IS %L', partition_name, marker);
    END IF;
  END LOOP;
END
$stand_ins$;
SELECT concat_ws(' ', 'partition_stand_ins',
  'tables=' || (SELECT count(*) FROM pg_description WHERE classoid = 'pg_class'::regclass
    AND description = 'deploy stand-in for list_read_access_once_per_statement_v1'),
  'policies=' || (SELECT count(*) FROM pg_description WHERE classoid = 'pg_policy'::regclass
    AND description = 'deploy stand-in for list_read_access_once_per_statement_v1'));
COMMIT;
