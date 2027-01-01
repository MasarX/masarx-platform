-- Synthetic, rollback-only. The periods cross leap years, in both directions.
BEGIN;
SET LOCAL timezone TO 'UTC';
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT no_plan();

SELECT is((SELECT count(*) FROM public.retention_policy_rules
  WHERE enabled AND rule_key IN ('bank_accounts','marketplace_disputes')), 0::bigint,
  'neither policy is activated by migration');
SELECT throws_ok($$UPDATE public.retention_policy_rules SET timestamp_column = 'updated_at'
  WHERE rule_key = 'bank_accounts'$$, '23514', NULL, 'cannot substitute modification time for closure');
SELECT throws_ok($$UPDATE public.retention_policy_rules SET retention_days = 365
  WHERE rule_key = 'marketplace_disputes'$$, '23514', NULL, 'cannot replace calendar months with days');
SELECT throws_ok($$INSERT INTO public.retention_policy_rules(rule_key,category,relation_name,timestamp_column,
  retention_days,config,enabled) VALUES ('other_bank','bank_accounts','public.bank_accounts',
  'created_at',0,'{"preserve_reconciled":true}',true)$$, '23514', NULL, 'no generic bank alias');
SELECT throws_ok($$INSERT INTO public.retention_policy_rules(rule_key,category,relation_name,timestamp_column,
  retention_days,enabled) VALUES ('other_dispute','marketplace','public.marketplace_disputes',
  'created_at',0,true)$$, '23514', NULL, 'no generic dispute alias');
SELECT ok(NOT EXISTS (SELECT FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
  AND p.proname IN ('guard_financial_retention_review_v1','guard_bank_ledger_reference_v1','retention_bank_eligible_v1','retention_dispute_eligible_v1',
    'retention_financial_candidates_v1','retention_finance_history_missing_v1','validate_financial_retention_rule_v1')
  AND (has_function_privilege('authenticated', p.oid, 'EXECUTE') OR has_function_privilege('anon', p.oid, 'EXECUTE')
       OR has_function_privilege('service_role', p.oid, 'EXECUTE'))), 'no direct access to internal eligibility helpers');

CREATE TEMP TABLE parties AS SELECT gen_random_uuid() AS owner_id, gen_random_uuid() AS supplier,
  gen_random_uuid() AS other_id, gen_random_uuid() AS actor, gen_random_uuid() AS profile;
INSERT INTO public.organizations(id,name,slug)
  SELECT id, 'Synthetic', 'expiry-' || id FROM parties, LATERAL unnest(ARRAY[owner_id,supplier,other_id]) id;
INSERT INTO public.users(id,organization_id,email,full_name,user_type,status,access_scope_type)
  SELECT actor,owner_id,actor || '@example.test','Synthetic','ops_admin','active','tenant' FROM parties;
INSERT INTO public.marketplace_participant_profiles(id,organization_id,participant_type_key,display_name)
  SELECT profile,supplier,'freelancer_driver','Synthetic' FROM parties;

SELECT throws_ok($$INSERT INTO public.bank_accounts(organization_id,key,currency,is_active,retention_closed_at)
  SELECT owner_id,'forged','sar',false,'1999-01-01Z' FROM parties$$, '42501',
  'Retention closure cannot be supplied on intake', 'intake cannot forge closure');
CREATE TEMP TABLE bank_cases AS
  SELECT gen_random_uuid() AS id, key, owner_id AS org FROM parties,
  unnest(ARRAY['due','fresh','active','disabled','held','unknown','vat','reopened','batch','invoice',
               'artifact','linked','future','archive','task_only','task_uuid','route_id','task_path']) key
  UNION ALL SELECT gen_random_uuid(), 'due', other_id FROM parties;
CREATE TEMP TABLE closed_tenants AS
  SELECT gen_random_uuid() AS tenant, key, CASE key
    WHEN 'due' THEN '2000-01-01 12:00Z'::timestamptz
    WHEN 'fresh' THEN '2000-01-01 12:00:00.000001Z'::timestamptz
    ELSE '1999-01-02Z'::timestamptz END AS ended
  FROM unnest(ARRAY['due','fresh','archive']) key;
INSERT INTO public.organizations(id,name,slug)
  SELECT tenant,'Synthetic','closed-' || tenant FROM closed_tenants;
