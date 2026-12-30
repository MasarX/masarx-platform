-- OPS-01: row-driven personal-data retention enforcement.
-- Policies are data rows validated at write time. The worker is service-only,
-- bounded, idempotent, and preserves held or referenced shared records.

BEGIN;
SET LOCAL lock_timeout = '30s';
SET LOCAL search_path = public, extensions, pg_temp;

CREATE TABLE IF NOT EXISTS public.retention_policy_rules (
  rule_key TEXT PRIMARY KEY,
  category TEXT NOT NULL,
  relation_name TEXT NOT NULL,
  timestamp_column TEXT NOT NULL,
  retention_days INTEGER NOT NULL CHECK (retention_days BETWEEN 0 AND 2190),
  state_column TEXT,
  state_values TEXT[] NOT NULL DEFAULT '{}',
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  schema_version INTEGER NOT NULL DEFAULT 1 CHECK (schema_version = 1),
  config JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(config) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS retention_policy_rules_enabled_idx
  ON public.retention_policy_rules (enabled, category, rule_key);

INSERT INTO public.schema_registry (category, version, schema, description, examples, is_active)
VALUES (
  'retention_policy', 1,
  '{"type":"object","required":["rule_key","category","relation_name","timestamp_column","retention_days"],"properties":{"rule_key":{"type":"string","pattern":"^[a-z][a-z0-9_]{1,100}$"},"category":{"type":"string"},"relation_name":{"type":"string"},"timestamp_column":{"type":"string"},"retention_days":{"type":"integer","minimum":0,"maximum":2190},"state_column":{"type":["string","null"]},"state_values":{"type":"array","items":{"type":"string"}},"config":{"type":"object"}}}'::jsonb,
  'OPS-01 schema for row-driven retention rules. Database trigger validates relation and column contracts.',
  '[{"rule_key":"demo_requests","category":"demo_requests","relation_name":"public.marketing_demo_requests","timestamp_column":"created_at","retention_days":30}]'::jsonb,
  TRUE
)
ON CONFLICT (category, version) DO UPDATE SET schema = EXCLUDED.schema,
  description = EXCLUDED.description, examples = EXCLUDED.examples, is_active = TRUE;
UPDATE public.schema_registry SET is_active = (version = 1) WHERE category = 'retention_policy';

CREATE TABLE IF NOT EXISTS public.retention_legal_holds (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  relation_name TEXT NOT NULL,
  record_id UUID NOT NULL,
  organization_id UUID,
  reason TEXT NOT NULL CHECK (btrim(reason) <> ''),
  starts_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  ends_at TIMESTAMPTZ,
  released_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (ends_at IS NULL OR ends_at > starts_at)
);
CREATE INDEX IF NOT EXISTS retention_legal_holds_lookup_idx
  ON public.retention_legal_holds (relation_name, record_id, organization_id)
  WHERE released_at IS NULL;

CREATE TABLE IF NOT EXISTS public.retention_erasure_replay (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  relation_name TEXT NOT NULL,
  record_id UUID NOT NULL,
  organization_id UUID,
  erased_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  replayed_at TIMESTAMPTZ,
  UNIQUE (relation_name, record_id)
);
CREATE INDEX IF NOT EXISTS retention_erasure_replay_pending_idx
  ON public.retention_erasure_replay (erased_at)
  WHERE replayed_at IS NULL;

ALTER TABLE public.retention_policy_rules ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.retention_policy_rules FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.retention_policy_rules TO service_role;
CREATE POLICY retention_policy_rules_service_policy ON public.retention_policy_rules
  FOR ALL TO service_role USING (TRUE) WITH CHECK (TRUE);

ALTER TABLE public.retention_legal_holds ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.retention_legal_holds FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.retention_legal_holds TO service_role;
CREATE POLICY retention_legal_holds_service_policy ON public.retention_legal_holds
  FOR ALL TO service_role USING (TRUE) WITH CHECK (TRUE);

ALTER TABLE public.retention_erasure_replay ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.retention_erasure_replay FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.retention_erasure_replay TO service_role;
CREATE POLICY retention_erasure_replay_service_policy ON public.retention_erasure_replay
  FOR ALL TO service_role USING (TRUE) WITH CHECK (TRUE);

CREATE OR REPLACE FUNCTION public.validate_retention_policy_rule_v1()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO pg_catalog, public, pg_temp
AS $function$
DECLARE
  v_rel regclass;
BEGIN
  IF NEW.rule_key !~ '^[a-z][a-z0-9_]{1,100}$'
     OR NEW.category !~ '^[a-z][a-z0-9_]{1,100}$'
     OR NEW.relation_name !~ '^public\.[a-z][a-z0-9_]{0,62}$'
     OR NEW.timestamp_column !~ '^[a-z][a-z0-9_]{0,62}$'
     OR NEW.state_column IS NOT NULL AND NEW.state_column !~ '^[a-z][a-z0-9_]{0,62}$' THEN
    RAISE EXCEPTION 'retention rule identifiers are invalid' USING ERRCODE = '22023';
  END IF;
  IF NEW.enabled THEN
    v_rel := to_regclass(NEW.relation_name);
    IF v_rel IS NULL THEN
      RAISE EXCEPTION 'retention rule relation does not exist: %', NEW.relation_name USING ERRCODE = '22023';
    END IF;
    IF NOT EXISTS (
      SELECT 1
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.oid = v_rel AND n.nspname = 'public' AND c.relkind IN ('r', 'p')
    ) THEN
      RAISE EXCEPTION 'retention rule relation is not a public table: %', NEW.relation_name USING ERRCODE = '22023';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = split_part(NEW.relation_name, '.', 1)
        AND table_name = split_part(NEW.relation_name, '.', 2)
        AND column_name = NEW.timestamp_column
    ) THEN
      RAISE EXCEPTION 'retention rule timestamp column does not exist: %.%', NEW.relation_name, NEW.timestamp_column USING ERRCODE = '22023';
    END IF;
    IF NEW.state_column IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = split_part(NEW.relation_name, '.', 1)
        AND table_name = split_part(NEW.relation_name, '.', 2)
        AND column_name = NEW.state_column
    ) THEN
      RAISE EXCEPTION 'retention rule state column does not exist: %.%', NEW.relation_name, NEW.state_column USING ERRCODE = '22023';
    END IF;
  END IF;
  IF NEW.state_column IS NULL AND cardinality(NEW.state_values) > 0 THEN
    RAISE EXCEPTION 'state_values requires state_column' USING ERRCODE = '22023';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END;
