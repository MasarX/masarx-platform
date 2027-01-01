BEGIN;
SET LOCAL search_path = public, extensions, pgtap, pg_temp;
SET LOCAL timezone = 'UTC';
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(94);

SELECT ok((SELECT count(*) = 5 AND bool_and(c.relrowsecurity)
    AND bool_and(NOT has_table_privilege('service_role', c.oid, 'INSERT,UPDATE,DELETE,TRUNCATE'))
    AND bool_and(NOT has_table_privilege('authenticated', c.oid, 'SELECT'))
  FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relname IN
  ('retention_backup_expiry','retention_backup_inventory','retention_restore_sessions',
   'retention_restore_replays','retention_archive_copies')), 'evidence cannot be rewritten via the API');
SELECT ok((SELECT count(*) = 7 AND bool_and(NOT p.prosecdef)
    AND bool_and(NOT has_function_privilege('service_role', p.oid, 'EXECUTE'))
    AND bool_and(NOT has_function_privilege('authenticated', p.oid, 'EXECUTE'))
    AND bool_and(NOT has_function_privilege('anon', p.oid, 'EXECUTE'))
  FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname IN
  ('register_backup_expiry_v1','expire_backup_metadata_v1','start_retention_restore_v1',
   'capture_retention_archive_v1','expire_archive_partitions_v1','retention_replay_manifest_v1',
   'replay_erasure_after_restore_v1')), 'only the custodian runs the evidence and replay workflows');

SELECT throws_ok($$SELECT register_backup_expiry_v1('test','object_copy','late','2000-01-01Z','2000-01-31 00:00:01Z','i')$$,
  '23514', NULL, 'provider expiry cannot exceed 30 days');
SELECT throws_ok($$SELECT register_backup_expiry_v1('test','object_copy','blank','2000-01-01Z','2000-01-31Z',' ')$$,
  '23514', NULL, 'missing source inventory evidence is rejected');
CREATE TEMP TABLE copies AS SELECT register_backup_expiry_v1('test','object_copy',k,'2000-01-01Z','2000-01-31Z',k) AS id, k
  FROM unnest(ARRAY['due','missing']) k;
SELECT is(register_backup_expiry_v1('test','object_copy','due','2000-01-01Z','2000-01-31Z','due'),
  (SELECT id FROM copies WHERE k = 'due'), 'duplicate inventory is idempotent');
SELECT throws_ok($$SELECT register_backup_expiry_v1('test','object_copy','due','2000-01-01Z','2000-01-30Z','due')$$,
  '22023', NULL, 'a retry cannot alter provider expiry');
SELECT throws_ok($$SELECT expire_backup_metadata_v1((SELECT id FROM copies WHERE k='due'),'2000-01-31Z','gone',NULL)$$,
  '22023', NULL, 'inventory absence alone does not prove restore point expiry');
SELECT throws_ok($$SELECT expire_backup_metadata_v1((SELECT id FROM copies WHERE k='due'),'2000-01-30Z','gone','points')$$,
  '22023', NULL, 'early evidence cannot retire the copy');
SELECT throws_ok($$SELECT expire_backup_metadata_v1((SELECT id FROM copies WHERE k='due'),'infinity','gone','points')$$,
  '22023', NULL, 'future evidence cannot retire the copy');
INSERT INTO retention_legal_holds(relation_name,record_id,reason,starts_at)
  SELECT 'public.retention_backup_expiry', id, 'synthetic', '2000-02-01Z' FROM copies WHERE k='due';
SELECT throws_ok($$SELECT expire_backup_metadata_v1((SELECT id FROM copies WHERE k='due'),'2000-01-31Z','gone','points')$$,
  '55000', NULL, 'an active hold blocks even an earlier provider receipt');
UPDATE retention_legal_holds SET released_at = '2000-02-02Z' WHERE reason = 'synthetic';
SELECT is(expire_backup_metadata_v1((SELECT id FROM copies WHERE k='due'),'2000-01-31Z','gone','points'),1,
  'confirmed expiry retires one inventory row');
SELECT is(expire_backup_metadata_v1((SELECT id FROM copies WHERE k='due'),'2000-01-31Z','gone','points'),0,
  'repeat expiry is a no-op');
SELECT ok(EXISTS (SELECT FROM retention_backup_expiry b JOIN copies c USING (id) WHERE c.k='due'
    AND b.destroyed_at='2000-01-31Z' AND b.absence_ref='gone' AND b.restore_points_ref='points')
  AND NOT EXISTS (SELECT FROM retention_backup_inventory i JOIN copies c ON c.id=i.backup_id WHERE c.k='due'),
  'provider receipt survives inventory removal');
DELETE FROM retention_backup_inventory WHERE backup_id=(SELECT id FROM copies WHERE k='missing');
SELECT throws_ok($$SELECT expire_backup_metadata_v1((SELECT id FROM copies WHERE k='missing'),'2000-01-31Z','gone2','points2')$$,
  'XX001', NULL, 'missing inventory fails closed');
