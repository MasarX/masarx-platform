-- OPS-01, schedule 9 and 13. No enablement or schedule. A custodian must
-- explicitly clear the record of external, shared and statutory obligations.
-- Never infer an optional VAT record from the age of the payment.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path TO pg_catalog, public, pg_temp;

ALTER TABLE public.bank_accounts ADD COLUMN retention_closed_at timestamptz;
ALTER TABLE public.marketplace_disputes ADD COLUMN retention_closed_at timestamptz;
COMMENT ON COLUMN public.bank_accounts.retention_closed_at IS
  'Trusted confirmation of replacement or final closure and optional, unshared custody. Never set from disablement or user metadata.';
COMMENT ON COLUMN public.marketplace_disputes.retention_closed_at IS
  'Trusted confirmation of final resolution and cleared custody for both parties, after all dependent evidence is released.';

-- A later write invalidates review even if the row ends up back in its prior
-- state. Review is a separate write, never part of intake or an RPC transition.
CREATE FUNCTION public.guard_financial_retention_review_v1()
RETURNS trigger LANGUAGE plpgsql SET search_path TO pg_catalog, pg_temp
AS $function$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.retention_closed_at IS NOT NULL THEN
      RAISE EXCEPTION 'Retention closure cannot be supplied on intake' USING ERRCODE = '42501';
    END IF;
  ELSIF NEW.retention_closed_at IS NOT DISTINCT FROM OLD.retention_closed_at THEN
    IF OLD.retention_closed_at IS NOT NULL AND NEW IS DISTINCT FROM OLD THEN
      NEW.retention_closed_at := NULL;
    END IF;
  ELSIF NEW.retention_closed_at IS NOT NULL THEN
    IF current_user NOT IN ('postgres', 'service_role')
       OR current_setting('role') NOT IN ('none', 'postgres', 'service_role')
       OR to_jsonb(NEW) - 'retention_closed_at' <> to_jsonb(OLD) - 'retention_closed_at' THEN
      RAISE EXCEPTION 'Separate trusted custody review required' USING ERRCODE = '42501';
    END IF;
    IF NOT isfinite(NEW.retention_closed_at) OR NEW.retention_closed_at < greatest(OLD.created_at, OLD.updated_at)
       OR NEW.retention_closed_at > statement_timestamp() THEN
      RAISE EXCEPTION 'Invalid retention end event' USING ERRCODE = '22023';
    END IF;
    IF TG_RELID = 'public.bank_accounts'::regclass THEN
      IF OLD.is_active THEN
        RAISE EXCEPTION 'Active bank account' USING ERRCODE = '22023';
      END IF;
      -- A live closure or replacement is recorded at the database clock.
      -- Historical imports are restricted to the lifecycle owner's exact event.
      IF NEW.retention_closed_at <> statement_timestamp() THEN
        IF current_user <> 'postgres' THEN
          RAISE EXCEPTION 'Historical bank closure requires lifecycle proof' USING ERRCODE = '42501';
        END IF;
        IF NOT EXISTS (SELECT FROM public.organization_lifecycle l
          WHERE l.organization_id = OLD.organization_id AND l.status IN ('closed','erased')
            AND l.changed_at = NEW.retention_closed_at) THEN
          RAISE EXCEPTION 'Unconfirmed bank closure' USING ERRCODE = '22023';
        END IF;
      END IF;
    ELSIF OLD.status NOT IN ('resolved','rejected') OR OLD.resolved_by_user_id IS NULL
          OR NEW.retention_closed_at IS DISTINCT FROM OLD.resolved_at THEN
      RAISE EXCEPTION 'Unconfirmed dispute resolution' USING ERRCODE = '22023';
    END IF;
  END IF;
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public.guard_financial_retention_review_v1() FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER guard_financial_retention_review BEFORE INSERT OR UPDATE ON public.bank_accounts
  FOR EACH ROW EXECUTE FUNCTION public.guard_financial_retention_review_v1();
CREATE TRIGGER guard_financial_retention_review BEFORE INSERT OR UPDATE ON public.marketplace_disputes
  FOR EACH ROW EXECUTE FUNCTION public.guard_financial_retention_review_v1();

