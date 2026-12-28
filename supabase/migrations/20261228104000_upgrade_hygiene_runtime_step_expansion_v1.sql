-- Keep runtime workflow step expansion from invalidating the template definition
-- pinned by the run. Ordinary template edits continue to refresh the checksum.
BEGIN;
SET LOCAL lock_timeout = '10s';
SET search_path TO public, extensions, pg_temp;

CREATE OR REPLACE FUNCTION public.workflow_template_steps_refresh_checksum_stmt_v1()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $$
DECLARE
  v_new_table TEXT := NULL;
  v_old_table TEXT := NULL;
  v_sql_parts TEXT[] := ARRAY[]::text[];
  v_sql TEXT;
  v_template_id UUID;
  v_runtime_run_id UUID;
  v_runtime_template_id UUID;
  v_runtime_status TEXT;
  v_runtime_setting TEXT := NULLIF(btrim(current_setting('app.workflow_run_id', TRUE)), '');
BEGIN
  -- A session hint is usable only when it names a real, non-terminal run. A
  -- malformed or missing hint leaves the normal checksum path fail-closed.
  IF v_runtime_setting IS NOT NULL AND pg_input_is_valid(v_runtime_setting, 'uuid') THEN
    v_runtime_run_id := v_runtime_setting::UUID;
    SELECT workflow_template_id, lower(COALESCE(workflow_status, ''))
      INTO v_runtime_template_id, v_runtime_status
      FROM public.workflow_runs
     WHERE id = v_runtime_run_id;
    IF NOT FOUND THEN
      v_runtime_run_id := NULL;
      v_runtime_template_id := NULL;
      v_runtime_status := NULL;
    END IF;
  END IF;

  IF TG_NARGS >= 1 THEN
    v_new_table := NULLIF(btrim(TG_ARGV[0]), '');
    IF lower(COALESCE(v_new_table, '')) = 'null' THEN
      v_new_table := NULL;
    END IF;
  END IF;
  IF TG_NARGS >= 2 THEN
    v_old_table := NULLIF(btrim(TG_ARGV[1]), '');
    IF lower(COALESCE(v_old_table, '')) = 'null' THEN
      v_old_table := NULL;
    END IF;
  END IF;

  IF v_new_table IS NOT NULL THEN
    v_sql_parts := array_append(v_sql_parts, format('SELECT workflow_template_id FROM %I', v_new_table));
  END IF;
  IF v_old_table IS NOT NULL THEN
    v_sql_parts := array_append(v_sql_parts, format('SELECT workflow_template_id FROM %I', v_old_table));
  END IF;
  IF array_length(v_sql_parts, 1) IS NULL THEN
    RETURN NULL;
  END IF;

  v_sql := 'SELECT DISTINCT workflow_template_id FROM (' || array_to_string(v_sql_parts, ' UNION ') ||
    ') AS t WHERE workflow_template_id IS NOT NULL';
  FOR v_template_id IN EXECUTE v_sql LOOP
    IF v_runtime_run_id IS NOT NULL
       AND v_runtime_template_id = v_template_id
       AND v_runtime_status IN ('pending', 'in_progress', 'running', 'queued', 'waiting', 'continue') THEN
      CONTINUE;
    END IF;
    PERFORM public.workflow_refresh_steps_checksum(v_template_id);
  END LOOP;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.workflow_template_steps_refresh_checksum_stmt_v1() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.workflow_template_steps_refresh_checksum_stmt_v1() TO authenticated, service_role;

COMMIT;
