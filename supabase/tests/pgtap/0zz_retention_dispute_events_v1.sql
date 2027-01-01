-- Synthetic, rollback-only. Run the real opener and platform resolution RPCs.
BEGIN;
SET LOCAL timezone TO 'UTC';
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT no_plan();

SELECT ok(NOT (SELECT enabled FROM public.retention_policy_rules WHERE rule_key = 'marketplace_disputes'),
  'dispute expiry remains off');
SELECT throws_ok($$INSERT INTO public.retention_policy_rules(rule_key,category,relation_name,timestamp_column,
    retention_days,enabled) VALUES ('generic_events','marketplace','public.marketplace_events','created_at',0,true)$$,
  '23514',NULL,'no generic event deletion route');
SELECT ok((SELECT count(*) = 4 AND bool_and(NOT has_function_privilege('service_role',p.oid,'EXECUTE')
    AND NOT has_function_privilege('authenticated',p.oid,'EXECUTE')
    AND NOT has_function_privilege('anon',p.oid,'EXECUTE') AND NOT p.prosecdef)
  FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname IN (
    'retention_financial_scope_v1','retention_dispute_event_key_v1',
    'retention_check_dispute_replay_v1','retention_dispute_event_batch_v1')),
  'helpers have no client or service grants or elevated execution');
SELECT throws_ok($$SELECT public.retention_dispute_event_batch_v1('restore',2,now(),NULL)$$,
  '22023','Invalid dispute event batch','missing restore IDs never switch to live deletion');
SELECT throws_ok($$SELECT public.retention_dispute_event_batch_v1('expire',50001,now(),NULL)$$,
  '22023','Invalid dispute event batch','oversized batch denied');

CREATE TEMP TABLE parties AS SELECT gen_random_uuid() AS buyer, gen_random_uuid() AS supplier,
  gen_random_uuid() AS outsider, gen_random_uuid() AS buyer_user, gen_random_uuid() AS supplier_user,
  gen_random_uuid() AS platform_user, gen_random_uuid() AS profile;
INSERT INTO public.organizations(id,name,slug)
  SELECT id,'Synthetic','dispute-expiry-' || id FROM parties,LATERAL unnest(ARRAY[buyer,supplier,outsider]) id;
INSERT INTO auth.users(id,email)
  SELECT id,id || '@example.test' FROM parties,LATERAL unnest(ARRAY[buyer_user,supplier_user,platform_user]) id
  ON CONFLICT (id) DO NOTHING;
INSERT INTO public.users(id,organization_id,email,full_name,user_type,status,access_scope_type)
  SELECT u.id,u.org,u.id || '@example.test','Synthetic',u.kind,'active',u.scope FROM parties,
    LATERAL (VALUES (buyer_user,buyer,'ops_admin','tenant'),(supplier_user,supplier,'ops_admin','tenant'),
      (platform_user,outsider,'super_admin','platform')) u(id,org,kind,scope)
  ON CONFLICT (id) DO UPDATE SET organization_id = excluded.organization_id,user_type = excluded.user_type,
    status = excluded.status,access_scope_type = excluded.access_scope_type;
INSERT INTO public.marketplace_participant_profiles(id,organization_id,participant_type_key,display_name)
  SELECT profile,supplier,'freelancer_driver','Synthetic' FROM parties;

CREATE TEMP TABLE cases AS
  SELECT kind,gen_random_uuid() AS req,gen_random_uuid() AS offer,gen_random_uuid() AS award,
    gen_random_uuid() AS contract,gen_random_uuid() AS work,NULL::uuid AS dispute
  FROM unnest(ARRAY['due','rejected','open','unreviewed','keyed','event_hold','case_hold','work_hold',
    'recent_work','recent','extra','reputation','decision','domain','nested','shared','settlement']) kind;