$function$;

CREATE TRIGGER retention_policy_rules_validate
  BEFORE INSERT OR UPDATE ON public.retention_policy_rules
  FOR EACH ROW EXECUTE FUNCTION public.validate_retention_policy_rule_v1();

CREATE OR REPLACE FUNCTION public.retention_is_held_v1(
  p_relation_name TEXT,
  p_record_id UUID,
  p_organization_id UUID DEFAULT NULL
)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SET search_path TO pg_catalog, public, pg_temp
AS $function$
  SELECT EXISTS (
    SELECT 1
    FROM public.retention_legal_holds h
    WHERE h.relation_name = p_relation_name
      AND h.record_id = p_record_id
      AND h.released_at IS NULL
      AND (h.starts_at <= now())
      AND (h.ends_at IS NULL OR h.ends_at > now())
      AND (h.organization_id IS NULL OR h.organization_id = p_organization_id)
  );
$function$;

CREATE OR REPLACE FUNCTION public.retention_is_shared_v1(p_relation regclass, p_record_id UUID)
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SET search_path TO pg_catalog, public, pg_temp
AS $function$
DECLARE
  v_fk RECORD;
  v_exists BOOLEAN;
BEGIN
  FOR v_fk IN
    SELECT n.nspname AS child_schema, c.relname AS child_table,
           a.attname AS child_column
    FROM pg_constraint f
    JOIN pg_class c ON c.oid = f.conrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_attribute a ON a.attrelid = f.conrelid AND a.attnum = f.conkey[1]
    JOIN pg_attribute target ON target.attrelid = f.confrelid AND target.attnum = f.confkey[1]
    WHERE f.contype = 'f' AND f.confrelid = p_relation
      AND cardinality(f.conkey) = 1 AND cardinality(f.confkey) = 1
      AND target.attname = 'id'
      AND c.relkind IN ('r', 'p')
  LOOP
    EXECUTE format('SELECT EXISTS (SELECT 1 FROM %I.%I WHERE %I = $1)',
      v_fk.child_schema, v_fk.child_table, v_fk.child_column)
      INTO v_exists USING p_record_id;
    IF v_exists THEN RETURN TRUE; END IF;
  END LOOP;
  RETURN FALSE;