INSERT INTO public.organization_lifecycle(organization_id,status,changed_at)
  SELECT tenant,CASE key WHEN 'due' THEN 'erased' ELSE 'closed' END,ended FROM closed_tenants
  ON CONFLICT (organization_id) DO UPDATE SET status = EXCLUDED.status, changed_at = EXCLUDED.changed_at;
UPDATE bank_cases x SET org = c.tenant FROM closed_tenants c, parties p
  WHERE x.key = c.key AND x.org = p.owner_id;
-- Same key as the healthy due control, scoped to the workflow tenant.
INSERT INTO bank_cases SELECT gen_random_uuid(), 'due', owner_id FROM parties;
INSERT INTO public.bank_accounts(id,organization_id,key,currency,is_active,metadata,created_at,updated_at)
  SELECT id,org,key,'sar',key = 'active',
    CASE key WHEN 'unknown' THEN '{"external_copy":true}'::jsonb WHEN 'vat' THEN '{"vat_required":true}'::jsonb
      WHEN 'disabled' THEN '{"retention_closed_at":"1999-01-01"}'::jsonb ELSE '{}'::jsonb END,
    '1998-12-01Z','1999-01-01Z' FROM bank_cases;
CREATE TEMP TABLE bank_snapshot AS
  SELECT b.* FROM public.bank_accounts b JOIN closed_tenants c ON c.tenant = b.organization_id
  WHERE c.key = 'due';
SELECT throws_ok($$UPDATE public.bank_accounts SET retention_closed_at = '1999-01-02Z'
  WHERE id IN (SELECT id FROM bank_cases WHERE key = 'active')$$, '22023','Active bank account',
  'an active account cannot receive clearance');
SELECT throws_ok($$UPDATE public.bank_accounts SET retention_closed_at = '1999-01-02Z'
  WHERE id IN (SELECT id FROM bank_cases WHERE key = 'disabled')$$, '22023','Unconfirmed bank closure',
  'even a privileged historical update needs a matching lifecycle event');
INSERT INTO public.organization_lifecycle(organization_id,status,changed_at)
  SELECT owner_id,'closed','1999-01-02Z' FROM parties
  ON CONFLICT (organization_id) DO UPDATE SET status = EXCLUDED.status, changed_at = EXCLUDED.changed_at;
UPDATE public.bank_accounts b SET retention_closed_at = l.changed_at
FROM bank_cases x JOIN public.organization_lifecycle l ON x.org = l.organization_id
WHERE x.id = b.id AND b.key NOT IN ('active','disabled','future');
UPDATE public.bank_accounts SET retention_closed_at = statement_timestamp()
  WHERE id IN (SELECT id FROM bank_cases WHERE key = 'future');
UPDATE public.bank_accounts SET is_active = true WHERE id IN (SELECT id FROM bank_cases WHERE key = 'reopened');
UPDATE public.bank_accounts SET is_active = false WHERE id IN (SELECT id FROM bank_cases WHERE key = 'reopened');
SELECT is((SELECT retention_closed_at FROM public.bank_accounts WHERE id IN
  (SELECT id FROM bank_cases WHERE key = 'reopened')), NULL::timestamptz, 'reopening invalidates clearance');
INSERT INTO public.retention_legal_holds(relation_name,record_id,organization_id,reason,starts_at)
  SELECT 'public.bank_accounts',id,org,'Synthetic','1999-01-01Z' FROM bank_cases WHERE key = 'held';
INSERT INTO public.settlement_batches(organization_id,kind,scope_type,status,metadata)
  SELECT org,'payout','marketplace_contract','open',jsonb_build_object('source',
    jsonb_build_object('bank_account_key',upper(key))) FROM bank_cases WHERE key = 'batch';
-- Reconciliation reads the latest task event, independently of tasks.metadata.
WITH task_type AS (
  INSERT INTO public.task_types(organization_id,key,name)
    SELECT owner_id,'retention_deposit','Synthetic deposit' FROM parties
    RETURNING id,organization_id,key
), task AS (
  INSERT INTO public.tasks(organization_id,task_type_id,task_type_key,status,priority)
    SELECT organization_id,id,key,'open',1 FROM task_type RETURNING id,organization_id
)
INSERT INTO public.task_events(task_id,organization_id,event_type,payload,task_version)
  SELECT t.id,t.organization_id,'created',
    jsonb_build_object('bank_account_key',' TASK_ONLY ','details',jsonb_build_object('bank_account_id',x.id),
      'transfer',jsonb_build_object('route',' TASK_PATH ')),1
  FROM task t JOIN bank_cases x ON x.org = t.organization_id AND x.key = 'task_uuid';