SELECT throws_ok($$SELECT register_backup_expiry_v1('test','object_copy','missing','2000-01-01Z','2000-01-31Z','missing')$$,
  '22023', NULL, 'a retry cannot repair missing inventory silently');

-- Use the transaction start as the single clock anchor for the active copy.
CREATE TEMP TABLE source AS SELECT register_backup_expiry_v1('test','database_snapshot','active',
  now() - interval '1 day',now() + interval '1 day','inventory',NULL,'100:110:105') AS id,
  '100:110:105'::pg_snapshot AS cutoff;
SELECT throws_ok($$SELECT start_retention_restore_v1(register_backup_expiry_v1('test','database_snapshot',
  'unknown',now(),now()+interval '1 day','inventory'),'isolated','offline')$$,
  '22023',NULL,'a timestamp without snapshot visibility cannot authorize replay');
SELECT throws_ok($$SELECT start_retention_restore_v1((SELECT id FROM source),'isolated','')$$,
  '23514', NULL, 'outbound isolation evidence is mandatory');
SELECT throws_ok($$SELECT start_retention_restore_v1((SELECT id FROM copies WHERE k='due'),'a','b')$$,
  '22023', NULL, 'a destroyed copy cannot authorize replay');
CREATE TEMP TABLE session_fixture AS SELECT start_retention_restore_v1(id,'isolated','offline') AS id, cutoff FROM source;
SELECT throws_ok($$SELECT retention_replay_manifest_v1((SELECT cutoff FROM source))$$,
  '22023', NULL, 'an empty ledger cannot give a false proof');

CREATE TABLE public.replay_fixture (
  id uuid, organization_id uuid, created_at timestamptz, PRIMARY KEY (id, organization_id, created_at)
) PARTITION BY RANGE(created_at);
CREATE TABLE public.replay_jan PARTITION OF public.replay_fixture FOR VALUES FROM ('2001-01-01Z') TO ('2001-02-01Z');
CREATE TABLE public.replay_feb PARTITION OF public.replay_fixture FOR VALUES FROM ('2001-02-01Z') TO ('2001-03-01Z');
INSERT INTO retention_policy_rules(rule_key,category,relation_name,timestamp_column,retention_days,enabled)
  VALUES ('replay_fixture','synthetic','public.replay_fixture','created_at',90,true);
CREATE TEMP TABLE sample AS SELECT gen_random_uuid() AS id, gen_random_uuid() AS org, gen_random_uuid() AS other;
INSERT INTO replay_fixture SELECT id,org,t FROM sample
  CROSS JOIN unnest(ARRAY['2001-01-01 00:00:00.000001Z'::timestamptz,'2001-01-31Z','2001-02-01Z']) t;
-- Transaction 105 started before capture and was still in progress. 106
-- was already visible and its key has since been reused. 110 started later.
SAVEPOINT overlap;
INSERT INTO retention_erasure_replay(root_relation_name,relation_name,record_id,organization_id,record_key,origin_xid,erased_at)
  SELECT 'public.replay_fixture','public.' || tableoid::regclass::text, id, organization_id, to_jsonb(t),
    CASE WHEN created_at < '2001-01-02Z' THEN '105' WHEN created_at < '2001-02-01Z' THEN '106' ELSE '110' END::xid8,
    CASE WHEN created_at < '2001-02-01Z' THEN now()-interval '2 days' ELSE now() END FROM replay_fixture t;
SELECT is((SELECT replay_erasure_after_restore_v1(id,retention_replay_manifest_v1(cutoff)) FROM session_fixture),
  (SELECT jsonb_build_object('restore_id',id,'events_seen',2,'rows_deleted',2,'status','verified') FROM session_fixture),
  'in-flight and later transactions both replay regardless of their event timestamps');
SELECT results_eq($$SELECT created_at FROM replay_fixture$$,$$VALUES ('2001-01-31Z'::timestamptz)$$,
  'a deletion visible at capture cannot authorize deletion of a reused key');
UPDATE retention_erasure_replay SET origin_xid=NULL WHERE origin_xid='105';
SELECT throws_ok($$SELECT retention_replay_manifest_v1(cutoff) FROM session_fixture$$,
  '22023',NULL,'unknown transaction provenance prevents proof');