INSERT INTO public.marketplace_requests(id,requester_organization_id,request_kind_key,title,status,closed_at)
  SELECT req,buyer,'capacity_block','Synthetic','completed',
    CASE WHEN kind = 'recent_work' THEN now() ELSE '1999-01-01Z'::timestamptz END FROM cases,parties;
INSERT INTO public.marketplace_offers(id,request_id,supplier_participant_profile_id,supplier_organization_id,pricing)
  SELECT offer,req,profile,supplier,'{"amount":1,"currency":"SAR"}' FROM cases,parties;
INSERT INTO public.marketplace_awards(id,request_id,offer_id,requester_organization_id,supplier_organization_id,
  supplier_participant_profile_id)
  SELECT award,req,offer,buyer,supplier,profile FROM cases,parties;
INSERT INTO public.marketplace_contracts(id,request_id,award_id,requester_organization_id,supplier_organization_id,
  supplier_participant_profile_id,status,completed_at)
  SELECT contract,req,award,buyer,supplier,profile,'completed','1999-01-01Z' FROM cases,parties;
INSERT INTO public.marketplace_work_packages(id,contract_id,request_id,award_id,requester_organization_id,
  supplier_organization_id,supplier_participant_profile_id,status,completed_at,materialization_state)
  SELECT work,contract,req,award,buyer,supplier,profile,'completed','1999-01-01Z','manual' FROM cases,parties;

-- Supply historical transaction instants without updating an immutable event,
-- changing a production routine, skipping a guard or granting test access.
CREATE FUNCTION pg_temp.fixture_clock() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  opened timestamptz := '1999-02-01 12:00Z';
  ended timestamptz := current_setting('test.dispute_end')::timestamptz;
BEGIN
  IF TG_TABLE_NAME = 'marketplace_events' THEN
    NEW.created_at := CASE WHEN NEW.event_type = 'dispute.opened' THEN opened ELSE ended END;
  ELSIF TG_OP = 'INSERT' THEN
    NEW.created_at := opened;
    NEW.updated_at := opened;
  ELSE
    NEW.resolved_at := ended;
    NEW.updated_at := ended;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER zz_fixture_time BEFORE INSERT OR UPDATE ON public.marketplace_disputes
  FOR EACH ROW EXECUTE FUNCTION pg_temp.fixture_clock();
CREATE TRIGGER zz_fixture_time BEFORE INSERT ON public.marketplace_events
  FOR EACH ROW EXECUTE FUNCTION pg_temp.fixture_clock();
CREATE FUNCTION pg_temp.act_as(p_user uuid) RETURNS void LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claim.sub',p_user::text,true),
    set_config('request.jwt.claim.role','authenticated',true),
    set_config('request.jwt.claims',jsonb_build_object('sub',p_user,'role','authenticated')::text,true);
$$;
DO $$
DECLARE
  x record;
  result uuid;
BEGIN
  FOR x IN SELECT * FROM cases,parties LOOP
    PERFORM set_config('test.dispute_end',CASE x.kind WHEN 'recent' THEN now()::text
      WHEN 'rejected' THEN '1999-03-02 12:00Z' ELSE '1999-03-01 12:00Z' END,true);
    SET LOCAL ROLE authenticated;
    PERFORM pg_temp.act_as(CASE WHEN x.kind = 'rejected' THEN x.supplier_user ELSE x.buyer_user END);
    result := (api.marketplace_dispute_open_v1(x.contract,x.work,x.kind,NULL,'general','{}',
      CASE WHEN x.kind = 'keyed' THEN 'synthetic-key' END)->>'id')::uuid;
    IF x.kind <> 'open' THEN
      PERFORM pg_temp.act_as(x.platform_user);
      PERFORM api.marketplace_dispute_resolve_v1(result,'Synthetic resolution',
        CASE WHEN x.kind = 'rejected' THEN 'rejected' ELSE 'resolved' END);
    END IF;
    RESET ROLE;
    UPDATE cases SET dispute = result WHERE kind = x.kind;
  END LOOP;