CREATE TEMP TABLE route_fixture AS SELECT gen_random_uuid() AS template, gen_random_uuid() AS step,
  gen_random_uuid() AS run, owner_id AS org FROM parties;
INSERT INTO public.workflow_templates(id,name,version,status,scope_type,scope_id)
  SELECT template,'Synthetic bank routes',1,'active','tenant',org FROM route_fixture;
INSERT INTO public.workflow_template_steps(id,workflow_template_id,sequence_order,operation_name,
  transition_condition,handler_key,handler_version,enabled,metadata)
  SELECT step,template,1,'deposit_bank_statement_match','always','bank_statement_match','v1',true,
    '{"expected_task_context_key":"slip","bank_account_key_task_payload_path":"$.event.payload.transfer.route"}'
  FROM route_fixture;
INSERT INTO public.workflow_runs(id,workflow_template_id,workflow_template_version,entry_point,workflow_status,context)
  SELECT f.run,f.template,1,'manual','in_progress',jsonb_build_object('organization_id',f.org,
    'slip',jsonb_build_object('task_id',t.id),'destination',replace(x.id::text,'-',''))
  FROM route_fixture f JOIN public.tasks t ON t.organization_id = f.org AND t.task_type_key = 'retention_deposit'
    JOIN bank_cases x ON x.org = f.org AND x.key = 'route_id';
INSERT INTO public.workflow_run_steps(workflow_run_id,workflow_template_step_id,sequence_order,operation_name,
  max_retries,handler_key,step_status,operation_result,metadata)
  SELECT run,step,1,'deposit_bank_statement_match',0,'bank_statement_match','pending',
    '{"routes":[" DUE "]}','{"bank_account_id_path":"$.context.destination",
      "bank_account_key_path":"$.operation_result.routes[0]"}' FROM route_fixture;
INSERT INTO public.clients(id,organization_id,name,slug)
  SELECT gen_random_uuid(),owner_id,'Synthetic','retention-client' FROM parties;
INSERT INTO public.billing_invoices(organization_id,client_id,currency,metadata)
  SELECT c.organization_id,c.id,'SAR',jsonb_build_object('bank_account_id',x.id)
  FROM public.clients c JOIN bank_cases x ON x.org = c.organization_id AND x.key = 'invoice';
INSERT INTO public.artifacts(organization_id,storage_bucket,storage_key)
  SELECT owner_id,'synthetic',owner_id::text FROM parties;
INSERT INTO public.artifact_links(organization_id,artifact_id,resource_type,resource_id)
  SELECT a.organization_id,a.id,'bank_account',x.id FROM public.artifacts a JOIN bank_cases x
    ON a.organization_id = x.org AND x.key = 'artifact';
-- A future cascading FK must not silently delete the child.
CREATE TABLE public.retention_bank_reference_fixture (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), account_id uuid REFERENCES public.bank_accounts(id) ON DELETE CASCADE
);
INSERT INTO public.retention_bank_reference_fixture(account_id) SELECT id FROM bank_cases WHERE key = 'linked';
INSERT INTO public.archiving_history(table_name,partition_name,action,outcome)
  VALUES ('finance_events','finance_events_synthetic','archive','success');
UPDATE public.retention_policy_rules SET enabled = true WHERE rule_key IN ('bank_accounts','marketplace_disputes');
SELECT is(public.retention_delete_batch_v1('bank_accounts',10,'2000-03-31 12:00Z'),0,
  'unverified archive custody blocks all accounts');
DELETE FROM public.archiving_history WHERE partition_name = 'finance_events_synthetic';
CREATE TABLE archive.finance_events_untracked_retention (id uuid);
SELECT is(public.retention_delete_batch_v1('bank_accounts',10,'2000-03-31 12:00Z'),0,
  'a detached unregistered ledger also blocks deletion');