ROLLBACK TO overlap;
CREATE TEMP TABLE original AS SELECT * FROM replay_jan WHERE created_at < '2001-01-02Z';
SET LOCAL timezone = 'Asia/Riyadh';
SELECT is(retention_delete_batch_v1('replay_fixture',10,'2001-04-15Z'),1,'only the first timestamp is eligible');
INSERT INTO replay_fixture TABLE original;
SELECT is(retention_delete_batch_v1('replay_fixture',10,'2001-04-15Z'),1,'same target erased twice');
INSERT INTO replay_fixture TABLE original;
INSERT INTO replay_fixture SELECT id,other,'2001-01-01 00:00:00.000001Z' FROM sample;
SET LOCAL timezone = 'America/New_York';
CREATE TEMP TABLE proof AS SELECT id, cutoff, retention_replay_manifest_v1(cutoff) AS digest FROM session_fixture;
SELECT throws_ok($$SELECT replay_erasure_after_restore_v1(id,NULL) FROM proof$$,
  'XX001', NULL, 'missing external manifest fails closed');
SELECT throws_ok($$SELECT replay_erasure_after_restore_v1(id,digest,1) FROM proof$$,
  '22023', NULL, 'over-limit replay never verifies a partial pass');
SELECT is((SELECT count(*) FROM retention_restore_replays),0::bigint,'no receipts for an incomplete batch');
INSERT INTO retention_legal_holds(relation_name, record_id, organization_id, reason, starts_at)
  SELECT 'public.replay_fixture',id,org,'root','2001-01-01Z' FROM sample;
UPDATE proof SET digest=retention_replay_manifest_v1(cutoff);
SAVEPOINT omit_hold;
DELETE FROM retention_legal_holds WHERE reason='root';
SELECT throws_ok($$SELECT replay_erasure_after_restore_v1(id,digest) FROM proof$$,
  'XX001','Erasure ledger or protections do not match external manifest','omitted current hold invalidates import');
ROLLBACK TO omit_hold;
SELECT throws_ok($$SELECT replay_erasure_after_restore_v1(id,digest) FROM proof$$,
  'XX001','Erasure replay incomplete','held target blocks verification');
UPDATE retention_legal_holds SET released_at=now() WHERE reason='root';
UPDATE retention_policy_rules SET enabled=false WHERE rule_key='replay_fixture';
UPDATE proof SET digest=retention_replay_manifest_v1(cutoff);
UPDATE retention_policy_rules SET enabled=true WHERE rule_key='replay_fixture';
SELECT throws_ok($$SELECT replay_erasure_after_restore_v1(id,digest) FROM proof$$,
  'XX001','Erasure ledger or protections do not match external manifest','stale enabled policy cannot authorize deletion');
SELECT is((SELECT count(*) FROM replay_fixture),4::bigint,'failed imports left every row intact');
UPDATE proof SET digest=retention_replay_manifest_v1(cutoff);
SELECT is((SELECT replay_erasure_after_restore_v1(id,digest,2) FROM proof),
  (SELECT jsonb_build_object('restore_id',id,'events_seen',2,'rows_deleted',1,'status','verified') FROM proof),
  'two distinct erasures of one UTC key delete exactly one physical row');
SELECT results_eq($$SELECT rows_deleted FROM retention_restore_replays ORDER BY 1$$,
  $$VALUES (0::bigint),(1::bigint)$$,'each event receives a distinct durable count');
SELECT results_eq($$SELECT organization_id,created_at FROM replay_fixture ORDER BY created_at$$,
  $$SELECT other,'2001-01-01 00:00:00.000001Z'::timestamptz FROM sample
    UNION ALL SELECT org,'2001-01-31Z' FROM sample UNION ALL SELECT org,'2001-02-01Z' FROM sample$$,
  'same UUID in another tenant, timestamp and physical leaf survives');
SELECT is((SELECT replay_erasure_after_restore_v1(id,digest)->>'rows_deleted' FROM proof),'1',
  'an unchanged pass does not inflate counts');
INSERT INTO replay_fixture TABLE original;
SELECT is((SELECT replay_erasure_after_restore_v1(id,digest)->>'rows_deleted' FROM proof),'2',
  'a late restore after receipt is rechecked and erased');
SELECT is((SELECT count(*) FROM replay_fixture f JOIN original o USING(id,organization_id,created_at)),0::bigint,
  'the previously receipted key is absent');
SET LOCAL timezone = 'UTC';
SELECT is(retention_delete_batch_v1('replay_fixture',10,'2001-06-01Z'),3,'later events span two leaves and two tenants');
INSERT INTO replay_fixture SELECT id,org,'2001-02-01Z' FROM sample;
SELECT throws_ok($$SELECT replay_erasure_after_restore_v1(id,digest) FROM proof$$,
  'XX001', NULL, 'a stale manifest cannot verify new erasures');
UPDATE proof SET digest=retention_replay_manifest_v1(cutoff);
SELECT is((SELECT replay_erasure_after_restore_v1(id,digest) FROM proof),
  (SELECT jsonb_build_object('restore_id',id,'events_seen',5,'rows_deleted',3,'status','verified') FROM proof),
  'later events extend the same session without losing earlier counts');

-- A dispute has no organization_id. The event must identify both roles
-- independently of the restored row, including after a prior receipt.
CREATE TEMP TABLE financial_contract AS SELECT
  to_regprocedure('public.retention_financial_candidates_v1(text,timestamptz,integer,integer)') IS NOT NULL AS installed;