END;
$$;
DROP TRIGGER zz_fixture_time ON public.marketplace_events;
DROP TRIGGER zz_fixture_time ON public.marketplace_disputes;
SELECT is((SELECT count(*) FROM cases x JOIN public.marketplace_events e ON x.dispute = e.resource_id
  WHERE e.event_type = 'dispute.opened'),17::bigint,'every production opening emitted its event');
SELECT is((SELECT count(*) FROM cases x JOIN public.marketplace_events e ON x.dispute = e.resource_id
  WHERE e.event_type IN ('dispute.resolved','dispute.rejected')),16::bigint,'platform closure emitted the terminal event');

UPDATE public.marketplace_disputes SET retention_closed_at = resolved_at
  WHERE id IN (SELECT dispute FROM cases WHERE kind NOT IN ('open','unreviewed'));
INSERT INTO public.retention_legal_holds(relation_name,record_id,organization_id,reason,starts_at)
  SELECT 'public.marketplace_events',e.id,supplier,'Counterparty event','1999-01-01Z'::timestamptz
    FROM cases x JOIN public.marketplace_events e ON e.resource_id = x.dispute CROSS JOIN parties
    WHERE kind = 'event_hold' AND e.event_type = 'dispute.opened'
  UNION ALL SELECT 'public.marketplace_disputes',dispute,buyer,'Case','1999-01-01Z' FROM cases,parties WHERE kind = 'case_hold'
  UNION ALL SELECT 'public.marketplace_work_packages',work,supplier,'Work','1999-01-01Z' FROM cases,parties WHERE kind = 'work_hold';
INSERT INTO public.marketplace_events(organization_id,resource_type,resource_id,event_type)
  SELECT outsider,'other',dispute,'other' FROM cases,parties WHERE kind = 'extra'
  UNION ALL SELECT outsider,'other',gen_random_uuid(),'unrelated' FROM parties;
INSERT INTO public.marketplace_reputation_events(participant_profile_id,organization_id,event_type,metric_key,
  subject_resource_type,subject_resource_id)
  SELECT profile,supplier,'dispute','dispute_rate','marketplace_dispute',dispute FROM cases,parties WHERE kind = 'reputation';
INSERT INTO public.decision_log(id,organization_id,decision_category,resource_type,resource_id,
  decision_point,decision_outcome,decision_inputs,performed_by_system)
  SELECT gen_random_uuid(),buyer,'dispute.resolve','marketplace_dispute',dispute,
    'dispute_resolve_v1','resolved','{}','dispute_resolve_v1' FROM cases,parties WHERE kind = 'decision';
INSERT INTO public.domain_events(organization_id,event_type,resource_type,resource_id,payload)
  SELECT supplier,'dispute.resolved','marketplace_event',e.id,'{}'::jsonb
    FROM cases x JOIN public.marketplace_events e ON e.resource_id = x.dispute CROSS JOIN parties
    WHERE kind = 'domain' AND e.event_type = 'dispute.resolved'
  UNION ALL SELECT outsider,'dispute.resolved','other',gen_random_uuid(),
    jsonb_build_object('links',jsonb_build_array(dispute)) FROM cases,parties WHERE kind = 'nested';
CREATE TABLE public.retention_event_reference_fixture (
  event_id uuid PRIMARY KEY REFERENCES public.marketplace_events(id) ON DELETE CASCADE
);
INSERT INTO public.retention_event_reference_fixture SELECT e.id
  FROM cases x JOIN public.marketplace_events e ON x.dispute = e.resource_id
  WHERE kind = 'shared' AND e.event_type = 'dispute.opened';
INSERT INTO public.settlement_batches(organization_id,kind,scope_type,subject_type,subject_id,status)
  SELECT supplier,'payout','marketplace_contract','marketplace_contract',contract,'open'
  FROM cases,parties WHERE kind = 'settlement';