END;
$function$;

CREATE OR REPLACE FUNCTION public.retention_delete_batch_v1(
  p_schema TEXT,
  p_table TEXT,
  p_timestamp_column TEXT,
  p_state_column TEXT,
  p_state_key TEXT,
  p_state_values TEXT[],
  p_relation_name TEXT,
  p_now TIMESTAMPTZ,
  p_retention_days INTEGER,
  p_limit INTEGER
)
RETURNS TABLE (relation_name TEXT, id UUID, organization_id UUID)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO pg_catalog, public, pg_temp
SET lock_timeout TO '5s'
AS $function$
DECLARE
  v_relation regclass;
BEGIN
  IF p_schema !~ '^[a-z][a-z0-9_]{0,62}$'
     OR p_table !~ '^[a-z][a-z0-9_]{0,62}$'
     OR p_schema <> 'public'
     OR p_timestamp_column !~ '^[a-z][a-z0-9_]{0,62}$'
     OR p_state_column IS NOT NULL AND p_state_column !~ '^[a-z][a-z0-9_]{0,62}$'
     OR p_relation_name <> (p_schema || '.' || p_table)
     OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 50000 THEN
    RAISE EXCEPTION 'Retention delete target failed identifier screening' USING ERRCODE = '22023';
  END IF;
  v_relation := to_regclass(p_relation_name);
  IF NOT EXISTS (
    SELECT 1 FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.oid = v_relation AND n.nspname = p_schema AND c.relname = p_table AND c.relkind IN ('r', 'p')
  ) THEN
    RAISE EXCEPTION 'Retention delete target failed catalog screening: %', p_relation_name USING ERRCODE = '22023';
  END IF;
  IF p_state_column IS NULL THEN
    RETURN QUERY EXECUTE format($sql$
      WITH doomed AS (
        SELECT t.tableoid, t.ctid, t.id
        FROM %I.%I t
        WHERE t.%I <= $1 - make_interval(days => $3)
          AND TRUE
          AND NOT public.retention_is_held_v1($2, t.id,
              NULLIF(to_jsonb(t)->>'organization_id', '')::uuid)
          AND NOT public.retention_is_shared_v1($2::regclass, t.id)
        ORDER BY t.%I, t.id
        LIMIT $5
        FOR UPDATE SKIP LOCKED
      )
      DELETE FROM %I.%I t USING doomed d
      WHERE t.tableoid = d.tableoid AND t.ctid = d.ctid
      RETURNING t.tableoid::regclass::text, t.id,
                NULLIF(to_jsonb(t)->>'organization_id', '')::uuid
    $sql$, p_schema, p_table, p_timestamp_column, p_timestamp_column, p_schema, p_table)
      USING p_now, p_relation_name, p_retention_days, p_state_values, p_limit;
  ELSIF p_state_key IS NOT NULL THEN
    RETURN QUERY EXECUTE format($sql$
      WITH doomed AS (
        SELECT t.tableoid, t.ctid, t.id
        FROM %I.%I t
        WHERE t.%I <= $1 - make_interval(days => $3)
          AND (t.%I->>%L) = ANY($4::text[])
          AND NOT public.retention_is_held_v1($2, t.id,
              NULLIF(to_jsonb(t)->>'organization_id', '')::uuid)
          AND NOT public.retention_is_shared_v1($2::regclass, t.id)
        ORDER BY t.%I, t.id
        LIMIT $5
        FOR UPDATE SKIP LOCKED
      )
      DELETE FROM %I.%I t USING doomed d
      WHERE t.tableoid = d.tableoid AND t.ctid = d.ctid
      RETURNING t.tableoid::regclass::text, t.id,
                NULLIF(to_jsonb(t)->>'organization_id', '')::uuid
    $sql$, p_schema, p_table, p_timestamp_column, p_state_column, p_state_key,
      p_timestamp_column, p_schema, p_table)
      USING p_now, p_relation_name, p_retention_days, p_state_values, p_limit;
  ELSE
    RETURN QUERY EXECUTE format($sql$
      WITH doomed AS (
        SELECT t.tableoid, t.ctid, t.id
        FROM %I.%I t
        WHERE t.%I <= $1 - make_interval(days => $3)
          AND t.%I::text = ANY($4::text[])
          AND NOT public.retention_is_held_v1($2, t.id,
              NULLIF(to_jsonb(t)->>'organization_id', '')::uuid)
          AND NOT public.retention_is_shared_v1($2::regclass, t.id)
        ORDER BY t.%I, t.id
        LIMIT $5
        FOR UPDATE SKIP LOCKED
      )
      DELETE FROM %I.%I t USING doomed d
      WHERE t.tableoid = d.tableoid AND t.ctid = d.ctid
      RETURNING t.tableoid::regclass::text, t.id,
                NULLIF(to_jsonb(t)->>'organization_id', '')::uuid
    $sql$, p_schema, p_table, p_timestamp_column, p_state_column,
      p_timestamp_column, p_schema, p_table)
      USING p_now, p_relation_name, p_retention_days, p_state_values, p_limit;
  END IF;