SAVEPOINT dispute_test;
SELECT set_config('app.organization_onboarding_source','provision_demo_accounts_v1',true);
INSERT INTO public.organizations(id,name,slug)
  SELECT org,'Synthetic opener','opener-'||org FROM sample
  UNION ALL SELECT other,'Synthetic counterparty','party-'||other FROM sample
  UNION ALL SELECT id,'Synthetic third party','third-'||id FROM sample;
SELECT set_config('app.organization_onboarding_source','',true);
UPDATE retention_policy_rules SET enabled=true WHERE rule_key='marketplace_disputes';
CREATE TEMP TABLE graph AS SELECT *,gen_random_uuid() actor,gen_random_uuid() profile,gen_random_uuid() req,
  gen_random_uuid() offer,gen_random_uuid() award,gen_random_uuid() contract,gen_random_uuid() work FROM sample;
INSERT INTO users(id,organization_id,email,full_name,user_type,status,access_scope_type)
  SELECT actor,org,actor||'@example.test','Synthetic','ops_admin','active','tenant' FROM graph;
INSERT INTO marketplace_participant_profiles(id,organization_id,participant_type_key,display_name)
  SELECT profile,other,'freelancer_driver','Synthetic' FROM graph;
INSERT INTO marketplace_requests(id,requester_organization_id,request_kind_key,title,status,closed_at)
  SELECT req,org,'capacity_block','Synthetic','completed','1999-01-01Z' FROM graph;
INSERT INTO marketplace_offers(id,request_id,supplier_participant_profile_id,supplier_organization_id,pricing)
  SELECT offer,req,profile,other,'{"amount":1,"currency":"SAR"}' FROM graph;
INSERT INTO marketplace_awards(id,request_id,offer_id,requester_organization_id,supplier_organization_id,supplier_participant_profile_id)
  SELECT award,req,offer,org,other,profile FROM graph;
INSERT INTO marketplace_contracts(id,request_id,award_id,requester_organization_id,supplier_organization_id,
  supplier_participant_profile_id,status,completed_at)
  SELECT contract,req,award,org,other,profile,'completed','1999-01-01Z' FROM graph;
INSERT INTO marketplace_work_packages(id,contract_id,request_id,award_id,requester_organization_id,supplier_organization_id,
  supplier_participant_profile_id,status,completed_at)
  SELECT work,contract,req,award,org,other,profile,'completed','1999-01-01Z' FROM graph;
INSERT INTO marketplace_disputes(id,request_id,contract_id,work_package_id,opened_by_organization_id,
  counterparty_organization_id,status,title,resolved_by_user_id,resolved_at,created_at,updated_at)
  SELECT id,req,contract,work,org,other,'resolved','Synthetic',actor,'2000-01-01Z','1998-01-01Z','2000-01-01Z' FROM graph;
DO $$ BEGIN
  IF (SELECT installed FROM financial_contract) THEN
    UPDATE marketplace_disputes SET retention_closed_at=resolved_at WHERE id=(SELECT id FROM sample);
  END IF;
END $$;
SAVEPOINT incomplete_parties;
INSERT INTO retention_erasure_replay(root_relation_name,relation_name,record_id,record_key)
  SELECT 'public.marketplace_disputes','public.marketplace_disputes',id,jsonb_build_object('id',id) FROM sample;
SELECT throws_ok($$SELECT replay_erasure_after_restore_v1(id,retention_replay_manifest_v1(cutoff)) FROM proof$$,
  '22023','Invalid composite erasure key','ID-only dispute events cannot authorize deletion');
SELECT is((SELECT count(*) FROM marketplace_disputes JOIN sample USING(id)),1::bigint,'unscoped replay leaves the dispute intact');
ROLLBACK TO incomplete_parties;
INSERT INTO retention_erasure_replay(root_relation_name,relation_name,record_id,record_key)
  SELECT 'public.marketplace_disputes','public.marketplace_disputes',id,
    jsonb_build_object('id',id,'opened_by_organization_id',org,'counterparty_organization_id',other) FROM sample;
INSERT INTO retention_legal_holds(relation_name,record_id,organization_id,reason,starts_at)
  SELECT 'public.organizations',org,org,'party hold','2001-01-01Z' FROM sample;
SELECT throws_ok($$SELECT replay_erasure_after_restore_v1(id,retention_replay_manifest_v1(cutoff)) FROM proof$$,
  'XX001','Erasure replay incomplete','an opener hold blocks replay');
UPDATE retention_legal_holds SET record_id=other,organization_id=other FROM sample WHERE reason='party hold';
SELECT throws_ok($$SELECT replay_erasure_after_restore_v1(id,retention_replay_manifest_v1(cutoff)) FROM proof$$,
  'XX001','Erasure replay incomplete','a counterparty hold blocks replay');