CREATE TEMP TABLE snapshot_events AS
  SELECT e.* FROM public.marketplace_events e JOIN cases x ON x.dispute = e.resource_id;
CREATE FUNCTION pg_temp.expire(p_limit integer,p_now timestamptz) RETURNS bigint LANGUAGE sql AS $$
  SELECT count(*) FROM public.retention_dispute_event_batch_v1('expire',p_limit,p_now,NULL);
$$;
SELECT is(pg_temp.expire(50,now()),0::bigint,'disabled policy leaves due cases untouched');
UPDATE public.retention_policy_rules SET enabled = true WHERE rule_key = 'marketplace_disputes';
SELECT is(public.retention_delete_batch_v1('marketplace_disputes',50,now()),0,
  'ordinary worker still retains every dispute with an event');
SELECT is(pg_temp.expire(50,'2000-03-01 11:59:59.999999Z'),0::bigint,'one microsecond before twelve calendar months');
SELECT is(pg_temp.expire(1,now()),0::bigint,'a one-row budget cannot split a pair');

-- Both starts postdate statement_timestamp(). Check the live event and the
-- shared parent predicate independently, then roll back for the healthy run.
SAVEPOINT late_holds;
DO $$
BEGIN
  INSERT INTO public.retention_legal_holds(relation_name,record_id,reason,starts_at)
    SELECT 'public.marketplace_events',e.id,'Late event',clock_timestamp()
      FROM snapshot_events e JOIN cases x ON e.resource_id = x.dispute
      WHERE x.kind = 'due' AND e.event_type = 'dispute.opened'
    UNION ALL SELECT 'public.marketplace_contracts',contract,'Late contract',clock_timestamp()
      FROM cases WHERE kind = 'rejected';
  IF pg_temp.expire(50,now()) <> 0 THEN
    RAISE EXCEPTION 'Expiry ignored holds placed after statement start';
  END IF;
END;
$$;
SELECT is((SELECT count(*) FROM public.marketplace_events e JOIN cases x ON x.dispute = e.resource_id
  WHERE x.kind IN ('due','rejected')),4::bigint,'late event and contract holds protect both eligible pairs');
ROLLBACK TO late_holds;

INSERT INTO public.retention_legal_holds(relation_name,record_id,organization_id,reason)
  SELECT 'public.organizations',buyer,buyer,'Party' FROM parties;
SELECT is(pg_temp.expire(2,'2000-03-01 12:00Z'),0::bigint,'current buyer hold overrides historical cutoff');
UPDATE public.retention_legal_holds SET record_id = supplier,organization_id = supplier FROM parties WHERE reason = 'Party';
SELECT is(pg_temp.expire(2,'2000-03-01 12:00Z'),0::bigint,'current supplier hold overrides historical cutoff');
UPDATE public.retention_legal_holds SET released_at = now() WHERE reason = 'Party';
SELECT is(pg_temp.expire(2,'2000-03-01 12:00Z'),2::bigint,'released pair expires at the exact calendar boundary');
SELECT is(pg_temp.expire(3,'infinity'),2::bigint,'reverse-party rejection expires without bypassing current age');
SELECT is(pg_temp.expire(50,now()),0::bigint,'retry deletes nothing');
SELECT results_eq($$SELECT s.id FROM snapshot_events s LEFT JOIN public.marketplace_events e USING (id)
    WHERE e.id IS NULL ORDER BY 1$$,
  $$SELECT s.id FROM snapshot_events s JOIN cases x ON x.dispute = s.resource_id
    WHERE x.kind IN ('due','rejected') ORDER BY 1$$,
  'only the two exact pairs disappeared, preserving holds, histories, extra, shared, fresh and unreleased rows');