ALTER TABLE archive.finance_events_untracked_retention RENAME TO renamed_ledger;
ALTER TABLE archive.renamed_ledger ADD COLUMN account_id uuid, ADD COLUMN subject_id uuid, ADD COLUMN occurred_at timestamptz;
SELECT is(public.retention_delete_batch_v1('bank_accounts',10,'2000-03-31 12:00Z'),0,
  'the ledger shape catches a renamed archive with no history');
DROP TABLE archive.renamed_ledger;
CREATE TABLE public.decision_log_retention_fixture PARTITION OF public.decision_log_p0
  FOR VALUES FROM ('1998-01-01Z') TO ('1998-02-01Z');
SELECT is(public.retention_finance_history_missing_v1(),false,'an attached decision partition has known custody');
INSERT INTO public.decision_log(organization_id,resource_id,resource_type,decision_category,decision_point,
  decision_outcome,timestamp)
  SELECT organization_id,id,'bank_account','finance','bank_statement_ingest','recorded','1998-01-15Z' FROM bank_snapshot;
ALTER TABLE public.decision_log_p0 DETACH PARTITION public.decision_log_retention_fixture;
ALTER TABLE public.decision_log_retention_fixture RENAME TO detached_decisions;
ALTER TABLE public.detached_decisions SET SCHEMA archive;
SELECT is(public.retention_delete_batch_v1('bank_accounts',10,'2000-03-31 12:00Z'),0,
  'a renamed decision partition with no history still blocks erasure');
DROP TABLE archive.detached_decisions;
SAVEPOINT alternate_reference;
CREATE TABLE public.retention_bank_key_fixture (
  organization_id uuid, key text,
  FOREIGN KEY (organization_id,key) REFERENCES public.bank_accounts(organization_id,key) ON DELETE CASCADE
);
INSERT INTO public.retention_bank_key_fixture SELECT tenant,key FROM closed_tenants WHERE key = 'due';
SELECT throws_ok($$SELECT public.retention_delete_batch_v1('bank_accounts',10,'2000-03-31 12:00Z')$$,
  '55000','Unsupported alternate-key dependency','a key-based FK cannot silently cascade');
SELECT is((SELECT count(*) FROM public.retention_bank_key_fixture),1::bigint,'alternate-key child survives');
ROLLBACK TO alternate_reference;
INSERT INTO public.retention_legal_holds(relation_name,record_id,reason)
  SELECT 'public.bank_accounts',id,'Current global hold' FROM bank_cases WHERE key = 'archive';
SELECT is(public.retention_delete_batch_v1('bank_accounts',1,'2000-03-31 11:59:59.999999Z'),0,
  'one microsecond short of ninety days');
SET LOCAL ROLE service_role;
SELECT is(public.retention_delete_batch_v1('bank_accounts',1,'2000-03-31 12:00Z'),1,
  'first unblocked closure expires at ninety days, even behind older blocked rows');
SELECT is(public.retention_delete_batch_v1('bank_accounts',1,'2000-03-31 12:00Z'),0,'retry is empty');
RESET ROLE;
SELECT results_eq($$SELECT x.id FROM bank_cases x LEFT JOIN public.bank_accounts b ON b.id = x.id WHERE b.id IS NULL$$,
  $$SELECT x.id FROM bank_cases x JOIN closed_tenants c ON x.org = c.tenant WHERE x.key = 'due'$$,
  'exact expiry preserves fresh, reconcilable, VAT, held, active, reactivated and other-tenant details');
SELECT is((SELECT count(*) FROM public.bank_accounts b JOIN bank_cases x USING(id)
  WHERE x.key IN ('task_only','task_uuid')),2::bigint,'task event key and nested UUID both protect accounts');
SELECT results_eq($$SELECT b.key FROM public.bank_accounts b JOIN route_fixture f ON b.organization_id = f.org
  WHERE b.key IN ('route_id','due','task_path') ORDER BY 1$$,
  $$VALUES ('due'::text),('route_id'),('task_path')$$,
  'custom context ID, operation-result key and task payload paths protect the workflow tenant only');
SELECT is((SELECT count(*) FROM public.retention_bank_reference_fixture),1::bigint,'no cascaded loss');
SELECT is((SELECT count(*) FROM public.retention_erasure_replay e JOIN bank_cases x ON x.id = e.record_id
  WHERE e.organization_id = x.org AND e.root_relation_name = 'public.bank_accounts'
    AND e.record_key = jsonb_build_object('id',x.id)),1::bigint,'exactly one bank replay key');