END;
$function$;

CREATE OR REPLACE FUNCTION public.run_retention_enforcement_v1(
  p_limit INTEGER DEFAULT 1000,
  p_now TIMESTAMPTZ DEFAULT now()
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO pg_catalog, public, pg_temp
SET lock_timeout TO '5s'
AS $function$
DECLARE
  v_rule RECORD;
  v_deleted_row RECORD;
  v_now TIMESTAMPTZ := COALESCE(p_now, now());
  v_deleted BIGINT := 0;
  v_rule_deleted BIGINT;
  v_address BIGINT := 0;
  v_address_row RECORD;
  v_relation regclass;
  v_schema TEXT;
  v_table TEXT;
  v_counts JSONB := '{}'::jsonb;
BEGIN
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 50000 THEN
    RAISE EXCEPTION 'Retention enforcement batch must be between 1 and 50000' USING ERRCODE = '22023';
  END IF;

  FOR v_rule IN SELECT * FROM public.retention_policy_rules WHERE enabled ORDER BY rule_key LOOP
    v_rule_deleted := 0;
    v_relation := to_regclass(v_rule.relation_name);
    SELECT n.nspname, c.relname INTO v_schema, v_table
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.oid = v_relation AND n.nspname = 'public' AND c.relkind IN ('r', 'p');
    IF v_relation IS NULL OR v_schema IS NULL THEN
      RAISE EXCEPTION 'enabled retention relation disappeared: %', v_rule.relation_name USING ERRCODE = 'XX001';
    END IF;
    FOR v_deleted_row IN
      SELECT * FROM public.retention_delete_batch_v1(
        v_schema,
        v_table,
        v_rule.timestamp_column,
        v_rule.state_column,
        CASE WHEN v_rule.config ? 'state_key' THEN v_rule.config->>'state_key' END,
        v_rule.state_values,
        v_rule.relation_name,
        v_now,
        v_rule.retention_days,
        p_limit
      )
    LOOP
      INSERT INTO public.retention_erasure_replay(relation_name, record_id, organization_id, erased_at)
      VALUES (v_deleted_row.relation_name, v_deleted_row.id, v_deleted_row.organization_id, v_now)
      ON CONFLICT (relation_name, record_id) DO UPDATE SET erased_at = EXCLUDED.erased_at, replayed_at = NULL;
      v_deleted := v_deleted + 1;
      v_rule_deleted := v_rule_deleted + 1;
    END LOOP;
    v_counts := v_counts || jsonb_build_object(v_rule.rule_key, v_rule_deleted);
  END LOOP;

  IF to_regprocedure('public.cleanup_expired_address_code_registry_v1(integer,timestamptz)') IS NOT NULL THEN
    FOR v_address_row IN
      SELECT r.id
      FROM public.address_code_registry r
      WHERE r.expires_at IS NOT NULL AND r.expires_at <= v_now
        AND NOT public.retention_is_held_v1('public.address_code_registry', r.id, NULL)
        AND NOT public.retention_is_shared_v1('public.address_code_registry'::regclass, r.id)
      ORDER BY r.expires_at, r.id
      LIMIT p_limit
      FOR UPDATE SKIP LOCKED
    LOOP
      DELETE FROM public.address_code_registry WHERE id = v_address_row.id;
      IF FOUND THEN
        INSERT INTO public.retention_erasure_replay(relation_name, record_id, erased_at)
        VALUES ('public.address_code_registry', v_address_row.id, v_now)
        ON CONFLICT (relation_name, record_id) DO UPDATE
          SET erased_at = EXCLUDED.erased_at, replayed_at = NULL;
        v_address := v_address + 1;
      END IF;
    END LOOP;
    v_counts := v_counts || jsonb_build_object('address_code_registry', v_address);
  END IF;

  RETURN jsonb_build_object('status', 'completed', 'deleted', v_deleted + v_address, 'by_rule', v_counts, 'as_of', v_now);
END;
$function$;

REVOKE ALL ON FUNCTION public.run_retention_enforcement_v1(INTEGER, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.run_retention_enforcement_v1(INTEGER, TIMESTAMPTZ) TO service_role;
REVOKE ALL ON FUNCTION public.retention_delete_batch_v1(TEXT,TEXT,TEXT,TEXT,TEXT,TEXT[],TEXT,TIMESTAMPTZ,INTEGER,INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.retention_delete_batch_v1(TEXT,TEXT,TEXT,TEXT,TEXT,TEXT[],TEXT,TIMESTAMPTZ,INTEGER,INTEGER) TO service_role;
REVOKE ALL ON FUNCTION public.retention_is_held_v1(TEXT, UUID, UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.retention_is_shared_v1(REGCLASS, UUID) FROM PUBLIC, anon, authenticated;

-- Only rows whose relation exists are enabled. This keeps the policy catalog
-- complete across installations that omit optional product modules.
INSERT INTO public.retention_policy_rules
  (rule_key, category, relation_name, timestamp_column, retention_days, state_column, state_values, enabled, config)
SELECT x.rule_key, x.category, x.relation_name, x.timestamp_column, x.retention_days,
       x.state_column, x.state_values, to_regclass(x.relation_name) IS NOT NULL, x.config
FROM (VALUES
  ('staff_contacts','staff_contacts','public.recipients','updated_at',90,NULL::text,ARRAY[]::text[],'{}'::jsonb),
  ('demo_requests','demo_requests','public.marketing_demo_requests','created_at',30,NULL::text,ARRAY[]::text[],'{"terminal":"all"}'::jsonb),
  ('address_code_registry','shipments','public.address_code_registry','expires_at',0,NULL::text,ARRAY[]::text[],'{"explicit_expiry":true}'::jsonb),
  ('signup_rejected','demo_requests','public.tenant_signup_requests','updated_at',30,'status',ARRAY['rejected'],'{}'::jsonb),
  ('signup_approved','demo_requests','public.tenant_signup_requests','updated_at',90,'status',ARRAY['approved'],'{}'::jsonb),
  ('driver_applicants','driver_applicants','public.marketplace_participant_requests','updated_at',90,'status',ARRAY['withdrawn','rejected'],'{}'::jsonb),
  ('driver_health','driver_health','public.fieldops_v2_pre_shift_passes','created_at',30,NULL::text,ARRAY[]::text[],'{}'::jsonb),
  ('field_incidents','field_incidents','public.fieldops_v2_incidents','created_at',365,'metadata',ARRAY['closed','resolved'],'{"state_key":"retention_state"}'::jsonb),
  ('bank_accounts','bank_accounts','public.bank_accounts','updated_at',90,'is_active',ARRAY['false'],'{"preserve_reconciled":true}'::jsonb),
  ('support_feedback','support_feedback','public.feedback_events','submitted_at',90,NULL::text,ARRAY[]::text[],'{}'::jsonb),
  ('marketplace_disputes','marketplace','public.marketplace_disputes','updated_at',365,'status',ARRAY['resolved','rejected'],'{}'::jsonb),
  ('message_templates','communications','public.message_templates','updated_at',365,'archived',ARRAY['true'],'{}'::jsonb),
  ('audit_metadata','audit_metadata','public.audit_table_changes','created_at',90,NULL::text,ARRAY[]::text[],'{}'::jsonb),
  ('settings_metadata','audit_metadata','public.settings_resolution_log','resolved_at',90,NULL::text,ARRAY[]::text[],'{}'::jsonb),
  ('communications','communications','public.comms_attempts','timestamp',90,'status',ARRAY['delivered','failed','cancelled'],'{}'::jsonb)
) AS x(rule_key,category,relation_name,timestamp_column,retention_days,state_column,state_values,config)
ON CONFLICT (rule_key) DO UPDATE SET category = EXCLUDED.category,
  relation_name = EXCLUDED.relation_name, timestamp_column = EXCLUDED.timestamp_column,
  retention_days = EXCLUDED.retention_days, state_column = EXCLUDED.state_column,
  state_values = EXCLUDED.state_values, enabled = EXCLUDED.enabled, config = EXCLUDED.config;

INSERT INTO public.retention_policy_rules
  (rule_key, category, relation_name, timestamp_column, retention_days, enabled, config)
VALUES
  ('shipment_records','shipments','public.shipments','created_at',365,FALSE,'{"catalog_only":true,"reason":"requires terminal shipment lifecycle and artifact ownership"}'),
  ('driver_emergency_contacts','driver_contacts','public.driver_profiles','updated_at',7,FALSE,'{"catalog_only":true,"reason":"requires metadata projection redaction"}'),
  ('driver_operations','driver_operations','public.driver_compliance_events','created_at',365,FALSE,'{"catalog_only":true,"reason":"uses partition policy and operational closure"}'),
  ('sign_in_audit','sign_in_audit','public.audit_events','created_at',90,FALSE,'{"catalog_only":true,"reason":"provider and FK-protected audit path"}'),
  ('automation_qa','automation_qa','public.qa_runs','created_at',90,FALSE,'{"catalog_only":true,"reason":"external evidence custody must be resolved"}')
ON CONFLICT (rule_key) DO UPDATE SET category = EXCLUDED.category,
  relation_name = EXCLUDED.relation_name, timestamp_column = EXCLUDED.timestamp_column,
  retention_days = EXCLUDED.retention_days, enabled = EXCLUDED.enabled, config = EXCLUDED.config;

COMMENT ON TABLE public.retention_policy_rules IS 'Schema-validated row-driven retention rules. Disabled optional relations remain catalogued.';
COMMENT ON TABLE public.retention_legal_holds IS 'Scoped legal holds checked before every retention delete.';
COMMENT ON TABLE public.retention_erasure_replay IS 'Minimal append-only replay ledger preventing erased rows from returning after restore.';

SELECT cron.schedule('retention_enforcement_worker_daily', '23 2 * * *',
  'SELECT public.run_retention_enforcement_v1(5000, now())');

COMMIT;