UPDATE retention_legal_holds SET relation_name='public.marketplace_contracts',record_id=contract FROM graph WHERE reason='party hold';
SELECT throws_ok($$SELECT replay_erasure_after_restore_v1(id,retention_replay_manifest_v1(cutoff)) FROM proof$$,
  'XX001','Erasure replay incomplete','a related contract hold blocks replay');
UPDATE retention_legal_holds SET released_at=now() WHERE reason='party hold';
UPDATE proof SET digest=retention_replay_manifest_v1(cutoff);
SAVEPOINT invalid_roles;
UPDATE retention_erasure_replay e SET record_key=jsonb_build_object('id',s.id,
  'opened_by_organization_id',s.other,'counterparty_organization_id',s.org) FROM sample s
  WHERE e.root_relation_name='public.marketplace_disputes';
SELECT throws_ok($$SELECT replay_erasure_after_restore_v1(id,retention_replay_manifest_v1(cutoff)) FROM proof$$,
  'XX001','Erasure replay incomplete','the same two parties in reversed roles cannot authorize a cleared row');
ROLLBACK TO invalid_roles;
SAVEPOINT with_event;
SELECT marketplace_append_event_v1(org,'marketplace_dispute',id,'dispute.opened','{}') FROM sample;
SELECT throws_ok($$SELECT replay_erasure_after_restore_v1(id,digest) FROM proof$$,
  'XX001','Erasure replay incomplete','retained dispute evidence blocks replay even after release');
ROLLBACK TO with_event;
SELECT CASE WHEN installed THEN is((SELECT replay_erasure_after_restore_v1(id,digest)->>'rows_deleted' FROM proof),'4',
  'cleared dispute with matching roles is deleted after release')
  ELSE throws_ok($$SELECT replay_erasure_after_restore_v1(id,digest) FROM proof$$,
    'XX001','Erasure replay incomplete','missing dispute custody helper blocks even an otherwise eligible row') END
  FROM financial_contract;
SELECT is((SELECT count(*) FROM marketplace_disputes JOIN sample USING(id)),CASE WHEN installed THEN 0 ELSE 1 END::bigint,
  'deletion requires affirmative dispute clearance') FROM financial_contract;
INSERT INTO marketplace_disputes(id,opened_by_organization_id,counterparty_organization_id,title)
  SELECT id,other,org,'Reversed roles' FROM sample ON CONFLICT (id) DO UPDATE
  SET opened_by_organization_id=excluded.opened_by_organization_id,counterparty_organization_id=excluded.counterparty_organization_id;
SELECT throws_ok($$SELECT replay_erasure_after_restore_v1(id,digest) FROM proof$$,
  'XX001','Erasure replay incomplete','reversed roles cannot match an earlier receipt');
UPDATE marketplace_disputes d SET opened_by_organization_id=s.org,counterparty_organization_id=s.id
  FROM sample s WHERE d.id=s.id;
SELECT throws_ok($$SELECT replay_erasure_after_restore_v1(id,digest) FROM proof$$,
  'XX001','Erasure replay incomplete','same opener with a different counterparty cannot verify');
SELECT is((SELECT counterparty_organization_id FROM marketplace_disputes JOIN sample USING(id)),
  (SELECT id FROM sample),'an unrelated dispute with a reused ID survives');
ROLLBACK TO dispute_test;

-- The same reference guard applies on restore, including polymorphic ledger links.
SAVEPOINT finance_test;
CREATE TABLE public.finance_events_restore_test PARTITION OF public.finance_events_p0
  FOR VALUES FROM ('2001-01-01') TO ('2001-02-01');
SELECT set_config('app.organization_onboarding_source','provision_demo_accounts_v1',true);
INSERT INTO public.organizations(id, name, slug) SELECT org,'Synthetic','restore-'||org FROM sample;
SELECT set_config('app.organization_onboarding_source','',true);
UPDATE retention_policy_rules SET enabled = true WHERE rule_key = 'bank_accounts';
INSERT INTO public.bank_accounts(id,organization_id,key,currency,is_active,created_at,updated_at)
  SELECT id,org,'restore','sar',false,'2000-01-01Z','2000-02-01Z' FROM sample;
INSERT INTO retention_erasure_replay(root_relation_name,relation_name,record_id,organization_id,record_key)
  SELECT 'public.bank_accounts','public.bank_accounts',id,org,jsonb_build_object('id',id) FROM sample;
DO $$ BEGIN
  IF (SELECT installed FROM financial_contract) THEN
    INSERT INTO organization_lifecycle(organization_id,status,changed_at) SELECT org,'closed','2000-03-01Z' FROM sample
      ON CONFLICT (organization_id) DO UPDATE SET status=excluded.status,changed_at=excluded.changed_at;
    UPDATE bank_accounts SET retention_closed_at='2000-03-01Z' WHERE id=(SELECT id FROM sample);
  END IF;