SELECT is(public.retention_delete_batch_v1('bank_accounts',10,'infinity'),1,
  'a future cutoff can expire fresh historical data but cannot bypass the current ninety-day floor');
SELECT ok(EXISTS (SELECT FROM public.bank_accounts b JOIN bank_cases x USING (id) WHERE x.key = 'future'),
  'a caller cannot erase a just-closed account');

-- Exercise the insert boundary after deletion, as a waiting writer would.
-- A failure must roll back both its decision and its idempotency claim.
SELECT throws_ok($$SELECT public.record_bank_statement_event_v1(jsonb_build_object(
  'organization_id',x.org,'bank_account_id',x.id,'amount',1,'currency','SAR',
  'direction','in','idempotency_key','synthetic-late-statement'))
  FROM bank_cases x JOIN closed_tenants c ON c.tenant = x.org WHERE x.key = 'due'$$,
  '23503',NULL,'the statement RPC cannot write to an erased UUID before or after the pre-audit lock migration');
SELECT ok(NOT EXISTS (SELECT FROM public.finance_event_dedupe f JOIN closed_tenants c ON c.tenant = f.organization_id
  WHERE f.idempotency_key = 'synthetic-late-statement') AND NOT EXISTS (
    SELECT FROM public.decision_log d JOIN bank_cases x ON d.resource_id = x.id WHERE x.key = 'due'),
  'failed statement leaves no decision or dedupe claim');
SELECT throws_ok($$INSERT INTO public.finance_events(organization_id,event_type,direction,amount,currency,
  account_type,subject_type,subject_id)
  SELECT p.other_id,'bank_statement','in',1,'SAR','external','bank',x.id
  FROM bank_cases x, parties p WHERE x.key = 'active'$$,
  '23503','Missing bank account in ledger organization','legacy subject references require the same tenant');
SELECT lives_ok($$SELECT public.record_bank_statement_event_v1(jsonb_build_object(
  'organization_id',org,'bank_account_id',id,'amount',1,'currency','SAR',
  'direction','in','idempotency_key','synthetic-current-statement'))
  FROM bank_cases WHERE key = 'active'$$,'an existing account still accepts a statement');
SELECT is((SELECT count(*) FROM public.finance_events f JOIN bank_cases x ON f.account_id = x.id
  WHERE x.key = 'active' AND f.subject_id = x.id AND f.organization_id = x.org),1::bigint,
  'valid statement has both bank references and the right tenant');

-- Completed manual work is independent of the disposition of the dispute.
-- Use separate contracts so that one unresolved sibling cannot mask any other test.
CREATE TEMP TABLE cases AS
  SELECT kind,gen_random_uuid() AS dispute,gen_random_uuid() AS req,gen_random_uuid() AS offer,
    gen_random_uuid() AS award,gen_random_uuid() AS contract,gen_random_uuid() AS work,
    CASE kind WHEN 'leap' THEN '2000-02-29 12:00Z'::timestamptz
      WHEN 'fresh' THEN '1999-03-01 12:00:00.000001Z'::timestamptz
      WHEN 'due' THEN '1999-03-01 12:00Z'::timestamptz ELSE '1999-02-01Z'::timestamptz END AS ended
  FROM unnest(ARRAY['due','leap','fresh','held','parent_hold','event','reputation','unknown','open',
    'reopened','unreviewed','sibling','cross_tenant','settlement','reversed','active','artifact','failed']) kind;
INSERT INTO public.marketplace_requests(id,requester_organization_id,request_kind_key,title,status,closed_at)
  SELECT req,owner_id,'capacity_block','Synthetic','completed','1999-01-01Z' FROM cases,parties;
INSERT INTO public.marketplace_offers(id,request_id,supplier_participant_profile_id,supplier_organization_id,pricing)
  SELECT offer,req,profile,supplier,'{"amount":1,"currency":"SAR"}' FROM cases,parties;
INSERT INTO public.marketplace_awards(id,request_id,offer_id,requester_organization_id,supplier_organization_id,
  supplier_participant_profile_id)
  SELECT award,req,offer,owner_id,supplier,profile FROM cases,parties;