SELECT is((SELECT count(*) FROM public.retention_event_reference_fixture),1::bigint,'no cascaded evidence loss');
SELECT results_eq($$SELECT l.record_id FROM public.retention_erasure_replay l
    JOIN snapshot_events e ON e.id = l.record_id JOIN public.marketplace_disputes d ON d.id = e.resource_id
    WHERE l.root_relation_name = 'public.marketplace_events' AND l.relation_name = l.root_relation_name
      AND l.organization_id = d.opened_by_organization_id AND l.record_key->>'dispute_id' = d.id::text
      AND l.record_key->>'request_id' = d.request_id::text
      AND l.record_key->>'contract_id' = d.contract_id::text
      AND l.record_key->>'work_package_id' = d.work_package_id::text
      AND l.record_key->>'opened_by_organization_id' = d.opened_by_organization_id::text
      AND l.record_key->>'counterparty_organization_id' = d.counterparty_organization_id::text
      AND l.record_key->>'event_type' = e.event_type AND NOT l.record_key ?| ARRAY['payload','resolution','description']
    ORDER BY 1$$,
  $$SELECT s.id FROM snapshot_events s JOIN cases x ON x.dispute = s.resource_id
    WHERE x.kind IN ('due','rejected') ORDER BY 1$$,'four separate ledger keys freeze both roles and their dispute');

-- Replay actual ledger groups, never synthetic successful receipts.
CREATE TEMP TABLE replay AS SELECT array_agg(l.id ORDER BY l.id) AS ids
  FROM public.retention_erasure_replay l JOIN snapshot_events s ON l.record_id = s.id;
CREATE TEMP TABLE originals AS SELECT s.* FROM snapshot_events s JOIN cases x ON s.resource_id = x.dispute
  WHERE x.kind IN ('due','rejected');
CREATE FUNCTION pg_temp.restore_events() RETURNS bigint LANGUAGE sql AS $$
  SELECT sum(rows_deleted) FROM replay r CROSS JOIN LATERAL
    public.retention_dispute_event_batch_v1('restore',4,now(),r.ids);
$$;
SELECT throws_ok($$SELECT public.retention_dispute_event_batch_v1('restore',4,now(),ids[1:3]) FROM replay$$,
  '22023','Unproven dispute event ledger pair','a missing ledger entry fails even without restored rows');
SELECT is(pg_temp.restore_events(),0::bigint,'all four absent events are a no-op');

SAVEPOINT absent_held;
INSERT INTO public.retention_legal_holds(relation_name,record_id,organization_id,reason)
  SELECT 'public.marketplace_contracts',contract,supplier,'Absent pair' FROM cases,parties WHERE kind = 'due';
SELECT throws_ok('SELECT pg_temp.restore_events()','55000','Held or changed dispute event ownership',
  'a held contract denies receipts for two absent events');
ROLLBACK TO absent_held;
SAVEPOINT absent_blocked;
INSERT INTO public.settlement_batches(organization_id,kind,scope_type,subject_type,subject_id,status)
  SELECT buyer,'payout','marketplace_contract','marketplace_contract',contract,'open'
  FROM cases,parties WHERE kind = 'due';
SELECT throws_ok('SELECT pg_temp.restore_events()','XX001','Dispute event replay incomplete',
  'a new settlement on a surviving parent denies absent receipts');
ROLLBACK TO absent_blocked;

SAVEPOINT referenced_missing;
INSERT INTO public.domain_events(organization_id,event_type,resource_type,resource_id,payload)
  SELECT supplier,'dispute.resolved','marketplace_event',e.id,'{}'
    FROM originals e CROSS JOIN parties WHERE e.event_type = 'dispute.resolved';
SELECT throws_ok('SELECT pg_temp.restore_events()','XX001','Dispute event replay incomplete',
  'domain evidence for an absent closure blocks a completely absent group');
INSERT INTO public.marketplace_events SELECT * FROM originals WHERE event_type = 'dispute.opened';
SELECT throws_ok('SELECT pg_temp.restore_events()','XX001','Dispute event replay incomplete',
  'domain evidence for an absent closure protects its restored opener');
