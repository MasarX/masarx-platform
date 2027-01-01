-- OPS-01: row-driven personal-data retention enforcement.
-- Policies are data rows validated at write time. The worker is service-only,
-- bounded and unscheduled. Only the existing address-code expiry is active.

BEGIN;
SET LOCAL lock_timeout = '30s';
SET LOCAL search_path = public, extensions, pg_temp;

-- Age alone cannot establish the end of operational need or an investigation.
ALTER TABLE public.recipients ADD COLUMN IF NOT EXISTS retention_closed_at TIMESTAMPTZ;
ALTER TABLE public.marketing_demo_requests ADD COLUMN IF NOT EXISTS retention_closed_at TIMESTAMPTZ;
ALTER TABLE public.fieldops_v2_incidents ADD COLUMN IF NOT EXISTS retention_closed_at TIMESTAMPTZ;

-- A reporter may insert an incident (including metadata), but never close it.
-- The same invariant applies to intake and recipient write paths.
CREATE OR REPLACE FUNCTION public.guard_retention_closure_v1()
RETURNS trigger LANGUAGE plpgsql
SET search_path TO pg_catalog, pg_temp
AS $function$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.retention_closed_at IS NOT NULL THEN
      RAISE EXCEPTION 'Retention closure cannot be supplied on intake' USING ERRCODE = '42501';
    END IF;
  ELSIF NEW.retention_closed_at IS DISTINCT FROM OLD.retention_closed_at THEN
    IF current_user NOT IN ('postgres', 'service_role')
       OR current_setting('role') NOT IN ('none', 'postgres', 'service_role') THEN
      RAISE EXCEPTION 'Retention closure requires a trusted writer' USING ERRCODE = '42501';
    END IF;
    IF NEW.retention_closed_at < OLD.created_at OR NEW.retention_closed_at > statement_timestamp() THEN
      RAISE EXCEPTION 'Retention closure outside record lifetime' USING ERRCODE = '22023';
    END IF;
  END IF;
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public.guard_retention_closure_v1() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER guard_retention_closure BEFORE INSERT OR UPDATE OF retention_closed_at
  ON public.recipients FOR EACH ROW EXECUTE FUNCTION public.guard_retention_closure_v1();
CREATE TRIGGER guard_retention_closure BEFORE INSERT OR UPDATE OF retention_closed_at
  ON public.marketing_demo_requests FOR EACH ROW EXECUTE FUNCTION public.guard_retention_closure_v1();
CREATE TRIGGER guard_retention_closure BEFORE INSERT OR UPDATE OF retention_closed_at
  ON public.fieldops_v2_incidents FOR EACH ROW EXECUTE FUNCTION public.guard_retention_closure_v1();

