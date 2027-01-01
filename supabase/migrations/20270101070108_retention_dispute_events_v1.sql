-- OPS-01, schedule 13. Private foundation only. Never let the generic
-- timestamp worker or an alias erase the marketplace ledger. A later migration
-- must integrate event-first restore before wiring a live dispatch path.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path TO pg_catalog, public, pg_temp;

ALTER TABLE public.retention_policy_rules ADD CONSTRAINT retention_no_generic_marketplace_events
  CHECK (relation_name <> 'public.marketplace_events');

-- Hash the complete UTC records so changed actors, payloads, timestamps and
-- even a re-reviewed case cannot be mistaken for the erased version. Retain
-- neither the dispute narrative nor a copy of the event payload.
CREATE FUNCTION public.retention_dispute_event_key_v1(
  e public.marketplace_events, d public.marketplace_disputes, p_work uuid
) RETURNS jsonb LANGUAGE sql STABLE STRICT SET search_path TO pg_catalog, pg_temp SET timezone TO 'UTC'
AS $function$
  SELECT jsonb_build_object('id', e.id, 'dispute_id', d.id, 'event_type', e.event_type,
    'request_id', d.request_id, 'contract_id', d.contract_id, 'work_package_id', p_work,
    'opened_by_organization_id', d.opened_by_organization_id,
    'counterparty_organization_id', d.counterparty_organization_id,
    'dispute_sha256', encode(sha256(convert_to(to_jsonb(d)::text,'UTF8')),'hex'),
    'event_sha256', encode(sha256(convert_to(to_jsonb(e)::text,'UTF8')),'hex'));
$function$;
REVOKE ALL ON FUNCTION public.retention_dispute_event_key_v1(public.marketplace_events,public.marketplace_disputes,uuid)
  FROM PUBLIC, anon, authenticated, service_role;

-- Keep one lock order, dependency scan and closure test for live and restored
-- records. Only the private pair worker can request the case graph including
-- its events. The existing four-argument entry point still excludes every
-- linked marketplace event, including otherwise releasable pairs.
CREATE FUNCTION public.retention_financial_scope_v1(
  p_relation text, p_now timestamptz, p_days integer, p_months integer,
  p_event_limit integer, p_ids uuid[]
)
RETURNS TABLE(id uuid) LANGUAGE plpgsql VOLATILE SET search_path TO pg_catalog, pg_temp
SET timezone TO 'UTC'
AS $function$
DECLARE
  v_events boolean := p_event_limit IS NOT NULL;
  v_replay boolean := p_ids IS NOT NULL;
  v_fk record;
  v_has_fk boolean := false;
  v_hold_at timestamptz;