END $$;
UPDATE proof SET digest=retention_replay_manifest_v1(cutoff);
SAVEPOINT alternate_key;
CREATE TABLE public.account_link(id uuid PRIMARY KEY,org uuid,key text,
  FOREIGN KEY (org,key) REFERENCES bank_accounts(organization_id,key) ON DELETE CASCADE);
INSERT INTO account_link SELECT other,org,'restore' FROM sample;
INSERT INTO retention_legal_holds(relation_name,record_id,organization_id,reason)
  SELECT 'public.account_link',other,org,'child hold' FROM sample;
SELECT throws_ok($$SELECT replay_erasure_after_restore_v1(id,retention_replay_manifest_v1(cutoff)) FROM proof$$,
  '55000','Unsupported alternate-key dependency','an alternate key cannot cascade through a held child');
SELECT is((SELECT count(*) FROM account_link),1::bigint,'alternate-key dependent remains');
ROLLBACK TO alternate_key;
SAVEPOINT referenced;
INSERT INTO public.finance_events(organization_id,event_type,direction,amount,currency,
  account_type,account_id,subject_type,subject_id,occurred_at)
  SELECT org,'bank_statement','in',1,'sar','bank_account',id,'bank_account',id,'2001-01-01Z' FROM sample;
SELECT throws_ok($$SELECT replay_erasure_after_restore_v1(id,retention_replay_manifest_v1(cutoff)) FROM proof$$,
  'XX001', NULL, 'a polymorphic finance reference still protects a restored bank account');
SELECT is((SELECT count(*) FROM public.bank_accounts b JOIN sample s USING (id)),1::bigint,'the referenced account remains');
ALTER TABLE finance_events_p0 DETACH PARTITION finance_events_restore_test;
ALTER TABLE finance_events_restore_test RENAME TO detached_reference;
ALTER TABLE detached_reference SET SCHEMA archive;
INSERT INTO archiving_history(table_name,partition_name,action,policy,partition_end,outcome,executed_at)
  VALUES ('finance_events','detached_reference','archive','archive','2001-02-01Z','success','2001-03-01Z');
DELETE FROM archiving_history WHERE partition_name='detached_reference';
SELECT throws_ok($$SELECT replay_erasure_after_restore_v1(id,digest) FROM proof$$,
  '55000','Unreconciled finance archive','trusted finance binding survives history loss and a nonstandard name');
SELECT is((SELECT count(*) FROM archive.detached_reference JOIN bank_accounts ON account_id=bank_accounts.id),
  1::bigint,'the detached reference and its account both survive');
DELETE FROM retention_archive_copies WHERE leaf_name='detached_reference';
SELECT throws_ok($$SELECT replay_erasure_after_restore_v1(id,digest) FROM proof$$,
  '55000','Unreconciled finance archive','an unregistered legacy ledger under a different name still blocks deletion');
ROLLBACK TO referenced;
SELECT CASE WHEN installed THEN is((SELECT replay_erasure_after_restore_v1(id,digest)->>'rows_deleted' FROM proof),'4',
  'cleared unreferenced account is eligible')
  ELSE throws_ok($$SELECT replay_erasure_after_restore_v1(id,digest) FROM proof$$,
    'XX001','Erasure replay incomplete','missing bank custody helper fails closed') END FROM financial_contract;
ROLLBACK TO finance_test;

INSERT INTO replay_fixture TABLE original;
CREATE TABLE public.replay_links (
  id uuid, organization_id uuid, created_at timestamptz,
  FOREIGN KEY (id,organization_id,created_at) REFERENCES public.replay_fixture ON DELETE CASCADE
);
INSERT INTO replay_links TABLE original;
SELECT throws_ok($$SELECT replay_erasure_after_restore_v1(id,digest) FROM proof$$,
  'XX001', NULL, 'a shared record cannot be erased through a cascading reference');
SELECT is((SELECT count(*) FROM replay_links),1::bigint,'dependent data is preserved');
DROP TABLE public.replay_links;
SAVEPOINT malformed_key;
INSERT INTO retention_erasure_replay(root_relation_name,relation_name,record_id,organization_id,record_key)
  SELECT 'public.replay_fixture','public.replay_jan',id,org,jsonb_build_object('id',id) FROM sample;
SELECT throws_ok($$SELECT replay_erasure_after_restore_v1(id,retention_replay_manifest_v1(cutoff)) FROM proof$$,
  '22023', NULL, 'partial composite key fails even with an updated manifest');
ROLLBACK TO malformed_key;
SAVEPOINT missing_leaf;
ALTER TABLE public.replay_fixture DETACH PARTITION public.replay_feb;
SELECT throws_ok($$SELECT replay_erasure_after_restore_v1(id,digest) FROM proof$$,
  '22023', NULL, 'detached leaf without provenance cannot be marked absent');