SELECT is((SELECT count(*) FROM public.marketplace_events JOIN originals USING (id)),2::bigint,
  'the referenced pair and independent control both remain intact');
ROLLBACK TO referenced_missing;

SAVEPOINT missing_opener;
INSERT INTO public.marketplace_events SELECT * FROM originals WHERE event_type <> 'dispute.opened';
INSERT INTO public.domain_events(organization_id,event_type,resource_type,resource_id,payload)
  SELECT outsider,'dispute.opened','other',gen_random_uuid(),jsonb_build_object('refs',jsonb_build_array(e.id))
  FROM originals e CROSS JOIN parties WHERE e.event_type = 'dispute.opened';
SELECT throws_ok('SELECT pg_temp.restore_events()','XX001','Dispute event replay incomplete',
  'nested references to absent openers protect restored closures');
ROLLBACK TO missing_opener;

SAVEPOINT replaced_closure;
INSERT INTO public.marketplace_events SELECT * FROM originals WHERE event_type = 'dispute.opened';
INSERT INTO public.marketplace_events(created_at,organization_id,actor_user_id,resource_type,resource_id,event_type,payload)
  SELECT created_at,organization_id,actor_user_id,resource_type,resource_id,event_type,payload
  FROM originals WHERE event_type = 'dispute.resolved';
SELECT throws_ok('SELECT pg_temp.restore_events()','XX001','Dispute event replay incomplete',
  'a new closure under a different UUID cannot replace a missing ledger member');
ROLLBACK TO replaced_closure;

-- A snapshot with a different owner or payload under an erased UUID must fail
-- even if another complete pair qualifies. Each failure must be atomic.
SAVEPOINT changed_owner;
INSERT INTO public.marketplace_events(id,created_at,organization_id,actor_user_id,resource_type,resource_id,
  event_type,correlation_id,payload)
  SELECT e.id,e.created_at,CASE WHEN kind = 'due' THEN outsider ELSE organization_id END,e.actor_user_id,
    resource_type,resource_id,event_type,correlation_id,payload
  FROM originals e JOIN cases x ON x.dispute = e.resource_id CROSS JOIN parties;
SELECT throws_ok('SELECT pg_temp.restore_events()','XX001','Dispute event replay incomplete',
  'a different event owner under the original UUID stops restore');
SELECT is((SELECT count(*) FROM public.marketplace_events JOIN originals USING (id)),4::bigint,
  'failed replay rolls back even the other eligible pair');
ROLLBACK TO changed_owner;
SAVEPOINT changed_payload;
INSERT INTO public.marketplace_events(id,created_at,organization_id,actor_user_id,resource_type,resource_id,
  event_type,correlation_id,payload)
  SELECT e.id,e.created_at,e.organization_id,e.actor_user_id,resource_type,resource_id,event_type,correlation_id,
    CASE WHEN kind = 'due' AND event_type = 'dispute.opened'
      THEN jsonb_build_object('counterparty_organization_id',outsider) ELSE payload END
  FROM originals e JOIN cases x ON x.dispute = e.resource_id CROSS JOIN parties;
SELECT throws_ok('SELECT pg_temp.restore_events()','XX001','Dispute event replay incomplete',
  'different counterparty payload fails exact replay');
SELECT is(pg_temp.expire(4,now()),2::bigint,'live screening can still select the intact reverse-party pair');
SELECT is((SELECT count(*) FROM public.marketplace_events e JOIN cases x ON e.resource_id = x.dispute
  WHERE x.kind = 'due'),2::bigint,'the malformed pair remains intact');
ROLLBACK TO changed_payload;

SAVEPOINT changed_case;
UPDATE public.marketplace_disputes d SET counterparty_organization_id = outsider
  FROM parties,cases x WHERE d.id = x.dispute AND kind = 'due';
SELECT throws_ok('SELECT pg_temp.restore_events()','55000','Held or changed dispute event ownership',
  'changed case ownership fails even when every event is absent');