-- A writer queued behind the batch may already have resolved a UUID. Check
-- both polymorphic roles in the actual insert, after any wait on the ledger,
-- and keep the matching tenant account alive through commit.
CREATE FUNCTION public.guard_bank_ledger_reference_v1()
RETURNS trigger LANGUAGE plpgsql SET search_path TO pg_catalog, pg_temp
AS $function$
DECLARE
  v_id uuid;
BEGIN
  FOR v_id IN
    SELECT DISTINCT ref FROM (VALUES (NEW.account_type,NEW.account_id),
                                    (NEW.subject_type,NEW.subject_id)) AS refs(kind,ref)
    WHERE kind IN ('bank','bank_account') AND ref IS NOT NULL ORDER BY ref
  LOOP
    PERFORM FROM public.bank_accounts b
      WHERE b.id = v_id AND b.organization_id = NEW.organization_id FOR KEY SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Missing bank account in ledger organization' USING ERRCODE = '23503';
    END IF;
  END LOOP;
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public.guard_bank_ledger_reference_v1() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER guard_bank_ledger_reference BEFORE INSERT ON public.finance_events
  FOR EACH ROW WHEN (NEW.account_type IN ('bank','bank_account') OR NEW.subject_type IN ('bank','bank_account'))
  EXECUTE FUNCTION public.guard_bank_ledger_reference_v1();

CREATE INDEX bank_accounts_retention_due_idx ON public.bank_accounts(retention_closed_at, id)
  WHERE retention_closed_at IS NOT NULL;
CREATE INDEX marketplace_disputes_retention_due_idx ON public.marketplace_disputes(retention_closed_at, id)
  WHERE retention_closed_at IS NOT NULL;
CREATE INDEX marketplace_events_resource_retention_idx ON public.marketplace_events(resource_id);
CREATE INDEX marketplace_work_packages_contract_retention_idx ON public.marketplace_work_packages(contract_id);
CREATE INDEX marketplace_disputes_request_retention_idx ON public.marketplace_disputes(request_id);

-- A successful detach can leave an empty live lookup. Also catch unregistered
-- archive copies and detached public partitions before trusting a negative.
CREATE FUNCTION public.retention_finance_history_missing_v1()
RETURNS boolean LANGUAGE sql STABLE SET search_path TO pg_catalog, pg_temp
AS $function$
  WITH roots AS (
    SELECT unnest(ARRAY['finance_events','decision_log','settlement_events','settlement_batches',
      'billing_invoices','billing_invoice_lines','billing_invoice_events','bank_recon_matches',
      'marketplace_events','marketplace_reputation_events','domain_events','artifact_links','tasks','task_events',
      'workflow_runs','workflow_run_steps','workflow_template_steps']) AS name
  )
  SELECT EXISTS (
    SELECT FROM roots r JOIN public.archiving_history h
      ON h.table_name = r.name OR h.table_name = 'public.' || r.name
    WHERE h.action IN ('archive','delete') AND h.outcome = 'success'
  ) OR EXISTS (
    SELECT FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN roots r ON c.relname = r.name OR starts_with(c.relname, r.name || '_')
    WHERE c.relkind IN ('r','p','f') AND (
      n.nspname = 'archive' OR (n.nspname = 'public' AND c.relname <> r.name
        AND r.name IN ('finance_events','decision_log') AND NOT c.relispartition))
  ) OR EXISTS (
    -- A renamed detached tree can retain partitions under a new parent.
    SELECT FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_attribute a ON a.attrelid = c.oid AND NOT a.attisdropped
    WHERE n.nspname IN ('archive','public') AND c.relkind IN ('r','p','f')
      AND coalesce(pg_partition_root(c.oid), c.oid) NOT IN
        ('public.finance_events'::regclass,'public.decision_log'::regclass)
      AND a.attname IN ('account_id','subject_id','occurred_at','resource_id','decision_category','decision_point')
    GROUP BY c.oid HAVING count(*) FILTER (WHERE a.attname IN ('account_id','subject_id','occurred_at')) = 3
      OR count(*) FILTER (WHERE a.attname IN ('resource_id','decision_category','decision_point')) = 3
  );