INSERT INTO public.marketplace_contracts(id,request_id,award_id,requester_organization_id,supplier_organization_id,
  supplier_participant_profile_id,status,completed_at,settlement_reversed_at)
  SELECT contract,req,award,owner_id,supplier,profile,CASE kind WHEN 'active' THEN 'active' ELSE 'completed' END,
    '1999-01-01Z',CASE WHEN kind = 'reversed' THEN '1999-01-02Z'::timestamptz END FROM cases,parties;
INSERT INTO public.marketplace_work_packages(id,contract_id,request_id,award_id,requester_organization_id,
  supplier_organization_id,supplier_participant_profile_id,status,completed_at,materialization_state)
  SELECT work,contract,req,award,owner_id,supplier,profile,'completed','1999-01-01Z',
    CASE kind WHEN 'failed' THEN 'failed' ELSE 'manual' END FROM cases,parties;
INSERT INTO public.marketplace_disputes(id,request_id,contract_id,work_package_id,opened_by_organization_id,
  counterparty_organization_id,status,title,resolved_by_user_id,resolved_at,created_at,updated_at,metadata)
  SELECT dispute,req,contract,work,CASE WHEN kind = 'leap' THEN supplier ELSE owner_id END,
    CASE kind WHEN 'cross_tenant' THEN other_id WHEN 'leap' THEN owner_id ELSE supplier END,
    CASE kind WHEN 'leap' THEN 'rejected' WHEN 'open' THEN 'open' ELSE 'resolved' END,
    kind,actor,ended,'1998-12-01Z',ended,CASE WHEN kind = 'unknown' THEN '{"evidence":"external"}'::jsonb
      ELSE '{}'::jsonb END FROM cases,parties;
CREATE TEMP TABLE dispute_snapshot AS
  SELECT d.* FROM public.marketplace_disputes d JOIN cases x ON x.dispute = d.id WHERE x.kind = 'leap';
SELECT throws_ok($$UPDATE public.marketplace_disputes SET retention_closed_at = resolved_at
  WHERE id = (SELECT dispute FROM cases WHERE kind = 'open')$$, '22023',
  'Unconfirmed dispute resolution','stale resolution on an open dispute cannot qualify');
UPDATE public.marketplace_disputes SET retention_closed_at = resolved_at
  WHERE id IN (SELECT dispute FROM cases WHERE kind NOT IN ('open','unreviewed'));
UPDATE public.marketplace_disputes SET status = 'under_review' WHERE id = (SELECT dispute FROM cases WHERE kind = 'reopened');
UPDATE public.marketplace_disputes SET status = 'resolved' WHERE id = (SELECT dispute FROM cases WHERE kind = 'reopened');
SELECT is((SELECT retention_closed_at FROM public.marketplace_disputes WHERE id =
  (SELECT dispute FROM cases WHERE kind = 'reopened')),NULL::timestamptz,'reclosing cannot reuse old approval');
INSERT INTO public.marketplace_disputes(request_id,contract_id,work_package_id,opened_by_organization_id,
  counterparty_organization_id,status,title)
  SELECT req,contract,work,supplier,owner_id,'under_review','Synthetic sibling' FROM cases,parties WHERE kind = 'sibling';
INSERT INTO public.retention_legal_holds(relation_name,record_id,organization_id,reason,starts_at)
  SELECT 'public.marketplace_disputes',dispute,supplier,'Counterparty hold','1999-01-01Z'
  FROM cases,parties WHERE kind = 'held'
  UNION ALL SELECT 'public.marketplace_contracts',contract,owner_id,'Contract hold','1999-01-01Z'::timestamptz
  FROM cases,parties WHERE kind = 'parent_hold';
-- Every successful production opening writes this event. The event-free due
-- controls exercise eligibility after separate custody clearance only.
SELECT public.marketplace_append_event_v1(owner_id, 'marketplace_dispute', dispute, 'dispute.opened',
  jsonb_build_object('counterparty_organization_id',supplier))
FROM cases,parties WHERE kind = 'event';
INSERT INTO public.marketplace_reputation_events(participant_profile_id,organization_id,event_type,metric_key,
  subject_resource_type,subject_resource_id)
  SELECT profile,supplier,'dispute','dispute_rate','marketplace_dispute',dispute FROM cases,parties WHERE kind = 'reputation';