BEGIN
  IF (v_events AND p_relation <> 'public.marketplace_disputes') OR p_relation IS NULL
     OR p_relation NOT IN ('public.bank_accounts','public.marketplace_disputes') THEN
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
    IF v_events THEN
      LOCK TABLE public.marketplace_events IN SHARE ROW EXCLUSIVE MODE NOWAIT;
      -- No partition or inherited routing is supported by the event contract.
      IF EXISTS (SELECT FROM pg_inherits WHERE inhparent IN
          ('public.marketplace_disputes'::regclass,'public.marketplace_events'::regclass)) THEN
        RAISE EXCEPTION 'Unsupported dispute placement' USING ERRCODE = '55000';
      END IF;
    END IF;
    -- The shared FK check covers ID references. Refuse other keys and
    -- serialize FK inserts before taking the candidate snapshot.
    FOR v_fk IN
      SELECT f.conrelid::regclass AS child, EXISTS (
        SELECT FROM pg_attribute a WHERE a.attrelid = f.confrelid
          AND a.attnum = ANY(f.confkey) AND a.attname = 'id') AS uses_id
      FROM pg_constraint f WHERE f.contype = 'f' AND (f.confrelid = p_relation::regclass
        OR (v_events AND f.confrelid = 'public.marketplace_events'::regclass))
      ORDER BY f.conrelid
    LOOP
      IF NOT v_fk.uses_id THEN
        RAISE EXCEPTION 'Unsupported alternate-key dependency' USING ERRCODE = '55000';
      END IF;
      EXECUTE format('LOCK TABLE %s IN SHARE MODE NOWAIT', v_fk.child);
      v_has_fk := true;
    END LOOP;
  EXCEPTION WHEN lock_not_available THEN
    IF v_replay THEN RAISE; END IF;
    RAISE NOTICE 'Retention deferred: busy financial dependencies for %', p_relation;
    RETURN;
  END;
  IF public.retention_finance_history_missing_v1() THEN
    IF v_replay THEN RAISE EXCEPTION 'Unproven dispute history' USING ERRCODE = '55000'; END IF;
    RETURN;
  END IF;
  -- The policy or hold lock can wait past statement start. Keep the original
  -- cutoff for age and historical holds, and also check custody after locking.
  v_hold_at := clock_timestamp();
  RETURN QUERY
  WITH ledger AS MATERIALIZED (
    SELECT (l.record_key->>'dispute_id')::uuid AS dispute, l.record_id AS event_id,
      (l.record_key->>'request_id')::uuid AS request_id, (l.record_key->>'contract_id')::uuid AS contract_id,
      (l.record_key->>'work_package_id')::uuid AS work_id, l.organization_id, l.record_key
    FROM public.retention_erasure_replay l WHERE v_replay AND l.id = ANY(p_ids)
  ), candidates AS MATERIALIZED (
    SELECT b.id, b.organization_id AS org, b.key, ARRAY[b.id] AS anchors, NULL::uuid AS work_id
    FROM public.bank_accounts b
    WHERE p_relation = 'public.bank_accounts'
      AND b.retention_closed_at <= p_now - make_interval(days => p_days)
      AND public.retention_bank_eligible_v1(b, p_now)
    UNION ALL
    SELECT d.id, d.opened_by_organization_id, NULL, ARRAY[d.id,d.request_id,d.contract_id,w.id], w.id
    FROM public.marketplace_disputes d
    JOIN public.marketplace_work_packages w ON w.contract_id = d.contract_id
    WHERE p_relation = 'public.marketplace_disputes'
      -- February 29 advances to February 28. Subtracting from the cutoff misses it.
      AND d.retention_closed_at + make_interval(months => p_months) <= p_now
      AND (NOT v_replay OR (d.id,d.request_id,d.contract_id,w.id) IN
        (SELECT l.dispute,l.request_id,l.contract_id,l.work_id FROM ledger l))
      AND public.retention_dispute_eligible_v1(d, p_now)
      AND (NOT v_events OR public.retention_dispute_eligible_v1(d, v_hold_at))
      AND NOT EXISTS (SELECT FROM public.marketplace_work_packages extra
        WHERE extra.contract_id = d.contract_id AND extra.id <> w.id)
    -- A missing dispute has no current graph to inspect. Still screen the
    -- recorded anchors. Never substitute these for a surviving, ineligible case.
    UNION ALL
    SELECT DISTINCT l.dispute, l.organization_id, NULL::text,
      ARRAY[l.dispute,l.request_id,l.contract_id,l.work_id], l.work_id
    FROM ledger l WHERE NOT EXISTS (SELECT FROM public.marketplace_disputes d WHERE d.id = l.dispute)
  ), event_ids AS MATERIALIZED (
    SELECT c.id, e.id AS anchor FROM candidates c JOIN public.marketplace_events e ON e.resource_id = c.id
    WHERE v_events AND NOT v_replay
    UNION ALL SELECT l.dispute, l.event_id FROM ledger l
  ), anchors AS MATERIALIZED (
    SELECT c.id, unnest(c.anchors) AS anchor FROM candidates c
    UNION ALL SELECT a.id, a.anchor FROM event_ids a
  ), direct AS (
    -- Even a wrong type or owner for an ID is a reason to stop.
    SELECT account_id AS ref FROM public.finance_events
    UNION ALL SELECT subject_id FROM public.finance_events
    UNION ALL SELECT resource_id FROM public.bank_recon_matches
    UNION ALL SELECT subject_id FROM public.settlement_batches
    UNION ALL SELECT resource_id FROM public.billing_invoice_lines
    UNION ALL SELECT resource_id FROM public.artifact_links
    UNION ALL SELECT resource_id FROM public.tasks
  ), history AS (
    SELECT resource_id AS ref FROM public.decision_log WHERE v_events
    UNION ALL SELECT correlation_id FROM public.decision_log WHERE v_events
    UNION ALL SELECT resource_id FROM public.domain_events WHERE v_events
    UNION ALL SELECT correlation_id FROM public.domain_events WHERE v_events
    UNION ALL SELECT subject_resource_id FROM public.marketplace_reputation_events WHERE v_events
    UNION ALL SELECT correlation_id FROM public.marketplace_events WHERE v_events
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
  ), evidence AS (
    SELECT metadata AS data FROM public.artifact_links WHERE v_events
    UNION ALL SELECT decision_inputs FROM public.decision_log WHERE v_events
    UNION ALL SELECT payload FROM public.domain_events WHERE v_events
    UNION ALL SELECT payload FROM public.marketplace_reputation_events WHERE v_events
    UNION ALL SELECT payload FROM public.marketplace_events WHERE v_events
  ), refs AS MATERIALIZED (
    -- Unknown ownership protects every matching key.
    SELECT p.org, entry->>'key' AS field, lower(btrim(entry->>'value')) AS value
    FROM payloads p CROSS JOIN LATERAL jsonb_path_query(p.data,
      'strict $.** ? (@.type() == "object").keyvalue()') entry
    WHERE NOT v_events AND p.data <> '{}' AND entry->>'key' IN ('bank_account_key','default_bank_account_key',
      'bank_account_id','account_id','resource_id','subject_id','marketplace_contract_id','contract_id',
      'marketplace_dispute_id','dispute_id','marketplace_work_package_id','work_package_id',
      'marketplace_request_id','request_id')
    UNION ALL SELECT p.org, NULL, btrim(item #>> '{}')
    FROM payloads p CROSS JOIN LATERAL jsonb_path_query(p.data, 'strict $.** ? (@.type() == "string")') item
    WHERE v_events AND p.data <> '{}'
  ), evidence_refs AS (
    SELECT h.ref FROM history h
    UNION ALL SELECT CASE WHEN pg_input_is_valid(btrim(item #>> '{}'),'uuid')
                          THEN btrim(item #>> '{}')::uuid END
    FROM evidence e CROSS JOIN LATERAL jsonb_path_query(e.data, 'strict $.** ? (@.type() == "string")') item
    WHERE e.data <> '{}'
  ), blocked AS (
    SELECT a.id FROM anchors a JOIN direct dr ON dr.ref = a.anchor
    UNION ALL SELECT a.id FROM anchors a JOIN refs r
      ON CASE WHEN pg_input_is_valid(r.value,'uuid') THEN r.value::uuid END = a.anchor
    UNION ALL SELECT c.id FROM candidates c JOIN refs r ON r.value = c.key
      AND r.field IN ('bank_account_key','default_bank_account_key') AND (r.org IS NULL OR r.org = c.org)
    UNION ALL SELECT c.id FROM candidates c JOIN public.decision_log l ON l.resource_id = c.id
    UNION ALL SELECT c.id FROM candidates c JOIN public.domain_events e ON e.resource_id = c.id
    UNION ALL SELECT c.id FROM candidates c JOIN public.marketplace_events e ON e.resource_id = c.id
      WHERE NOT v_events OR (v_replay AND NOT EXISTS (
        SELECT FROM ledger l WHERE l.dispute = c.id AND l.event_id = e.id))
    UNION ALL SELECT a.id FROM event_ids a JOIN public.marketplace_events e ON e.resource_id = a.anchor
    UNION ALL SELECT a.id FROM (
      SELECT c.id, c.id AS anchor FROM candidates c WHERE v_events
      UNION ALL SELECT e.id, e.anchor FROM event_ids e
    ) a JOIN evidence_refs h ON h.ref = a.anchor
    UNION ALL SELECT c.id FROM candidates c JOIN public.marketplace_reputation_events e ON e.subject_resource_id = c.id
  ), eligible AS MATERIALIZED (
    SELECT c.id, c.work_id FROM candidates c WHERE NOT EXISTS (SELECT FROM blocked b WHERE b.id = c.id)
      AND (NOT v_has_fk OR NOT public.retention_is_shared_v1(p_relation::regclass, c.id))
  ),
  -- The platform RPCs emit exactly these two shapes in the same transactions
  -- as opening and closure. Validate every event before LIMIT, including
  -- malformed or foreign siblings. Restore may find just one member left.
  matching AS (
    SELECT a.id AS dispute, d.retention_closed_at AS ended, a.anchor AS event_id, e.event_type,
      (NOT v_has_fk OR NOT public.retention_is_shared_v1('public.marketplace_events',a.anchor))
      AND NOT EXISTS (SELECT FROM (VALUES (p_now),(v_hold_at)) t(at_time)
        WHERE public.retention_is_held_v1('public.marketplace_events',a.anchor,NULL,t.at_time)
           OR public.retention_is_held_v1('archive.marketplace_events',a.anchor,NULL,t.at_time))
      AND ((v_replay AND e.id IS NULL) OR coalesce(e.resource_id = d.id
        AND e.resource_type = 'marketplace_dispute' AND e.organization_id = d.opened_by_organization_id
        AND e.correlation_id IS NULL AND isfinite(e.created_at)
        AND ((e.event_type = 'dispute.opened' AND e.actor_user_id = d.opened_by_user_id
            AND e.created_at = d.created_at
            AND e.payload = jsonb_build_object('counterparty_organization_id', d.counterparty_organization_id))
          OR (e.event_type = 'dispute.' || d.status AND e.actor_user_id = d.resolved_by_user_id
            AND e.created_at = d.resolved_at
            AND e.payload = jsonb_build_object('resolved_by_user_id', d.resolved_by_user_id)))
        AND (NOT v_replay OR (l.organization_id = e.organization_id
          AND l.record_key = public.retention_dispute_event_key_v1(e,d,c.work_id))),false)) AS valid
    FROM eligible c JOIN event_ids a ON a.id = c.id
    LEFT JOIN public.marketplace_disputes d ON d.id = c.id
    LEFT JOIN public.marketplace_requests r ON r.id = d.request_id
    LEFT JOIN public.marketplace_events e ON e.id = a.anchor
    LEFT JOIN ledger l ON l.event_id = a.anchor AND l.dispute = a.id
    WHERE v_events AND ((v_replay AND d.id IS NULL) OR (
      isfinite(r.closed_at) AND r.closed_at + make_interval(months => p_months) <= p_now
      AND NOT public.retention_is_held_v1('public.marketplace_disputes',d.id,NULL,p_now)
      AND NOT public.retention_is_held_v1('public.marketplace_disputes',d.id,NULL,v_hold_at)))
  ), due AS (
    SELECT m.dispute FROM matching m GROUP BY m.dispute, m.ended
    HAVING count(*) = 2 AND bool_and(m.valid) AND (v_replay OR count(DISTINCT m.event_type) = 2)
    ORDER BY m.ended, m.dispute LIMIT CASE WHEN v_replay THEN p_event_limit ELSE p_event_limit / 2 END
  )
  SELECT e.id FROM eligible e WHERE NOT v_events
  UNION ALL SELECT m.event_id FROM matching m JOIN due d ON m.dispute = d.dispute;
END;
$function$;
REVOKE ALL ON FUNCTION public.retention_financial_scope_v1(text, timestamptz, integer, integer, integer, uuid[])
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.retention_financial_candidates_v1(
  p_relation text, p_now timestamptz, p_days integer, p_months integer
)
RETURNS TABLE(id uuid) LANGUAGE sql VOLATILE SET search_path TO pg_catalog, pg_temp
AS $function$
  SELECT c.id FROM public.retention_financial_scope_v1(p_relation,p_now,p_days,p_months,NULL,NULL) c;
$function$;
REVOKE ALL ON FUNCTION public.retention_financial_candidates_v1(text,timestamptz,integer,integer)
  FROM PUBLIC, anon, authenticated, service_role;

-- Validate the complete two-event ledger group even when the restored rows
-- are already absent. Neither public placement nor tenant roles are inferred.
CREATE FUNCTION public.retention_check_dispute_replay_v1(p_ids uuid[])
RETURNS void LANGUAGE plpgsql SET search_path TO pg_catalog, pg_temp SET timezone TO 'UTC'
AS $function$
DECLARE
  v_valid boolean;
BEGIN
  WITH entries AS (
    SELECT l.*, k.*
    FROM public.retention_erasure_replay l
    CROSS JOIN LATERAL jsonb_to_record(l.record_key) AS k(
      request_id uuid, contract_id uuid, work_package_id uuid,
      dispute_id uuid, opened_by_organization_id uuid, counterparty_organization_id uuid,
      event_type text, dispute_sha256 text, event_sha256 text)
    WHERE l.id = ANY(p_ids)
  ), pairs AS (
    SELECT dispute_id, count(*) AS n,
      count(*) = 2 AND count(*) FILTER (WHERE event_type = 'dispute.opened') = 1
        AND count(*) FILTER (WHERE event_type IN ('dispute.resolved','dispute.rejected')) = 1
        AND count(DISTINCT opened_by_organization_id) = 1 AND count(DISTINCT counterparty_organization_id) = 1
        AND count(DISTINCT dispute_sha256) = 1
        AND count(DISTINCT (request_id,contract_id,work_package_id)) = 1
        AND bool_and(coalesce(
          root_relation_name = 'public.marketplace_events' AND relation_name = root_relation_name
          AND organization_id = opened_by_organization_id AND organization_id <> counterparty_organization_id
          AND request_id IS NOT NULL AND contract_id IS NOT NULL AND work_package_id IS NOT NULL
          AND dispute_id IS NOT NULL AND dispute_sha256 ~ '^[0-9a-f]{64}$' AND event_sha256 ~ '^[0-9a-f]{64}$'
          AND record_key = jsonb_build_object('id', record_id, 'dispute_id', dispute_id, 'event_type', event_type,
            'request_id', request_id, 'contract_id', contract_id, 'work_package_id', work_package_id,
            'opened_by_organization_id', opened_by_organization_id,
            'counterparty_organization_id', counterparty_organization_id,
            'dispute_sha256', dispute_sha256, 'event_sha256', event_sha256),false)) AS valid
    FROM entries GROUP BY dispute_id
  )
  SELECT bool_and(valid) AND sum(n) = cardinality(p_ids)
      AND (SELECT count(DISTINCT record_id) FROM entries) = cardinality(p_ids)
    INTO v_valid FROM pairs;
  IF v_valid IS NOT TRUE THEN
    RAISE EXCEPTION 'Unproven dispute event ledger pair' USING ERRCODE = '22023';
  END IF;
END;
$function$;
REVOKE ALL ON FUNCTION public.retention_check_dispute_replay_v1(uuid[])
  FROM PUBLIC, anon, authenticated, service_role;

-- No service grant or dispatcher. Live callers supply a physical row budget
-- and NULL ledger IDs. Restore callers must supply the full manifest group.
-- The return value is one row per erasure, including zero for an absent row.
CREATE FUNCTION public.retention_dispute_event_batch_v1(
  p_mode text, p_limit integer, p_now timestamptz, p_ids uuid[]
) RETURNS TABLE(erasure_id uuid, rows_deleted integer)
LANGUAGE plpgsql SET search_path TO pg_catalog, pg_temp SET timezone TO 'UTC' SET lock_timeout TO '5s'
AS $function$
DECLARE
  v_now timestamptz := least(p_now,statement_timestamp());
  v_hold_at timestamptz;
  v_months integer;
  v_replay boolean := p_mode = 'restore';
  v_event_ids uuid[];
  v_deleted uuid[];
  v_disputes uuid[];
  v_count integer;
BEGIN
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 50000 OR p_mode IS NULL OR p_mode NOT IN ('expire','restore')
     OR v_replay <> (p_ids IS NOT NULL) OR cardinality(p_ids) > p_limit THEN
    RAISE EXCEPTION 'Invalid dispute event batch' USING ERRCODE = '22023';
  END IF;
  SELECT (r.config->>'retention_months')::integer INTO v_months
  FROM public.retention_policy_rules r
  WHERE r.rule_key = 'marketplace_disputes' AND r.relation_name = 'public.marketplace_disputes'
    AND r.enabled AND r.timestamp_column = 'retention_closed_at' AND r.config = '{"retention_months":12}'
  FOR SHARE;
  IF NOT FOUND THEN
    IF v_replay THEN RAISE EXCEPTION 'Dispute policy disabled' USING ERRCODE = '55000'; END IF;
    RETURN;
  END IF;
  IF v_replay THEN
    LOCK TABLE public.retention_erasure_replay IN SHARE MODE;
    PERFORM public.retention_check_dispute_replay_v1(p_ids);
  ELSIF p_limit < 2 OR NOT EXISTS (SELECT FROM public.marketplace_disputes d
      WHERE d.retention_closed_at + make_interval(months => v_months) <= v_now) THEN
    RETURN;
  END IF;
  LOCK TABLE public.retention_legal_holds IN SHARE MODE;
  -- Complete the lock-taking call before reading either the event or its
  -- parent. In READ COMMITTED the following statements see any prior writer.
  SELECT ARRAY(SELECT c.id FROM public.retention_financial_scope_v1(
    'public.marketplace_disputes',v_now,0,v_months,p_limit,p_ids) c) INTO v_event_ids;

  IF NOT v_replay AND cardinality(v_event_ids) = 0 THEN RETURN; END IF;
  IF v_replay THEN
    -- Check recorded custody even if the parent itself has already gone.
    v_hold_at := clock_timestamp();
    IF EXISTS (
      SELECT FROM public.retention_erasure_replay l
      LEFT JOIN public.marketplace_disputes d ON d.id = (l.record_key->>'dispute_id')::uuid
      CROSS JOIN (VALUES (v_now),(v_hold_at)) t(at_time)
      WHERE l.id = ANY(p_ids) AND (
        EXISTS (SELECT FROM (VALUES
          (l.relation_name,l.record_id,NULL::uuid),
          ('archive.marketplace_events',l.record_id,NULL),
          ('public.marketplace_disputes',(l.record_key->>'dispute_id')::uuid,NULL),
          ('public.marketplace_requests',(l.record_key->>'request_id')::uuid,NULL),
          ('public.marketplace_contracts',(l.record_key->>'contract_id')::uuid,NULL),
          ('public.marketplace_work_packages',(l.record_key->>'work_package_id')::uuid,NULL),
          ('public.organizations',l.organization_id,l.organization_id),
          ('public.organizations',(l.record_key->>'counterparty_organization_id')::uuid,
            (l.record_key->>'counterparty_organization_id')::uuid)
        ) h(rel,record_id,org) WHERE public.retention_is_held_v1(h.rel,h.record_id,h.org,t.at_time))
        OR (d.id IS NOT NULL AND (d.opened_by_organization_id <> l.organization_id
          OR d.counterparty_organization_id <> (l.record_key->>'counterparty_organization_id')::uuid
          OR encode(sha256(convert_to(to_jsonb(d)::text,'UTF8')),'hex') <> l.record_key->>'dispute_sha256'))
      )
    ) THEN
      RAISE EXCEPTION 'Held or changed dispute event ownership' USING ERRCODE = '55000';
    END IF;
    -- Scope returns both screened ledger IDs even for a partial restore.
    -- Require complete proof before narrowing the deletion to present rows.
    IF cardinality(v_event_ids) <> cardinality(p_ids) THEN
      RAISE EXCEPTION 'Dispute event replay incomplete' USING ERRCODE = 'XX001';
    END IF;
    v_event_ids := ARRAY(SELECT e.id FROM public.marketplace_events e WHERE e.id = ANY(v_event_ids));
  END IF;

  -- Only bounded UUIDs cross statements. The writer barriers taken during
  -- selection stay in force through deletion and verification.
  WITH erased AS (
    DELETE FROM ONLY public.marketplace_events t USING public.marketplace_disputes d
    JOIN public.marketplace_work_packages w ON w.contract_id = d.contract_id
    WHERE t.id = ANY(v_event_ids) AND t.resource_id = d.id
    RETURNING t.id,t.resource_id,t.organization_id,public.retention_dispute_event_key_v1(t,d,w.id) AS record_key
  ), logged AS (
    INSERT INTO public.retention_erasure_replay
      (root_relation_name,relation_name,record_id,organization_id,record_key)
    SELECT 'public.marketplace_events','public.marketplace_events',e.id,e.organization_id,e.record_key
      FROM erased e WHERE NOT v_replay
    RETURNING id
  )
  SELECT (SELECT count(*) FROM erased), ARRAY(
    SELECT id FROM logged
    UNION ALL SELECT l.id FROM erased e JOIN public.retention_erasure_replay l
      ON l.id = ANY(p_ids) AND l.record_id = e.id AND l.record_key = e.record_key
  ), ARRAY(SELECT DISTINCT resource_id FROM erased) INTO v_count, v_deleted, v_disputes;

  IF v_replay THEN
    IF v_count <> cardinality(v_deleted) OR v_count <> cardinality(v_event_ids) OR EXISTS (
        SELECT FROM public.retention_erasure_replay l JOIN public.marketplace_events e
        ON e.id = l.record_id OR e.resource_id = (l.record_key->>'dispute_id')::uuid
        WHERE l.id = ANY(p_ids)) THEN
      RAISE EXCEPTION 'Dispute event replay incomplete' USING ERRCODE = 'XX001';
    END IF;
    RETURN QUERY SELECT i.id,(d.id IS NOT NULL)::integer
      FROM unnest(p_ids) i(id) LEFT JOIN unnest(v_deleted) d(id) USING (id);
  ELSE
    IF v_count <> cardinality(v_event_ids) OR v_count <> 2 * cardinality(v_disputes)
        OR cardinality(v_deleted) <> v_count OR EXISTS (
          SELECT FROM public.marketplace_events e WHERE e.resource_id = ANY(v_disputes) OR e.id = ANY(v_event_ids)) THEN
      RAISE EXCEPTION 'Incomplete dispute event expiry' USING ERRCODE = 'XX001';
    END IF;
    RETURN QUERY SELECT i, 1 FROM unnest(v_deleted) i;
  END IF;
END;
$function$;
REVOKE ALL ON FUNCTION public.retention_dispute_event_batch_v1(text,integer,timestamptz,uuid[])
  FROM PUBLIC, anon, authenticated, service_role;
COMMIT;