ROLLBACK TO missing_leaf;

ALTER TABLE public.replay_fixture DETACH PARTITION public.replay_jan;
ALTER TABLE public.replay_jan SET SCHEMA archive;
CREATE TEMP TABLE movement AS SELECT gen_random_uuid() AS id;
INSERT INTO public.archiving_history(id,table_name,partition_name,parent_name,action,policy,partition_end,outcome,executed_at)
  SELECT id,'replay_fixture','replay_jan','replay_fixture','archive','archive','2001-02-01Z','success','2001-03-01Z'
  FROM movement;
SELECT is((SELECT leaf_oid FROM retention_archive_copies WHERE history_id=(SELECT id FROM movement)),
  'archive.replay_jan'::regclass::oid,'a trusted archive move binds the physical table');
SELECT throws_ok($$SELECT expire_archive_partitions_v1(gen_random_uuid(),'replay_fixture')$$,
  '22023', NULL, 'unknown archive history is insufficient');
SELECT throws_ok($$SELECT expire_archive_partitions_v1(id,'replay_fixture') FROM movement$$,
  '22023', NULL, 'an enabled live policy alone cannot expire an archive');
UPDATE retention_policy_rules SET config='{"archive_approval":{"days":30,"column":"created_at","reference":"test"}}'
  WHERE rule_key='replay_fixture';
SELECT throws_ok($$SELECT expire_archive_partitions_v1(id,'replay_fixture') FROM movement$$,
  '22023', NULL, 'a stale approval cannot authorize a changed period');
UPDATE retention_policy_rules SET config=jsonb_set(config,'{archive_approval,days}','90') WHERE rule_key='replay_fixture';
-- Simulate restored policies that were never checked by the current trigger.
SAVEPOINT stale_audit_rule;
ALTER TABLE public.retention_policy_rules DISABLE TRIGGER retention_policy_rules_validate;
UPDATE public.retention_policy_rules SET relation_name='public.replay_fixture', enabled=true,
  config='{"archive_approval":{"days":90,"column":"created_at","reference":"test"}}'
  WHERE rule_key='audit_metadata';
ALTER TABLE public.retention_policy_rules ENABLE TRIGGER retention_policy_rules_validate;
SELECT throws_ok($$SELECT expire_archive_partitions_v1(id,'audit_metadata') FROM movement$$,
  '22023','Audit retention requires prefix-only purge','archive expiry rejects a repurposed audit rule');
SELECT throws_ok($$SELECT replay_erasure_after_restore_v1(id,retention_replay_manifest_v1(cutoff)) FROM proof$$,
  '22023','Audit retention requires prefix-only purge','a second enabled alias cannot bypass prefix-only audit purge');
ROLLBACK TO stale_audit_rule;
SAVEPOINT stale_audit_leaf;
INSERT INTO retention_erasure_replay(root_relation_name,relation_name,record_id,organization_id,record_key)
  SELECT 'public.replay_fixture','archive.audit_table_changes_p0_old',id,org,jsonb_build_object('id',id) FROM sample;
SELECT throws_ok($$SELECT replay_erasure_after_restore_v1(id,retention_replay_manifest_v1(cutoff)) FROM proof$$,
  '22023','Audit retention requires prefix-only purge','archive leaf names retain the public audit reservation');
ROLLBACK TO stale_audit_leaf;
INSERT INTO retention_legal_holds(relation_name,record_id,organization_id,reason,starts_at)
  SELECT 'public.replay_jan',id,org,'before move','2001-01-01Z' FROM sample;
SAVEPOINT mixed;
INSERT INTO retention_legal_holds(relation_name,record_id,organization_id,reason,starts_at)
  SELECT 'public.replay_fixture',gen_random_uuid(),other,'different record','2001-01-01Z' FROM sample;
INSERT INTO archive.replay_jan SELECT id,other,'2001-01-15Z' FROM sample;
SELECT is((SELECT expire_archive_partitions_v1(id,'replay_fixture',1) FROM movement),'pending',
  'a held tenant and an unrelated root hold do not starve an eligible tenant');
SELECT results_eq($$SELECT * FROM archive.replay_jan$$,$$TABLE original$$,'only the held copy survives');
ROLLBACK TO mixed;
SELECT is((SELECT expire_archive_partitions_v1(id,'replay_fixture') FROM movement),'blocked',
  'original public leaf hold survives the archive move');
SELECT throws_ok($$SELECT replay_erasure_after_restore_v1(id,retention_replay_manifest_v1(cutoff)) FROM proof$$,
  'XX001','Erasure replay incomplete','public leaf hold also blocks replay after archive move');
UPDATE retention_legal_holds SET relation_name='archive.replay_jan' WHERE reason='before move';
SELECT is((SELECT expire_archive_partitions_v1(id,'replay_fixture') FROM movement),'blocked',
  'current archive leaf hold protects the copy');