INSERT INTO public.artifact_links(organization_id,artifact_id,resource_type,resource_id)
  SELECT a.organization_id,a.id,'marketplace_dispute',dispute FROM cases,parties
  JOIN public.artifacts a ON a.organization_id = owner_id WHERE kind = 'artifact';
INSERT INTO public.settlement_batches(organization_id,kind,scope_type,subject_type,subject_id,status)
  SELECT supplier,'payout','marketplace_contract','marketplace_contract',contract,'open'
  FROM cases,parties WHERE kind = 'settlement';

-- The restore worker uses the same pre-delete candidate set, before combining
-- it with its own record and physical-table holds and immutable event keys.
SAVEPOINT party_review;
INSERT INTO public.retention_legal_holds(relation_name,record_id,organization_id,reason,starts_at)
  SELECT 'public.organizations',supplier,supplier,'Counterparty review','1999-01-01Z' FROM parties;
SELECT is((SELECT count(*) FROM public.retention_financial_candidates_v1(
  'public.marketplace_disputes','2000-03-01 12:00Z',0,12)),0::bigint,
  'counterparty organization hold excludes the due row from live and restore eligibility');
UPDATE public.retention_legal_holds SET record_id = owner_id,organization_id = owner_id
  FROM parties WHERE reason = 'Counterparty review';
SELECT is((SELECT count(*) FROM public.retention_financial_candidates_v1(
  'public.marketplace_disputes','2000-03-01 12:00Z',0,12)),0::bigint,
  'opener organization hold also excludes the due row from both paths');
ROLLBACK TO party_review;
SELECT results_eq($$SELECT x.kind FROM public.retention_financial_candidates_v1(
  'public.marketplace_disputes','2000-03-01 12:00Z',0,12) c JOIN cases x ON x.dispute = c.id ORDER BY 1$$,
  $$VALUES ('due'::text),('held')$$,
  'shared custody excludes retained events, active work, contract holds, failed materialization and settlement links');

SET LOCAL ROLE service_role;
SELECT is(public.retention_delete_batch_v1('marketplace_disputes',1,'2000-02-29 12:00Z'),0,
  '365 days does not complete twelve calendar months across February 29');
SELECT is(public.retention_delete_batch_v1('marketplace_disputes',1,'2000-03-01 12:00Z'),1,
  'an exclusive resolved row is due at its exact anniversary');
SELECT is(public.retention_delete_batch_v1('marketplace_disputes',10,'2000-03-01 12:00Z'),0,
  'retry leaves the fresh row and every blocked dispute in place');
RESET ROLE;
SELECT results_eq($$SELECT x.kind FROM cases x LEFT JOIN public.marketplace_disputes d ON d.id = x.dispute
  WHERE d.id IS NULL$$, $$VALUES ('due'::text)$$,
  'only the reviewed, closed, unheld row without shared history disappears');
SELECT is(public.retention_delete_batch_v1('marketplace_disputes',1,'2001-02-28 11:59:59.999999Z'),1,
  'only the previously fresh row is now due');
SELECT ok(EXISTS (SELECT FROM public.marketplace_disputes WHERE id = (SELECT dispute FROM cases WHERE kind = 'leap')),
  'one microsecond before a leap day anniversary the rejected dispute remains');
SELECT is(public.retention_delete_batch_v1('marketplace_disputes',1,'2001-02-28 12:00Z'),1,
  'February 29 advances to February 28 in the next year');
SELECT is(public.retention_delete_batch_v1('marketplace_disputes',10,'2001-02-28 12:00Z'),0,'no duplicate deletion');
SELECT results_eq($$SELECT x.kind FROM public.retention_erasure_replay e JOIN cases x ON x.dispute = e.record_id
  CROSS JOIN parties p
  WHERE e.organization_id IS NULL AND e.root_relation_name = 'public.marketplace_disputes'
    AND e.relation_name = e.root_relation_name AND e.record_key = jsonb_build_object(
      'id',x.dispute,
      'opened_by_organization_id',CASE WHEN x.kind = 'leap' THEN p.supplier ELSE p.owner_id END,
      'counterparty_organization_id',CASE WHEN x.kind = 'leap' THEN p.owner_id ELSE p.supplier END)
  ORDER BY 1$$, $$VALUES ('due'::text),('fresh'),('leap')$$,
  'replay freezes both party roles, including disputes opened by the supplier');
