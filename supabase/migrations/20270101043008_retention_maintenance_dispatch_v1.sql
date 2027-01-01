-- OPS-01: use the existing ops tick. Neither a task nor a rule is activated here.
BEGIN;
SET LOCAL lock_timeout = '30s';
SET LOCAL search_path TO pg_catalog, public, pg_temp;

-- Enabling a manual batch must never implicitly authorize recurring deletion.
ALTER TABLE public.retention_policy_rules
  ADD COLUMN maintenance_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  ADD CONSTRAINT retention_maintenance_target_ck CHECK (
    NOT maintenance_enabled OR (
      rule_key <> 'address_code_registry' AND relation_name <> 'public.address_code_registry'
      AND NOT config ? 'catalog_only'
    )
  );
CREATE INDEX retention_maintenance_ready_idx ON public.retention_policy_rules (rule_key)
  WHERE enabled AND maintenance_enabled;

-- Lock, cursor and counts commit atomically with the screened deletes and replay events.
CREATE TABLE public.retention_maintenance_checkpoint (
  singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
  last_rule_key TEXT NOT NULL DEFAULT '',
  last_dispatch_at TIMESTAMPTZ,
  settings_version_id UUID,
  attempted INTEGER NOT NULL DEFAULT 0,
  reserved INTEGER NOT NULL DEFAULT 0,
  deleted INTEGER NOT NULL DEFAULT 0,
  errors INTEGER NOT NULL DEFAULT 0
);
SELECT public.enforce_service_only_rls_v1('public.retention_maintenance_checkpoint'::regclass);
REVOKE ALL ON TABLE public.retention_maintenance_checkpoint FROM service_role;
GRANT SELECT ON TABLE public.retention_maintenance_checkpoint TO service_role;
INSERT INTO public.retention_maintenance_checkpoint DEFAULT VALUES;

-- Extend the existing draft-07 task schema only for the reserved task or handler.
-- The same immutable bounds apply even if the registry is edited after approval.
CREATE FUNCTION public.retention_maintenance_schema_v1()
RETURNS JSONB LANGUAGE sql IMMUTABLE
SET search_path TO pg_catalog, pg_temp
AS $function$
  SELECT '{
    "type":"object","additionalProperties":false,
    "required":["task_key","handler_key","enabled","arguments"],
    "properties":{
      "task_key":{"const":"retention_dispatch"},
      "handler_key":{"const":"ops_maintenance_retention_v1"},
      "enabled":{"type":"boolean"},
      "arguments":{
        "type":"object","additionalProperties":false,
        "required":["rule_budget","row_budget"],
        "properties":{
          "rule_budget":{"type":"integer","minimum":1,"maximum":16},
          "row_budget":{"type":"integer","minimum":1,"maximum":1000}
        }
      }
    }
  }'::jsonb;
$function$;
REVOKE ALL ON FUNCTION public.retention_maintenance_schema_v1() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.retention_maintenance_schema_v1() TO service_role;

UPDATE public.schema_registry
SET schema = jsonb_set(schema, '{properties,tasks,items}',
  (schema #> '{properties,tasks,items}') || jsonb_build_object(
    'if', '{"anyOf":[
      {"required":["task_key"],"properties":{"task_key":{"const":"retention_dispatch"}}},
      {"required":["handler_key"],"properties":{"handler_key":{"const":"ops_maintenance_retention_v1"}}}
    ]}'::jsonb,
    'then', public.retention_maintenance_schema_v1()))
WHERE category = 'ops_maintenance_policy' AND version = 1 AND is_active;

-- Registry presence alone does not validate settings writes. Check both the
-- version being published and the actual task supplied by dynamic dispatch.
CREATE FUNCTION public.retention_maintenance_task_v1(p_policy JSONB)
RETURNS JSONB LANGUAGE plpgsql IMMUTABLE
SET search_path TO pg_catalog, pg_temp
AS $function$
DECLARE
  v_schema JSONB := public.retention_maintenance_schema_v1()->'properties';
  v_task JSONB;
  v_arg TEXT;
  v_spec JSONB;
  v_value JSONB;