CREATE TABLE IF NOT EXISTS public.retention_policy_rules (
  rule_key TEXT PRIMARY KEY,
  category TEXT NOT NULL,
  relation_name TEXT NOT NULL,
  timestamp_column TEXT NOT NULL,
  retention_days INTEGER NOT NULL CHECK (retention_days BETWEEN 0 AND 2190),
  state_column TEXT,
  state_values TEXT[] NOT NULL DEFAULT '{}',
  enabled BOOLEAN NOT NULL DEFAULT FALSE,
  schema_version INTEGER NOT NULL DEFAULT 1 CHECK (schema_version = 1),
  config JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(config) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS retention_policy_rules_enabled_idx
  ON public.retention_policy_rules (enabled, category, rule_key);

INSERT INTO public.settings_category_registry (category, description, side_effecting, safe_missing_behavior)
VALUES ('retention_policy', 'Retention rules for screened deletion targets', TRUE, 'hard_fail')
ON CONFLICT (category) DO NOTHING;

INSERT INTO public.schema_registry (category, version, schema, description, examples, is_active)
VALUES (
  'retention_policy', 1,
  '{"type":"object","required":["rule_key","category","relation_name","timestamp_column","retention_days"],"properties":{"rule_key":{"type":"string","pattern":"^[a-z][a-z0-9_]{1,100}$"},"category":{"type":"string"},"relation_name":{"type":"string"},"timestamp_column":{"type":"string"},"retention_days":{"type":"integer","minimum":0,"maximum":2190},"state_column":{"type":["string","null"]},"state_values":{"type":"array","items":{"type":"string"}},"config":{"type":"object"}}}'::jsonb,
  'OPS-01 schema for row-driven retention rules. Database trigger validates relation and column contracts.',
  '[{"rule_key":"demo_requests","category":"demo_requests","relation_name":"public.marketing_demo_requests","timestamp_column":"retention_closed_at","retention_days":30}]'::jsonb,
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
  INCLUDE (starts_at, ends_at, released_at);

CREATE TABLE IF NOT EXISTS public.retention_erasure_replay (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  relation_name TEXT NOT NULL,
  record_id UUID NOT NULL,
  organization_id UUID,
  root_relation_name TEXT NOT NULL,
  record_key JSONB NOT NULL CHECK (jsonb_typeof(record_key) = 'object'
    AND record_key ? 'id' AND record_key->'id' = to_jsonb(record_id)),
  erased_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS retention_erasure_replay_cutoff_idx
  ON public.retention_erasure_replay (erased_at)
  INCLUDE (id);

SELECT public.enforce_service_only_rls_v1('public.retention_policy_rules'::regclass);
SELECT public.enforce_service_only_rls_v1('public.retention_legal_holds'::regclass);
SELECT public.enforce_service_only_rls_v1('public.retention_erasure_replay'::regclass);

-- The service can call the screened batch, never repoint a definer or rewrite events.
REVOKE ALL ON TABLE public.retention_policy_rules, public.retention_erasure_replay FROM service_role;
GRANT SELECT ON TABLE public.retention_policy_rules, public.retention_erasure_replay TO service_role;
REVOKE DELETE, TRUNCATE, TRIGGER, REFERENCES ON TABLE public.retention_legal_holds FROM service_role;

CREATE OR REPLACE FUNCTION public.retention_record_key_v1(p_relation regclass, p_row JSONB)
RETURNS JSONB LANGUAGE plpgsql STABLE STRICT
SET search_path TO pg_catalog, pg_temp
AS $function$
DECLARE
  v_key JSONB;
BEGIN
  SELECT jsonb_object_agg(a.attname, p_row -> a.attname::text)
    INTO v_key
    FROM pg_constraint pk
    JOIN pg_attribute a ON a.attrelid = pk.conrelid AND a.attnum = ANY(pk.conkey)
    WHERE pk.conrelid = p_relation AND pk.contype = 'p'
    HAVING bool_and(a.atttypid IN ('uuid'::regtype, 'timestamptz'::regtype)
                    AND p_row ? a.attname::text AND p_row -> a.attname::text <> 'null'::jsonb);
  IF v_key IS NULL OR NOT v_key ? 'id' THEN
    RAISE EXCEPTION 'Missing or unsupported retention primary key on %', p_relation USING ERRCODE = '22023';
  END IF;
  RETURN v_key;
END;
$function$;
REVOKE ALL ON FUNCTION public.retention_record_key_v1(REGCLASS, JSONB) FROM PUBLIC, anon, authenticated;

-- Skipping a locked or held audit row would leave a gap in the chain.
-- Reserve the rule and the audit relation family even if policy metadata changes.
CREATE OR REPLACE FUNCTION public.assert_retention_batch_target_v1(
  p_rule_key TEXT, p_relation_name TEXT, p_config JSONB
)
RETURNS VOID LANGUAGE plpgsql
SET search_path TO pg_catalog, pg_temp
AS $function$
BEGIN
  IF p_rule_key = 'audit_metadata' OR p_relation_name = 'public.audit_table_changes'
     OR starts_with(p_relation_name, 'public.audit_table_changes_') THEN
    RAISE EXCEPTION 'Audit retention requires prefix-only purge' USING ERRCODE = '22023';
  END IF;
  IF p_config @> '{"catalog_only":true}' THEN
    RAISE EXCEPTION 'Catalog-only rule lacks an erasure contract: %', p_rule_key USING ERRCODE = '22023';
  END IF;
END;
$function$;
REVOKE ALL ON FUNCTION public.assert_retention_batch_target_v1(TEXT, TEXT, JSONB) FROM PUBLIC, anon, authenticated;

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
  IF NEW.relation_name = 'public.bank_accounts' AND NOT NEW.config @> '{"preserve_reconciled":true}' THEN
    RAISE EXCEPTION 'Bank retention must preserve reconciliation records' USING ERRCODE = '22023';
  END IF;
  IF NEW.enabled THEN
    PERFORM public.assert_retention_batch_target_v1(NEW.rule_key, NEW.relation_name, NEW.config);
    v_rel := to_regclass(NEW.relation_name);
    IF NOT EXISTS (
      SELECT 1 FROM pg_class c
      JOIN pg_attribute id ON id.attrelid = c.oid AND id.attname = 'id' AND id.atttypid = 'uuid'::regtype
      JOIN pg_constraint pk ON pk.conrelid = c.oid AND pk.contype = 'p' AND id.attnum = ANY(pk.conkey)
      JOIN pg_attribute ts ON ts.attrelid = c.oid AND ts.attname = NEW.timestamp_column
      LEFT JOIN pg_attribute st ON st.attrelid = c.oid AND st.attname = NEW.state_column
      WHERE c.oid = v_rel AND c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p') AND NOT c.relispartition
        AND ts.atttypid IN ('timestamp'::regtype, 'timestamptz'::regtype)
        AND (NEW.state_column IS NULL OR st.attnum IS NOT NULL)
        AND (NOT NEW.config ? 'state_key' OR st.atttypid = 'jsonb'::regtype)
    ) THEN
      RAISE EXCEPTION 'Invalid retention table, UUID id, timestamp or state column: %', NEW.rule_key USING ERRCODE = '22023';
    END IF;
  END IF;
  IF (NEW.state_column IS NULL) <> (cardinality(NEW.state_values) = 0)
     OR (NEW.config ? 'state_key' AND (NEW.state_column IS NULL
         OR coalesce(NEW.config->>'state_key','') !~ '^[a-z][a-z0-9_]{0,62}$')) THEN
    RAISE EXCEPTION 'Invalid retention state filter: %', NEW.rule_key USING ERRCODE = '22023';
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
  p_organization_id UUID,
  p_now TIMESTAMPTZ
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
      -- A caller-supplied cutoff must never bypass a hold in force at execution.
      AND EXISTS (
        SELECT FROM (VALUES (p_now), (statement_timestamp())) AS check_at(at_time)
        WHERE h.starts_at <= at_time AND (h.ends_at IS NULL OR h.ends_at > at_time)
          AND (h.released_at IS NULL OR h.released_at > at_time)
      )
      AND (h.organization_id IS NULL OR p_organization_id IS NULL OR h.organization_id = p_organization_id)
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
  -- The bank statement writer and balance projection use polymorphic references.
  -- Detached ledger partitions are outside the live lookup, so defer to archive review.
  IF p_relation = 'public.bank_accounts'::regclass AND (
    EXISTS (SELECT FROM public.finance_events
            WHERE (account_type IN ('bank', 'bank_account') AND account_id = p_record_id)
               OR (subject_type IN ('bank', 'bank_account') AND subject_id = p_record_id))
    OR EXISTS (SELECT FROM public.bank_recon_matches
               WHERE resource_type IN ('bank', 'bank_account') AND resource_id = p_record_id)
    OR EXISTS (SELECT FROM public.archiving_history
               WHERE table_name = 'finance_events' AND action = 'archive' AND outcome = 'success')
  ) THEN RETURN TRUE; END IF;

  FOR v_fk IN
    SELECT n.nspname AS child_schema, c.relname AS child_table,
           a.attname AS child_column
    FROM pg_constraint f
    JOIN pg_class c ON c.oid = f.conrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_attribute target ON target.attrelid = f.confrelid AND target.attnum = ANY(f.confkey)
    JOIN pg_attribute a ON a.attrelid = f.conrelid AND a.attnum = f.conkey[array_position(f.confkey, target.attnum)]
    WHERE f.contype = 'f' AND f.confrelid = p_relation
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
  p_rule_key TEXT, p_limit INTEGER, p_now TIMESTAMPTZ
)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO pg_catalog, public, pg_temp
SET lock_timeout TO '5s'
SET timezone TO 'UTC'
AS $function$
DECLARE
  r public.retention_policy_rules;
  v_table TEXT;
  v_check_shared BOOLEAN;
  v_has_org BOOLEAN;
  v_id_only BOOLEAN;
  v_deleted INTEGER;
BEGIN
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 50000 THEN
    RAISE EXCEPTION 'Retention enforcement batch must be between 1 and 50000' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO r FROM public.retention_policy_rules WHERE rule_key = p_rule_key AND enabled FOR SHARE;
  IF NOT FOUND THEN RETURN 0; END IF;
  -- Resolve the key and reference checks once per batch. The cache path has
  -- no tenant or incoming FKs and should never serialize the address payload.
  SELECT c.relname, c.oid = 'public.bank_accounts'::regclass OR EXISTS (
           SELECT FROM pg_constraint f WHERE f.contype = 'f' AND f.confrelid = c.oid),
         EXISTS (SELECT FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'organization_id'),
         cardinality(pk.conkey) = 1
    INTO v_table, v_check_shared, v_has_org, v_id_only
    FROM pg_class c
    JOIN pg_constraint pk ON pk.conrelid = c.oid AND pk.contype = 'p'
    JOIN pg_attribute id ON id.attrelid = c.oid AND id.attname = 'id' AND id.attnum = ANY(pk.conkey)
    WHERE c.oid = to_regclass(r.relation_name) AND c.relnamespace = 'public'::regnamespace
      AND c.relkind IN ('r', 'p') AND NOT c.relispartition AND id.atttypid = 'uuid'::regtype;
  IF v_table IS NULL THEN
    RAISE EXCEPTION 'enabled retention relation disappeared: %', r.relation_name USING ERRCODE = 'XX001';
  END IF;
  PERFORM public.assert_retention_batch_target_v1(r.rule_key, format('public.%I', v_table), r.config);

  -- Serialize with new holds and releases. Other batches can still skip locked rows.
  LOCK TABLE public.retention_legal_holds IN SHARE MODE;
  EXECUTE format($sql$
    WITH doomed AS (
      SELECT t.tableoid, t.ctid, t.id, format('%%I.%%I', ns.nspname, leaf.relname) AS physical_name
      FROM public.%1$I t
      JOIN pg_class leaf ON leaf.oid = t.tableoid
      JOIN pg_namespace ns ON ns.oid = leaf.relnamespace
      WHERE t.%2$I <= $1 - make_interval(days => $2)
        AND ($3 IS NULL OR (to_jsonb(t) #>> array_remove(ARRAY[$3, $4], NULL)) = ANY($5))
        AND NOT public.retention_is_held_v1($6, t.id, CASE WHEN $8 THEN (to_jsonb(t)->>'organization_id')::uuid END, $1)
        AND NOT public.retention_is_held_v1(format('%%I.%%I', ns.nspname, leaf.relname),
                                            t.id, CASE WHEN $8 THEN (to_jsonb(t)->>'organization_id')::uuid END, $1)
        AND (NOT $9 OR NOT public.retention_is_shared_v1($6::regclass, t.id))
      ORDER BY t.%2$I, t.id
      LIMIT $7 FOR UPDATE OF t SKIP LOCKED
    ), erased AS (
      DELETE FROM public.%1$I t USING doomed d
      WHERE t.tableoid = d.tableoid AND t.ctid = d.ctid
      RETURNING d.physical_name, t.id, CASE WHEN $8 THEN (to_jsonb(t)->>'organization_id')::uuid END AS org,
                CASE WHEN $10 THEN jsonb_build_object('id', t.id)
                     ELSE public.retention_record_key_v1($6::regclass, to_jsonb(t)) END AS record_key
    )
    INSERT INTO public.retention_erasure_replay
      (relation_name, record_id, organization_id, root_relation_name, record_key)
    SELECT physical_name, id, org, $6, record_key FROM erased
  $sql$, v_table, r.timestamp_column)
  USING coalesce(p_now, now()), r.retention_days, r.state_column, r.config->>'state_key',
        r.state_values, r.relation_name, p_limit, v_has_org, v_check_shared, v_id_only;
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END;
$function$;

-- The existing cache worker must respect disabled policies and holds too.

CREATE OR REPLACE FUNCTION public.cleanup_expired_address_code_registry_v1(
  p_limit INTEGER DEFAULT 1000, p_now TIMESTAMPTZ DEFAULT now()
)
RETURNS INTEGER LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO pg_catalog, pg_temp
AS $function$
BEGIN
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 50000 THEN
    RAISE EXCEPTION 'Address-code registry cleanup batch must be between 1 and 50000' USING ERRCODE = '22023';
  END IF;
  RETURN public.retention_delete_batch_v1('address_code_registry', p_limit, p_now);
END;
$function$;

CREATE OR REPLACE FUNCTION public.run_retention_enforcement_v1(
  p_limit INTEGER DEFAULT 1000, p_now TIMESTAMPTZ DEFAULT now()
)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO pg_catalog, public, pg_temp
SET lock_timeout TO '5s'
AS $function$
DECLARE
  v_counts JSONB;
  v_deleted BIGINT;
BEGIN
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 50000 THEN
    RAISE EXCEPTION 'Retention enforcement batch must be between 1 and 50000' USING ERRCODE = '22023';
  END IF;
  WITH batches AS MATERIALIZED (
    SELECT rule_key, public.retention_delete_batch_v1(rule_key, p_limit, p_now) AS deleted
    FROM public.retention_policy_rules WHERE enabled ORDER BY rule_key
  )
  SELECT jsonb_object_agg(rule_key, deleted), sum(deleted) INTO v_counts, v_deleted FROM batches;
  RETURN jsonb_build_object('status', 'completed', 'deleted', coalesce(v_deleted, 0),
    'by_rule', coalesce(v_counts, '{}'), 'as_of', coalesce(p_now, now()));
END;
$function$;

REVOKE ALL ON FUNCTION public.cleanup_expired_address_code_registry_v1(INTEGER,TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cleanup_expired_address_code_registry_v1(INTEGER,TIMESTAMPTZ) TO service_role;
REVOKE ALL ON FUNCTION public.run_retention_enforcement_v1(INTEGER, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.run_retention_enforcement_v1(INTEGER, TIMESTAMPTZ) TO service_role;
REVOKE ALL ON FUNCTION public.retention_delete_batch_v1(TEXT,INTEGER,TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.retention_delete_batch_v1(TEXT,INTEGER,TIMESTAMPTZ) TO service_role;
REVOKE ALL ON FUNCTION public.validate_retention_policy_rule_v1() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.retention_is_held_v1(TEXT, UUID, UUID, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.retention_is_shared_v1(REGCLASS, UUID) FROM PUBLIC, anon, authenticated;

-- Preserve the existing cache contract. Activation of other policies requires a
-- reviewed migration after trusted lifecycle, custody and recovery paths land.
INSERT INTO public.retention_policy_rules
  (rule_key, category, relation_name, timestamp_column, retention_days, state_column, state_values, enabled, config)
SELECT x.rule_key, x.category, x.relation_name, x.timestamp_column, x.retention_days,
       x.state_column, x.state_values, x.rule_key = 'address_code_registry', x.config
FROM (VALUES
  ('staff_contacts','staff_contacts','public.recipients','retention_closed_at',90,NULL::text,ARRAY[]::text[],'{}'::jsonb),
  ('demo_requests','demo_requests','public.marketing_demo_requests','retention_closed_at',30,NULL::text,ARRAY[]::text[],'{}'::jsonb),
  ('address_code_registry','shipments','public.address_code_registry','expires_at',0,NULL::text,ARRAY[]::text[],'{"explicit_expiry":true}'::jsonb),
  ('signup_rejected','demo_requests','public.tenant_signup_requests','updated_at',30,'status',ARRAY['rejected'],'{}'::jsonb),
  ('signup_approved','demo_requests','public.tenant_signup_requests','updated_at',90,'status',ARRAY['approved'],'{}'::jsonb),
  ('driver_applicants','driver_applicants','public.marketplace_participant_requests','updated_at',90,'status',ARRAY['withdrawn','rejected'],'{}'::jsonb),
  ('driver_health','driver_health','public.fieldops_v2_pre_shift_passes','created_at',30,NULL::text,ARRAY[]::text[],'{}'::jsonb),
  ('field_incidents','field_incidents','public.fieldops_v2_incidents','retention_closed_at',365,'metadata',ARRAY['closed','resolved'],'{"state_key":"retention_state"}'::jsonb),
  ('bank_accounts','bank_accounts','public.bank_accounts','updated_at',90,'is_active',ARRAY['false'],'{"preserve_reconciled":true}'::jsonb),
  ('support_feedback','support_feedback','public.feedback_events','submitted_at',90,NULL::text,ARRAY[]::text[],'{}'::jsonb),
  ('marketplace_disputes','marketplace','public.marketplace_disputes','resolved_at',365,'status',ARRAY['resolved','rejected'],'{}'::jsonb),
  ('message_templates','communications','public.message_templates','archived_at',365,'archived',ARRAY['true'],'{}'::jsonb),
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
  ('audit_metadata','audit_metadata','public.audit_table_changes','created_at',90,FALSE,'{"catalog_only":true,"reason":"requires prefix-only audit purge"}'),
  ('sign_in_audit','sign_in_audit','public.audit_events','created_at',90,FALSE,'{"catalog_only":true,"reason":"provider and FK-protected audit path"}'),
  ('automation_qa','automation_qa','public.qa_runs','created_at',90,FALSE,'{"catalog_only":true,"reason":"external evidence custody must be resolved"}')
ON CONFLICT (rule_key) DO UPDATE SET category = EXCLUDED.category,
  relation_name = EXCLUDED.relation_name, timestamp_column = EXCLUDED.timestamp_column,
  retention_days = EXCLUDED.retention_days, enabled = EXCLUDED.enabled, config = EXCLUDED.config;

COMMENT ON TABLE public.retention_policy_rules IS 'Schema-validated row-driven retention rules. Disabled optional relations remain catalogued.';
COMMENT ON TABLE public.retention_legal_holds IS 'Scoped legal holds checked before every retention delete.';
COMMENT ON TABLE public.retention_erasure_replay IS 'One event per deletion. Replay must match the physical relation, organization and full UTC primary key.';

COMMIT;