SET LOCAL ROLE service_role;
SELECT throws_ok($$UPDATE public.retention_erasure_replay
  SET record_key = record_key - 'counterparty_organization_id'
  WHERE root_relation_name = 'public.marketplace_disputes'$$,
  '42501',NULL,'batch operators cannot rewrite dispute provenance');
RESET ROLE;
SELECT ok(EXISTS (SELECT FROM public.marketplace_disputes d JOIN cases x ON x.dispute = d.id
  WHERE x.kind = 'failed'),'failed materialization blocks expiry despite completed status');
SELECT is((SELECT count(*) FROM cases x JOIN public.marketplace_disputes d ON d.id = x.dispute
  JOIN public.marketplace_events e ON e.resource_id = d.id
  WHERE x.kind = 'event' AND e.resource_type = 'marketplace_dispute' AND e.event_type = 'dispute.opened'),
  1::bigint, 'the production opening event and its otherwise expired dispute survive every batch');
SELECT is((SELECT count(*) FROM public.artifact_links l JOIN public.artifacts a ON a.id = l.artifact_id
  JOIN parties p ON a.organization_id = p.owner_id),2::bigint,'shared bank and dispute evidence remains intact');

-- Restore two pre-review rows. Keep the actual five ledger entries written
-- by the live batches above, including the supplier-opened dispute.
INSERT INTO public.bank_accounts TABLE bank_snapshot;
UPDATE public.bank_accounts b SET retention_closed_at = l.changed_at
  FROM public.organization_lifecycle l JOIN bank_snapshot s ON s.organization_id = l.organization_id
  WHERE b.id = s.id;
INSERT INTO public.marketplace_disputes TABLE dispute_snapshot;
UPDATE public.marketplace_disputes SET retention_closed_at = resolved_at WHERE id IN (SELECT id FROM dispute_snapshot);
SELECT results_eq($$
  SELECT e.record_id FROM public.retention_erasure_replay e JOIN (
    SELECT id FROM public.retention_financial_candidates_v1('public.bank_accounts',statement_timestamp(),90,NULL)
    UNION ALL
    SELECT id FROM public.retention_financial_candidates_v1('public.marketplace_disputes',statement_timestamp(),0,12)
  ) eligible ON eligible.id = e.record_id ORDER BY 1$$,
  $$SELECT id FROM bank_snapshot UNION ALL SELECT id FROM dispute_snapshot ORDER BY 1$$,
  'only both restored records qualify against the real erasure ledger');

-- The restore workflow ships independently. Exercise it whenever installed,
-- without synthesizing its receipts, manifest or financial identities.
CREATE FUNCTION pg_temp.check_financial_restore() RETURNS SETOF text
LANGUAGE plpgsql AS $function$
DECLARE
  cutoff pg_snapshot := format('%1$s:%1$s:', pg_current_xact_id())::pg_snapshot;
  session_id uuid;
  digest bytea;
  result jsonb;
BEGIN
  IF to_regclass('public.retention_restore_sessions') IS NULL THEN RETURN; END IF;
  session_id := public.start_retention_restore_v1(public.register_backup_expiry_v1(
    'test','database_snapshot','financial',now() - interval '1 day',now() + interval '1 day',
    'inventory',NULL,cutoff),'isolated','offline');
  digest := public.retention_replay_manifest_v1(cutoff);
  result := public.replay_erasure_after_restore_v1(session_id,digest);
  RETURN NEXT is(result,jsonb_build_object('restore_id',session_id,'events_seen',5,
    'rows_deleted',2,'status','verified'),'restore verifies both live erasure keys and three absent records');
  RETURN NEXT ok(NOT EXISTS (SELECT FROM public.bank_accounts JOIN bank_snapshot USING (id))
    AND NOT EXISTS (SELECT FROM public.marketplace_disputes JOIN dispute_snapshot USING (id))
    AND EXISTS (SELECT FROM public.bank_accounts b JOIN parties p ON b.organization_id = p.other_id WHERE b.key = 'due'),
    'replay removes both restored rows and preserves the same bank key in another tenant');
  RETURN NEXT is(public.replay_erasure_after_restore_v1(session_id,digest),result,
    'replaying the same manifest does not double-count the receipts');
END;
$function$;
SELECT * FROM pg_temp.check_financial_restore();
SELECT * FROM finish();
ROLLBACK;