BEGIN
  IF jsonb_typeof(p_policy->'tasks') IS DISTINCT FROM 'array' THEN
    RETURN NULL;
  END IF;
  SELECT t INTO v_task FROM jsonb_array_elements(p_policy->'tasks') t
    WHERE btrim(t->>'task_key') = v_schema #>> '{task_key,const}'
       OR btrim(t->>'handler_key') = v_schema #>> '{handler_key,const}'
    LIMIT 1;
  IF NOT FOUND THEN RETURN NULL; END IF;

  IF jsonb_typeof(p_policy->'enabled') IS DISTINCT FROM 'boolean'
     OR jsonb_typeof(v_task->'enabled') IS DISTINCT FROM 'boolean'
     OR v_task->'task_key' IS DISTINCT FROM v_schema #> '{task_key,const}'
     OR v_task->'handler_key' IS DISTINCT FROM v_schema #> '{handler_key,const}'
     OR v_task - ARRAY['task_key','handler_key','enabled','arguments'] <> '{}'
     OR jsonb_typeof(v_task->'arguments') IS DISTINCT FROM 'object'
     OR (v_task->'arguments') - ARRAY['rule_budget','row_budget'] <> '{}'
     OR EXISTS (
       SELECT FROM jsonb_array_elements(p_policy->'tasks') t
       WHERE btrim(t->>'task_key') = v_task->>'task_key'
          OR btrim(t->>'handler_key') = v_task->>'handler_key'
       OFFSET 1
     ) THEN
    RAISE EXCEPTION 'Invalid or duplicate retention maintenance task' USING ERRCODE = '22023';
  END IF;
  FOR v_arg, v_spec IN SELECT * FROM jsonb_each(v_schema #> '{arguments,properties}')
  LOOP
    v_value := v_task->'arguments'->v_arg;
    IF jsonb_typeof(v_value) IS DISTINCT FROM 'number'
       OR v_value < v_spec->'minimum' OR v_value > v_spec->'maximum'
       OR v_value::text !~ '^[0-9]+$' THEN
      RAISE EXCEPTION 'Invalid retention maintenance %', v_arg USING ERRCODE = '22023';
    END IF;
  END LOOP;
  RETURN v_task;
END;
$function$;
REVOKE ALL ON FUNCTION public.retention_maintenance_task_v1(JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.retention_maintenance_task_v1(JSONB) TO service_role;

CREATE FUNCTION public.guard_retention_maintenance_task_v1()
RETURNS TRIGGER LANGUAGE plpgsql
SET search_path TO pg_catalog, pg_temp
AS $function$
DECLARE
  v_row JSONB := to_jsonb(NEW);
  v_task JSONB := public.retention_maintenance_task_v1(v_row->TG_ARGV[0]);
BEGIN
  IF v_task IS NOT NULL THEN
    IF NEW.scope_type <> 'global' OR NEW.scope_id IS NOT NULL
       OR (TG_ARGV[0] = 'value' AND v_row->'schema_version' IS DISTINCT FROM '1'::jsonb) THEN
      RAISE EXCEPTION 'Retention maintenance requires global policy v1' USING ERRCODE = '22023';
    END IF;
    IF v_task->'enabled' = 'true' AND
       (current_user <> 'postgres' OR coalesce(nullif(current_setting('role'), 'none'), session_user::text) <> 'postgres') THEN
      RAISE EXCEPTION 'Retention maintenance requires a trusted publisher' USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public.guard_retention_maintenance_task_v1() FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER guard_retention_maintenance_task
  BEFORE INSERT OR UPDATE OF category, scope_type, scope_id, schema_version, value ON public.settings_versions
  FOR EACH ROW WHEN (NEW.category = 'ops_maintenance_policy')
  EXECUTE FUNCTION public.guard_retention_maintenance_task_v1('value');
CREATE TRIGGER guard_retention_maintenance_cache
  BEFORE INSERT OR UPDATE OF category, scope_type, scope_id, cached_value, settings_version_id ON public.settings
  FOR EACH ROW WHEN (NEW.category = 'ops_maintenance_policy')
  EXECUTE FUNCTION public.guard_retention_maintenance_task_v1('cached_value');

-- Invoker only. The cron owner enters through run_ops_maintenance_worker().
CREATE FUNCTION public.ops_maintenance_retention_v1(p_task JSONB)
RETURNS JSONB LANGUAGE plpgsql SECURITY INVOKER
SET search_path TO pg_catalog, pg_temp
SET lock_timeout TO '5s'
AS $function$
DECLARE
  v_now CONSTANT TIMESTAMPTZ := statement_timestamp();
  v_policy JSONB;
  v_version UUID;
  v_interval INTEGER;
  v_last TIMESTAMPTZ;
  v_cursor TEXT;
  v_rules INTEGER;
  v_rows INTEGER;
  v_key TEXT;
  v_relation TEXT;
  v_limit INTEGER;
  v_attempted INTEGER := 0;
  v_reserved INTEGER := 0;
  v_deleted INTEGER := 0;
  v_errors INTEGER := 0;
BEGIN
  IF current_user <> 'postgres'
     OR coalesce(nullif(current_setting('role'), 'none'), session_user::text) <> 'postgres' THEN
    RETURN '{"status":"rejected","reason":"untrusted_role"}';
  END IF;

  SELECT s.cached_value, sv.id INTO v_policy, v_version
  FROM public.settings s
  JOIN public.settings_versions sv ON sv.id = s.settings_version_id AND sv.scope_hash = s.scope_hash
    AND sv.category = s.category AND sv.scope_type = s.scope_type AND sv.scope_id IS NULL
  JOIN public.schema_registry sr ON sr.category = sv.category AND sr.version = sv.schema_version
  WHERE s.category = 'ops_maintenance_policy' AND s.scope_type = 'global' AND s.scope_id IS NULL
    AND sv.approved_at <= v_now AND sv.effective_from <= v_now AND sv.effective_until IS NULL
    AND NOT sv.removes_override AND sv.value = s.cached_value
    AND (sv.approved_by IS NOT NULL OR btrim(sv.system_actor) <> '') AND btrim(sv.change_reason) <> ''
    AND sr.is_active AND sr.version = 1
    AND sr.schema #> '{properties,tasks,items,then}' = public.retention_maintenance_schema_v1()
  FOR SHARE OF s, sv, sr;
  IF NOT FOUND OR p_task IS NULL OR p_task IS DISTINCT FROM public.retention_maintenance_task_v1(v_policy)
     OR NOT EXISTS (
       SELECT FROM public.operation_handlers
       WHERE handler_key = 'ops_maintenance_retention_v1' AND handler_schema = 'public'
         AND handler_name = handler_key AND handler_version = 'v1' AND handler_signature = '(jsonb)'
         AND is_active FOR SHARE
     ) THEN
    RETURN '{"status":"rejected","reason":"invalid_policy"}';
  END IF;
  IF v_policy->'enabled' IS DISTINCT FROM 'true'::jsonb OR p_task->'enabled' IS DISTINCT FROM 'true'::jsonb THEN
    RETURN '{"status":"disabled"}';
  END IF;

  SELECT interval_seconds_config INTO v_interval
    FROM public.check_throttle('ops_maintenance_worker') WHERE should_run;
  IF v_interval IS NULL OR v_interval <= 0 THEN RETURN '{"status":"throttled"}'; END IF;

  SELECT last_rule_key, last_dispatch_at INTO v_cursor, v_last
    FROM public.retention_maintenance_checkpoint WHERE singleton FOR UPDATE SKIP LOCKED;
  IF NOT FOUND OR v_last + make_interval(secs => v_interval) > v_now THEN
    RETURN '{"status":"throttled"}';
  END IF;
  v_rows := (p_task #>> '{arguments,row_budget}')::integer;
  v_rules := least((p_task #>> '{arguments,rule_budget}')::integer, v_rows);

  -- Two bounded index ranges wrap once. Advance past empty, failed and busy
  -- rules too. Reserve the entire requested batch even if no rows are erased.
  FOR v_key IN
    SELECT rule_key FROM (
      (SELECT rule_key, 1 AS part FROM public.retention_policy_rules
       WHERE enabled AND maintenance_enabled AND rule_key > v_cursor
       ORDER BY rule_key LIMIT v_rules)
      UNION ALL
      (SELECT rule_key, 2 AS part FROM public.retention_policy_rules
       WHERE enabled AND maintenance_enabled AND rule_key <= v_cursor
       ORDER BY rule_key LIMIT v_rules)
    ) page ORDER BY part, rule_key LIMIT v_rules
  LOOP
    v_limit := (v_rows - v_reserved) / (v_rules - v_attempted);
    v_attempted := v_attempted + 1;
    v_reserved := v_reserved + v_limit;
    v_cursor := v_key;
    BEGIN
      SELECT relation_name INTO STRICT v_relation FROM public.retention_policy_rules
        WHERE rule_key = v_key AND enabled AND maintenance_enabled
          AND rule_key <> 'address_code_registry' AND NOT config ? 'catalog_only'
        FOR SHARE NOWAIT;
      IF to_regclass(v_relation) IS NULL OR to_regclass(v_relation) = 'public.address_code_registry'::regclass THEN
        RAISE EXCEPTION 'Invalid maintenance target';
      END IF;
      v_deleted := v_deleted + public.retention_delete_batch_v1(v_key, v_limit, v_now);
    EXCEPTION WHEN OTHERS THEN
      v_errors := v_errors + 1;
    END;
  END LOOP;

  UPDATE public.retention_maintenance_checkpoint
    SET last_rule_key = v_cursor, last_dispatch_at = v_now, settings_version_id = v_version,
        attempted = v_attempted, reserved = v_reserved, deleted = v_deleted, errors = v_errors
    WHERE singleton;
  RETURN jsonb_build_object('status', CASE WHEN v_errors > 0 THEN 'partial' ELSE 'completed' END,
    'attempted', v_attempted, 'reserved', v_reserved, 'deleted', v_deleted, 'errors', v_errors);
EXCEPTION
  WHEN invalid_parameter_value THEN RETURN '{"status":"rejected","reason":"invalid_policy"}';
  WHEN OTHERS THEN RETURN '{"status":"failed","reason":"dispatch_error"}';
END;
$function$;
REVOKE ALL ON FUNCTION public.ops_maintenance_retention_v1(JSONB) FROM PUBLIC, anon, authenticated, service_role;

INSERT INTO public.operation_handlers
  (handler_key, handler_schema, handler_name, handler_signature, handler_version, is_active, notes, doc_url)
VALUES ('ops_maintenance_retention_v1', 'public', 'ops_maintenance_retention_v1', '(jsonb)', 'v1', TRUE,
  'Opt-in retention through the screened batch. No caller supplied clock or targets.',
  'docs/product/standards/privacy/retention-schedule.md');

-- Preserve all other tasks, their order, custom settings and the global switch.
DO $seed$
DECLARE
  v_policy JSONB;
BEGIN
  SELECT s.cached_value INTO STRICT v_policy FROM public.settings s
    JOIN public.settings_versions sv ON sv.id = s.settings_version_id AND sv.scope_hash = s.scope_hash
    WHERE s.category = 'ops_maintenance_policy' AND s.scope_type = 'global' AND s.scope_id IS NULL
      AND sv.category = s.category AND sv.scope_type = s.scope_type AND sv.scope_id IS NULL
      AND sv.approved_at <= statement_timestamp() AND sv.effective_from <= statement_timestamp()
      AND sv.effective_until IS NULL AND sv.schema_version = 1 AND sv.value = s.cached_value
    FOR UPDATE OF s, sv;
  IF jsonb_typeof(v_policy->'tasks') IS DISTINCT FROM 'array'
     OR public.retention_maintenance_task_v1(v_policy) IS NOT NULL THEN
    RAISE EXCEPTION 'Unexpected retention maintenance policy baseline' USING ERRCODE = '22023';
  END IF;
  PERFORM public.upsert_settings_value_v1('ops_maintenance_policy', 'global', NULL,
    jsonb_insert(v_policy, '{tasks,-1}', '{
      "task_key":"retention_dispatch","handler_key":"ops_maintenance_retention_v1",
      "enabled":false,"arguments":{"rule_budget":4,"row_budget":100}
    }', TRUE),
    'migration:20270101043008_retention_maintenance_dispatch_v1.sql', 1,
    'Register disabled retention task on the existing maintenance tick');
END;
$seed$;

COMMIT;