$function$;
REVOKE ALL ON FUNCTION public.retention_finance_history_missing_v1() FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.retention_bank_eligible_v1(b public.bank_accounts, p_now timestamptz)
RETURNS boolean LANGUAGE sql STABLE SET search_path TO pg_catalog, pg_temp
AS $function$
  SELECT NOT b.is_active AND b.retention_closed_at IS NOT NULL
    AND b.retention_closed_at >= b.created_at AND isfinite(b.retention_closed_at)
    AND NOT public.retention_is_held_v1('public.organizations', b.organization_id, b.organization_id, p_now)
    AND NOT EXISTS (SELECT FROM public.organization_lifecycle l WHERE l.organization_id = b.organization_id
      AND (l.status NOT IN ('active','closed','erased') OR l.changed_at > b.retention_closed_at))
    AND (b.metadata = '{}' OR b.metadata = jsonb_build_object(
      'created_via', 'console_v2_bank_recon', 'created_by_user_id', b.metadata->'created_by_user_id')
      AND b.metadata->>'created_by_user_id' ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$');
$function$;
REVOKE ALL ON FUNCTION public.retention_bank_eligible_v1(public.bank_accounts, timestamptz) FROM PUBLIC, anon, authenticated, service_role;

-- Require the actual request, contract, and work graph. An ON DELETE SET NULL
-- orphan, reversed settlement, unresolved sibling or different party fails shut.
CREATE FUNCTION public.retention_dispute_eligible_v1(d public.marketplace_disputes, p_now timestamptz)
RETURNS boolean LANGUAGE sql STABLE SET search_path TO pg_catalog, pg_temp
AS $function$
  SELECT d.status IN ('resolved','rejected') AND d.resolved_by_user_id IS NOT NULL
    AND isfinite(d.resolved_at) AND d.retention_closed_at = d.resolved_at AND d.resolved_at >= d.created_at
    AND NOT EXISTS (
      SELECT FROM unnest(ARRAY[d.opened_by_organization_id, d.counterparty_organization_id]) o(id)
      WHERE public.retention_is_held_v1('public.organizations', o.id, o.id, p_now)
    )
    AND d.metadata = '{}' AND d.opened_by_organization_id <> d.counterparty_organization_id
    AND EXISTS (
      SELECT FROM public.marketplace_contracts c
      JOIN public.marketplace_requests r ON r.id = c.request_id
      JOIN public.marketplace_work_packages w ON w.contract_id = c.id AND w.request_id = r.id
      WHERE d.contract_id = c.id AND d.request_id = r.id
        AND (d.work_package_id IS NULL OR d.work_package_id = w.id)
        AND c.requester_organization_id = r.requester_organization_id
        AND (w.award_id, w.requester_organization_id, w.supplier_organization_id) =
            (c.award_id, c.requester_organization_id, c.supplier_organization_id)
        AND c.requester_organization_id IN (d.opened_by_organization_id, d.counterparty_organization_id)
        AND c.supplier_organization_id IN (d.opened_by_organization_id, d.counterparty_organization_id)
        AND c.requester_organization_id <> c.supplier_organization_id
        AND w.materialization_state IN ('manual','materialized','pending')
        AND c.pending_change IS NULL AND c.settlement_reversed_at IS NULL AND w.settlement_reversed_at IS NULL
        AND NOT (c.metadata ? 'settlement' OR r.metadata ? 'settlement' OR w.metadata ? 'settlement')
        AND r.closed_at <= least(p_now, statement_timestamp())
        AND ((c.status = 'terminated' AND w.status = 'cancelled' AND r.status = 'cancelled'
              AND c.cancelled_at <= r.closed_at AND w.cancelled_at <= r.closed_at)
          OR (c.status = 'completed' AND w.status = 'completed' AND r.status = 'completed'
              AND c.settlement_mode_key = 'manual_recorded' AND r.settlement_mode_key = 'manual_recorded'
              AND c.completed_at <= r.closed_at AND w.completed_at <= r.closed_at))
        AND NOT EXISTS (
          SELECT FROM public.marketplace_disputes sibling
          WHERE (sibling.request_id = r.id OR sibling.contract_id = c.id OR sibling.work_package_id = w.id)
            AND sibling.id <> d.id AND sibling.status NOT IN ('resolved','rejected')
        )
        AND NOT EXISTS (
          SELECT FROM (VALUES ('public.marketplace_requests',r.id), ('public.marketplace_contracts',c.id),
                              ('public.marketplace_work_packages',w.id)) x(rel,id)
          WHERE public.retention_is_held_v1(x.rel, x.id, NULL, p_now)
        )
    );
$function$;
REVOKE ALL ON FUNCTION public.retention_dispute_eligible_v1(public.marketplace_disputes, timestamptz) FROM PUBLIC, anon, authenticated, service_role;

-- Resolve all due IDs in one pass. In particular, join ledger references and parse
-- each JSON payload once per batch rather than once per candidate. Candidate
-- and evidence tables stay stable through deletion in both live and restore
-- calls. Both callers lock holds first and verify physical identity at DELETE.
CREATE FUNCTION public.retention_financial_candidates_v1(
  p_relation text, p_now timestamptz, p_days integer, p_months integer
)
RETURNS TABLE(id uuid) LANGUAGE plpgsql VOLATILE SET search_path TO pg_catalog, pg_temp
SET timezone TO 'UTC'
AS $function$
DECLARE
  v_fk record;
  v_has_fk boolean := false;
BEGIN
  IF p_relation IS NULL OR p_relation NOT IN ('public.bank_accounts','public.marketplace_disputes') THEN
    RETURN;
  END IF;
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'Financial retention requires fresh dependency reads' USING ERRCODE = '25000';
  END IF;
  -- No native FK serializes polymorphic writers. Defer a busy batch without
  -- waiting, then use a fresh snapshot after taking the writer barriers.
  BEGIN
    LOCK TABLE public.archiving_history, public.finance_events, public.bank_recon_matches,
      public.settlement_batches, public.settlement_events, public.billing_invoices,
      public.billing_invoice_lines, public.billing_invoice_events, public.artifact_links,
      public.tasks, public.task_events, public.decision_log, public.domain_events, public.marketplace_events,
      public.marketplace_reputation_events, public.workflow_runs, public.workflow_run_steps IN SHARE MODE NOWAIT;
    IF p_relation = 'public.bank_accounts' THEN
      LOCK TABLE public.settings, public.organization_lifecycle, public.workflow_template_steps IN SHARE MODE NOWAIT;
      LOCK TABLE public.bank_accounts IN SHARE ROW EXCLUSIVE MODE NOWAIT;
    ELSE
      LOCK TABLE public.marketplace_requests, public.marketplace_contracts,
        public.marketplace_work_packages IN SHARE MODE NOWAIT;
      LOCK TABLE public.marketplace_disputes IN SHARE ROW EXCLUSIVE MODE NOWAIT;
    END IF;
    -- The shared FK check covers ID references. Refuse other keys and
    -- serialize FK inserts before taking the candidate snapshot.
    FOR v_fk IN
      SELECT f.conrelid::regclass AS child, EXISTS (
        SELECT FROM pg_attribute a WHERE a.attrelid = f.confrelid
          AND a.attnum = ANY(f.confkey) AND a.attname = 'id') AS uses_id
      FROM pg_constraint f WHERE f.contype = 'f' AND f.confrelid = p_relation::regclass
      ORDER BY f.conrelid
    LOOP
      IF NOT v_fk.uses_id THEN
        RAISE EXCEPTION 'Unsupported alternate-key dependency' USING ERRCODE = '55000';
      END IF;
      EXECUTE format('LOCK TABLE %s IN SHARE MODE NOWAIT', v_fk.child);
      v_has_fk := true;
    END LOOP;
  EXCEPTION WHEN lock_not_available THEN
    RAISE NOTICE 'Retention deferred: busy financial dependencies for %', p_relation;
    RETURN;
  END;
  IF public.retention_finance_history_missing_v1() THEN RETURN; END IF;
  RETURN QUERY
  WITH candidates AS MATERIALIZED (
    SELECT b.id, b.organization_id AS org, b.key, ARRAY[b.id] AS anchors
    FROM public.bank_accounts b
    WHERE p_relation = 'public.bank_accounts'
      AND b.retention_closed_at <= p_now - make_interval(days => p_days)
      AND public.retention_bank_eligible_v1(b, p_now)
    UNION ALL
    SELECT d.id, d.opened_by_organization_id, NULL, ARRAY[d.id,d.request_id,d.contract_id,w.id]
    FROM public.marketplace_disputes d
    JOIN public.marketplace_work_packages w ON w.contract_id = d.contract_id
    WHERE p_relation = 'public.marketplace_disputes'
      -- February 29 advances to February 28. Subtracting from the cutoff misses it.
      AND d.retention_closed_at + make_interval(months => p_months) <= p_now
      AND public.retention_dispute_eligible_v1(d, p_now)
      AND NOT EXISTS (SELECT FROM public.marketplace_work_packages extra
        WHERE extra.contract_id = d.contract_id AND extra.id <> w.id)
  ), anchors AS MATERIALIZED (
    SELECT c.id, unnest(c.anchors) AS anchor FROM candidates c
  ), direct AS (
    -- Even a wrong type or owner for an ID is a reason to stop.
    SELECT account_id AS ref FROM public.finance_events
    UNION ALL SELECT subject_id FROM public.finance_events
    UNION ALL SELECT resource_id FROM public.bank_recon_matches
    UNION ALL SELECT subject_id FROM public.settlement_batches
    UNION ALL SELECT resource_id FROM public.billing_invoice_lines
    UNION ALL SELECT resource_id FROM public.artifact_links
    UNION ALL SELECT resource_id FROM public.tasks
  ), runs AS MATERIALIZED (
    -- Only an explicit non-platform organization narrows a key lookup.
    -- Missing, inherited or platform ownership may reference any tenant.
    SELECT wr.id, workflow_template_id, context,
      CASE WHEN pg_input_is_valid(context->>'organization_id','uuid') THEN
        nullif((context->>'organization_id')::uuid,'00000000-0000-0000-0000-000000000000') END AS org
    FROM public.workflow_runs wr
  ), route_inputs AS (
    SELECT r.org, r.context, s.metadata AS meta, s.operation_result AS result
    FROM runs r JOIN public.workflow_run_steps s ON s.workflow_run_id = r.id
    UNION ALL SELECT r.org, r.context, s.metadata, NULL
    FROM runs r JOIN public.workflow_template_steps s ON s.workflow_template_id = r.workflow_template_id
  ), routes AS MATERIALIZED (
    -- Match the bank statement handler's input envelopes. Include pending
    -- template steps as well as the metadata frozen on materialized steps.
    SELECT org, meta, jsonb_build_object('context',coalesce(context,'{}'),
      'operation_result',coalesce(result,'{}')) AS doc,
      context -> btrim(meta->>'expected_task_context_key') ->> 'task_id' AS task_id
    FROM route_inputs WHERE p_relation = 'public.bank_accounts'
      AND meta ?| ARRAY['bank_account_id_path','bank_account_key_path','bank_account_key_task_payload_path']
  ), payloads AS (
    SELECT organization_id AS org, metadata AS data FROM public.finance_events
    UNION ALL SELECT organization_id, metadata FROM public.bank_recon_matches
    UNION ALL SELECT organization_id, metadata FROM public.settlement_batches
    UNION ALL SELECT organization_id, payload FROM public.settlement_events
    UNION ALL SELECT organization_id, metadata FROM public.billing_invoices
    UNION ALL SELECT organization_id, payload FROM public.billing_invoice_events
    UNION ALL SELECT organization_id, metadata FROM public.tasks
    UNION ALL SELECT organization_id, payload FROM public.task_events
    UNION ALL SELECT org, context FROM runs
    UNION ALL SELECT r.org, s.operation_result FROM runs r JOIN public.workflow_run_steps s ON s.workflow_run_id = r.id
    UNION ALL SELECT org, jsonb_build_object(
      'bank_account_id', public.safe_jsonpath_query_first(doc,meta->>'bank_account_id_path'),
      'bank_account_key', public.safe_jsonpath_query_first(doc,meta->>'bank_account_key_path')) FROM routes
    UNION ALL SELECT r.org, jsonb_build_object('bank_account_key',public.safe_jsonpath_query_first(
      jsonb_build_object('task',to_jsonb(t),'event',to_jsonb(e),'payload',coalesce(e.payload,'{}')),
      r.meta->>'bank_account_key_task_payload_path'))
    FROM routes r JOIN public.tasks t ON t.id = CASE WHEN pg_input_is_valid(r.task_id,'uuid') THEN r.task_id::uuid END
    LEFT JOIN public.task_events e ON e.task_id = t.id
    WHERE r.meta ? 'bank_account_key_task_payload_path'
    UNION ALL SELECT CASE WHEN scope_type = 'tenant' THEN scope_id END, cached_value
      FROM public.settings WHERE category = 'bank_reconciliation_policy' AND p_relation = 'public.bank_accounts'
  ), refs AS MATERIALIZED (
    -- Unknown ownership protects every matching key.
    SELECT p.org, entry->>'key' AS field, lower(btrim(entry->>'value')) AS value
    FROM payloads p CROSS JOIN LATERAL jsonb_path_query(p.data,
      'strict $.** ? (@.type() == "object").keyvalue()') entry
    WHERE p.data <> '{}' AND entry->>'key' IN ('bank_account_key','default_bank_account_key',
      'bank_account_id','account_id','resource_id','subject_id','marketplace_contract_id','contract_id',
      'marketplace_dispute_id','dispute_id','marketplace_work_package_id','work_package_id',
      'marketplace_request_id','request_id')
  ), blocked AS (
    SELECT a.id FROM anchors a JOIN direct dr ON dr.ref = a.anchor
    UNION ALL SELECT a.id FROM anchors a JOIN refs r
      ON CASE WHEN pg_input_is_valid(r.value,'uuid') THEN r.value::uuid END = a.anchor
    UNION ALL SELECT c.id FROM candidates c JOIN refs r ON r.value = c.key
      AND r.field IN ('bank_account_key','default_bank_account_key') AND (r.org IS NULL OR r.org = c.org)
    UNION ALL SELECT c.id FROM candidates c JOIN public.decision_log l ON l.resource_id = c.id
    UNION ALL SELECT c.id FROM candidates c JOIN public.domain_events e ON e.resource_id = c.id
    UNION ALL SELECT c.id FROM candidates c JOIN public.marketplace_events e ON e.resource_id = c.id
    UNION ALL SELECT c.id FROM candidates c JOIN public.marketplace_reputation_events e ON e.subject_resource_id = c.id
  )
  SELECT c.id FROM candidates c WHERE NOT EXISTS (SELECT FROM blocked b WHERE b.id = c.id)
    -- The set-based ledger joins above already cover both bank aliases.
    AND (NOT v_has_fk OR NOT public.retention_is_shared_v1(p_relation::regclass, c.id));
END;
$function$;
REVOKE ALL ON FUNCTION public.retention_financial_candidates_v1(text, timestamptz, integer, integer)
  FROM PUBLIC, anon, authenticated, service_role;

-- Preserve #3062's catalog and defaults, including service read-only access.
-- Prevent new aliases or re-pointing a rule to the other deletion contract.
-- Extend the catalog's write-time validation without constraining unrelated
-- existing rows. AFTER sees the final values from the base validator.
CREATE FUNCTION public.validate_financial_retention_rule_v1()
RETURNS trigger LANGUAGE plpgsql SET search_path TO pg_catalog, pg_temp
AS $function$
BEGIN
  IF NEW.timestamp_column <> 'retention_closed_at' OR NOT (
    (NEW.rule_key = 'bank_accounts' AND NEW.relation_name = 'public.bank_accounts'
     AND NEW.retention_days = 90 AND NEW.state_column IS NOT DISTINCT FROM 'is_active'
     AND NEW.state_values = ARRAY['false'] AND NEW.config = '{"preserve_reconciled":true}')
    OR (NEW.rule_key = 'marketplace_disputes' AND NEW.relation_name = 'public.marketplace_disputes'
     AND NEW.retention_days = 0 AND NEW.state_column IS NOT DISTINCT FROM 'status'
     AND NEW.state_values = ARRAY['resolved','rejected'] AND NEW.config = '{"retention_months":12}')
  ) THEN
    RAISE EXCEPTION 'Invalid financial retention policy: %', NEW.rule_key USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END;
$function$;
REVOKE ALL ON FUNCTION public.validate_financial_retention_rule_v1() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER retention_financial_policy_guard AFTER INSERT OR UPDATE ON public.retention_policy_rules
  FOR EACH ROW WHEN (NEW.rule_key IN ('bank_accounts','marketplace_disputes')
    OR NEW.relation_name IN ('public.bank_accounts','public.marketplace_disputes'))
  EXECUTE FUNCTION public.validate_financial_retention_rule_v1();

-- Validate every existing route, including any alias, in this transaction.
UPDATE public.retention_policy_rules
SET timestamp_column = 'retention_closed_at', enabled = false,
    retention_days = CASE WHEN rule_key = 'bank_accounts' THEN 90 ELSE 0 END,
    config = CASE WHEN rule_key = 'bank_accounts' THEN '{"preserve_reconciled":true}'::jsonb
                  ELSE '{"retention_months":12}'::jsonb END
WHERE rule_key IN ('bank_accounts','marketplace_disputes')
   OR relation_name IN ('public.bank_accounts','public.marketplace_disputes');

-- Keep the same guarded delete and physical replay write. Check dependencies
-- before LIMIT so an older blocked account cannot starve a later eligible one.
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
  v_financial BOOLEAN;
  v_now timestamptz := coalesce(p_now, now());
BEGIN
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 50000 THEN
    RAISE EXCEPTION 'Retention enforcement batch must be between 1 and 50000' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO r FROM public.retention_policy_rules WHERE rule_key = p_rule_key AND enabled FOR SHARE;
  IF NOT FOUND THEN RETURN 0; END IF;
  -- Resolve the key and reference checks once per batch. The cache path has
  -- no tenant or incoming FKs and should never serialize the address payload.
  SELECT c.relname, c.oid NOT IN ('public.bank_accounts'::regclass, 'public.marketplace_disputes'::regclass) AND EXISTS (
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
  v_financial := v_table IN ('bank_accounts','marketplace_disputes');
  IF v_financial THEN
    v_now := least(v_now, statement_timestamp());
    -- Do not take any writer barriers when there is nothing due.
    IF v_table = 'bank_accounts' THEN
      IF NOT EXISTS (SELECT FROM public.bank_accounts
        WHERE retention_closed_at <= v_now - make_interval(days => r.retention_days)) THEN RETURN 0; END IF;
    ELSIF NOT EXISTS (SELECT FROM public.marketplace_disputes
      WHERE retention_closed_at + make_interval(months => (r.config->>'retention_months')::integer) <= v_now) THEN
      RETURN 0;
    END IF;
  END IF;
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
        AND (NOT $11 OR t.id IN (
          SELECT eligible.id FROM public.retention_financial_candidates_v1($6, $1, $2, $12) eligible
        ))
      ORDER BY t.%2$I, t.id
      LIMIT $7 FOR UPDATE OF t SKIP LOCKED
    ), erased AS (
      DELETE FROM public.%1$I t USING doomed d
      WHERE t.tableoid = d.tableoid AND t.ctid = d.ctid
      RETURNING d.physical_name, t.id, CASE WHEN $8 THEN (to_jsonb(t)->>'organization_id')::uuid END AS org,
                -- A dispute's global UUID does not identify its two parties.
                -- Freeze their roles from the deleted row for restore matching.
                CASE WHEN $6 = 'public.marketplace_disputes' THEN jsonb_build_object(
                       'id', t.id,
                       'opened_by_organization_id', to_jsonb(t)->'opened_by_organization_id',
                       'counterparty_organization_id', to_jsonb(t)->'counterparty_organization_id')
                     WHEN $10 THEN jsonb_build_object('id', t.id)
                     ELSE public.retention_record_key_v1($6::regclass, to_jsonb(t)) END AS record_key
    )
    INSERT INTO public.retention_erasure_replay
      (relation_name, record_id, organization_id, root_relation_name, record_key)
    SELECT physical_name, id, org, $6, record_key FROM erased
  $sql$, v_table, r.timestamp_column)
  USING v_now, r.retention_days, r.state_column, r.config->>'state_key',
        r.state_values, r.relation_name, p_limit, v_has_org, v_check_shared, v_id_only, v_financial,
        CASE WHEN v_table = 'marketplace_disputes' THEN (r.config->>'retention_months')::integer END;
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END;
$function$;

REVOKE ALL ON FUNCTION public.retention_delete_batch_v1(text, integer, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.retention_delete_batch_v1(text, integer, timestamptz) TO service_role;

COMMIT;