SELECT throws_ok($$SELECT replay_erasure_after_restore_v1(id,retention_replay_manifest_v1(cutoff)) FROM proof$$,
  'XX001','Erasure replay incomplete','archive leaf hold blocks replay');
UPDATE retention_legal_holds SET relation_name='public.replay_fixture' WHERE reason='before move';
SELECT is((SELECT expire_archive_partitions_v1(id,'replay_fixture') FROM movement),'blocked',
  'root hold protects a detached copy');
UPDATE retention_legal_holds SET released_at=now() WHERE reason='before move';
UPDATE proof SET digest=retention_replay_manifest_v1(cutoff);
SELECT is((SELECT replay_erasure_after_restore_v1(id,digest)->>'rows_deleted' FROM proof),'4',
  'after hold release replay finds the moved target');
SELECT is((SELECT count(*) FROM archive.replay_jan),0::bigint,'the restored target has been removed from archive');
SAVEPOINT rerouted;
CREATE TABLE public.replay_replacement PARTITION OF replay_fixture FOR VALUES FROM ('2001-01-01Z') TO ('2001-02-01Z');
INSERT INTO replay_fixture TABLE original;
SELECT throws_ok($$SELECT replay_erasure_after_restore_v1(id,digest) FROM proof$$,
  'XX001','Erasure replay incomplete','a late restore into a different live partition invalidates the receipt');
SAVEPOINT conflicting_origins;
INSERT INTO retention_erasure_replay(root_relation_name,relation_name,record_id,organization_id,record_key)
  SELECT 'public.replay_fixture','public.replay_replacement',id,organization_id,to_jsonb(t) FROM original t;
SELECT throws_ok($$SELECT replay_erasure_after_restore_v1(id,retention_replay_manifest_v1(cutoff)) FROM proof$$,
  '22023','Ambiguous erasure placement','two different placements for the same full key require investigation');
ROLLBACK TO conflicting_origins;
ALTER TABLE replay_fixture DETACH PARTITION replay_replacement;
ALTER TABLE replay_replacement SET SCHEMA archive;
INSERT INTO archiving_history(table_name,partition_name,action,policy,partition_end,outcome,executed_at)
  VALUES ('replay_fixture','replay_replacement','archive','archive','2001-02-01Z','success','2001-03-01Z');
SELECT throws_ok($$SELECT replay_erasure_after_restore_v1(id,digest) FROM proof$$,
  'XX001','Erasure replay incomplete','a second detached copy also invalidates the receipt');
SELECT results_eq($$TABLE archive.replay_replacement$$,$$TABLE original$$,'ambiguous placement is never silently erased');
DELETE FROM retention_archive_copies WHERE leaf_name='replay_replacement';
SELECT throws_ok($$SELECT replay_erasure_after_restore_v1(id,digest) FROM proof$$,
  '55000','Unbound archive history','an unverified move cannot establish absence');
ROLLBACK TO rerouted;
SAVEPOINT missing_archive;
DROP TABLE archive.replay_jan;
SELECT throws_ok($$SELECT expire_archive_partitions_v1(id,'replay_fixture') FROM movement$$,
  '42P01', NULL, 'missing archive without a receipt fails closed');
CREATE TABLE archive.replay_jan (LIKE public.replay_fixture INCLUDING ALL);
SELECT throws_ok($$SELECT expire_archive_partitions_v1(id,'replay_fixture') FROM movement$$,
  '55000', NULL, 'a table reusing a detached name cannot be dropped');
ROLLBACK TO missing_archive;
INSERT INTO archive.replay_jan SELECT id,org,t FROM sample
  CROSS JOIN unnest(ARRAY['2001-01-07Z'::timestamptz,'2001-01-15Z']) t;
SELECT is((SELECT expire_archive_partitions_v1(id,'replay_fixture',1) FROM movement),'pending',
  'one archive batch cannot prematurely report expiry');
SELECT is((SELECT count(*) FROM archive.replay_jan),1::bigint,'one physical row per batch');
SELECT is((SELECT expire_archive_partitions_v1(id,'replay_fixture',1) FROM movement),'expired',
  'the last batch expires an empty, detached partition');
SELECT is(to_regclass('archive.replay_jan'),NULL::regclass,'archive is actually gone');
SELECT is((SELECT count(*) FROM retention_erasure_replay WHERE relation_name='archive.replay_jan'),2::bigint,
  'both full archive keys have durable erasures');
SELECT is((SELECT expire_archive_partitions_v1(id,'replay_fixture',1) FROM movement),'already_expired',
  'durable receipt prevents repeated expiry');
SELECT is((SELECT count(*) FROM archiving_history WHERE partition_name='replay_jan' AND action='delete'
  AND outcome='success'),1::bigint,'a retry cannot duplicate archive history');
SELECT * FROM finish();
ROLLBACK;