ROLLBACK TO changed_case;
SAVEPOINT partial;
INSERT INTO public.marketplace_events SELECT * FROM originals WHERE event_type = 'dispute.opened';
SELECT is(pg_temp.restore_events(),2::bigint,'only the two present openers count on a partial restore');
SELECT is(pg_temp.restore_events(),0::bigint,'repeated replay of a partial snapshot is empty');
ROLLBACK TO partial;

INSERT INTO public.marketplace_events TABLE originals;
INSERT INTO public.retention_legal_holds(relation_name,record_id,organization_id,reason)
  SELECT 'public.marketplace_events',e.id,supplier,'Restore' FROM parties,originals e
  WHERE e.event_type = 'dispute.resolved';
SELECT throws_ok('SELECT pg_temp.restore_events()','55000','Held or changed dispute event ownership',
  'counterparty hold blocks replay of an opener-owned event');
UPDATE public.retention_legal_holds SET organization_id = buyer FROM parties WHERE reason = 'Restore';
SELECT throws_ok('SELECT pg_temp.restore_events()','55000','Held or changed dispute event ownership',
  'opener hold blocks the same event');
UPDATE public.retention_legal_holds SET relation_name = 'public.organizations',record_id = supplier,
  organization_id = supplier FROM parties WHERE reason = 'Restore';
SELECT throws_ok('SELECT pg_temp.restore_events()','55000','Held or changed dispute event ownership',
  'an organization hold stops both role orientations');
UPDATE public.retention_legal_holds SET relation_name = 'public.marketplace_contracts',record_id = contract
  FROM cases WHERE kind = 'rejected' AND reason = 'Restore';
SELECT throws_ok('SELECT pg_temp.restore_events()','55000','Held or changed dispute event ownership',
  'a new parent hold reuses the live custody checks');
UPDATE public.retention_legal_holds SET released_at = now() WHERE reason = 'Restore';
SELECT is(pg_temp.restore_events(),4::bigint,'both released original pairs replay');
SELECT is(pg_temp.restore_events(),0::bigint,'repeat replay counts no new erasures');
SELECT is((SELECT count(*) FROM public.retention_erasure_replay l JOIN originals o ON o.id = l.record_id),
  4::bigint,'replay never logs a new live deletion');
SELECT is(public.retention_delete_batch_v1('marketplace_disputes',50,now()),2,
  'after event removal the existing parent worker can expire both production cases');
SELECT is(pg_temp.restore_events(),0::bigint,'replay remains idempotent with the disputes also absent');
INSERT INTO public.retention_legal_holds(relation_name,record_id,organization_id,reason)
  SELECT 'public.marketplace_work_packages',work,buyer,'Absent dispute' FROM cases,parties WHERE kind = 'due';
SELECT throws_ok('SELECT pg_temp.restore_events()','55000','Held or changed dispute event ownership',
  'the recorded work hold survives the absence of the dispute and events');
SELECT results_eq($$SELECT kind FROM cases x LEFT JOIN public.marketplace_disputes d ON d.id = x.dispute
  WHERE d.id IS NULL ORDER BY 1$$,$$VALUES ('due'::text),('rejected')$$,'all other disputes survive');
SELECT ok(EXISTS (SELECT FROM public.marketplace_events e JOIN parties p ON p.outsider = e.organization_id
    WHERE e.event_type = 'unrelated')
  AND EXISTS (SELECT FROM public.decision_log d JOIN cases x ON d.resource_id = x.dispute WHERE x.kind = 'decision')
  AND EXISTS (SELECT FROM public.domain_events d JOIN snapshot_events s ON s.id = d.resource_id)
  AND EXISTS (SELECT FROM public.marketplace_reputation_events r JOIN cases x ON r.subject_resource_id = x.dispute
    WHERE x.kind = 'reputation'),'other tenant, decision, domain and reputation history survive');
SELECT * FROM finish();
ROLLBACK;
