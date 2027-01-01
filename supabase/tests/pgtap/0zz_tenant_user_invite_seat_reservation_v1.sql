-- BILL-02: exercise the real service RPCs and read private state only as the fixture owner.
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT no_plan();

CREATE FUNCTION pg_temp.uid(n integer) RETURNS uuid LANGUAGE sql IMMUTABLE AS $$
  SELECT ('00000000-0000-4000-8000-5bb500000' || lpad(n::text, 3, '0'))::uuid
$$;
INSERT INTO public.organizations(id, name, slug) VALUES (pg_temp.uid(1),'Invite Seat Org','invite-seat-org');
INSERT INTO public.users(id, organization_id, email, full_name, user_type, status, access_scope_type)
VALUES (pg_temp.uid(2),pg_temp.uid(1),'invite-seat-actor@example.test','Invite Seat Actor','ops_admin','active','tenant');
INSERT INTO auth.users(id,email) VALUES (pg_temp.uid(5),'first@example.test'),
  (pg_temp.uid(7),'rollback@example.test'),(pg_temp.uid(8),'after-rollback@example.test');
INSERT INTO public.rbac_roles(organization_id,key,name) VALUES (pg_temp.uid(1),'seat-reader','Seat reader');
SELECT public.upsert_settings_value_v1('access_control_policy','tenant',pg_temp.uid(1),
  jsonb_set(jsonb_set(policy,'{denies}','[]'),'{roles}',(SELECT jsonb_agg(CASE
    WHEN r->>'key' = 'ops_admin' THEN jsonb_set(r,'{capability_keys}','["users.manage","shipments.read"]')
    WHEN r->>'key' = 'account_manager' THEN jsonb_set(r,'{capability_keys}','["shipments.read"]')
    ELSE r END) FROM jsonb_array_elements(policy->'roles') r)),
  'pgtap:invite-seats',1,'Invite a limited tenant role')
FROM public.resolve_access_control_policy_v1('global',NULL,false);
INSERT INTO public.saas_subscriptions(organization_id,plan_version_id,status,billing_interval,
  period_anchor,current_period_start,current_period_end)
SELECT pg_temp.uid(1),id,'active','month',now(),now(),now()+interval '1 month'
FROM public.saas_plan_versions ORDER BY id LIMIT 1;

CREATE FUNCTION pg_temp.cap(n integer) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM public.upsert_settings_value_v1('saas_entitlements_policy','tenant',pg_temp.uid(1),
    jsonb_build_object('version',1,'enabled',true,'enforcement_mode','hard_fail','limits',
      jsonb_build_array(jsonb_build_object('metric_key','users.active','period','month','max',n))),
    'pgtap:invite-seats',1,'One more seat');
END $$;
SELECT pg_temp.cap(2); -- The inviter counts too.
SELECT set_config('request.jwt.claim.role','service_role',true);
SELECT set_config('request.jwt.claims','{"role":"service_role"}',true);
CREATE FUNCTION pg_temp.args(k text) RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_object('organization_id',pg_temp.uid(1),'actor_user_id',pg_temp.uid(2),
    'email',k || '@example.test','idempotency_key',k,'send_invite_email',true,
    'role_key','seat-reader','user_type','account_manager','access_scope_type','tenant')
$$;
CREATE FUNCTION pg_temp.reserve(k text) RETURNS jsonb LANGUAGE sql AS $$
  SELECT api.tenant_user_invite_reserve_v1(pg_temp.args(k))
$$;
CREATE FUNCTION pg_temp.seat(k text) RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_object('reservation_id',id) FROM public.tenant_user_invite_seat_reservations
  WHERE organization_id = pg_temp.uid(1) AND idempotency_key = k
$$;
CREATE FUNCTION pg_temp.apply_member(k text,n integer) RETURNS jsonb LANGUAGE sql AS $$
  SELECT api.tenant_user_invite_apply_v1(pg_temp.args(k) || pg_temp.seat(k)
    || jsonb_build_object('auth_user_id',pg_temp.uid(n),'invite_email_sent',true,'send_invite_email_requested',true))
$$;

INSERT INTO public.saas_usage_counters(organization_id,metric_key,period,period_start,quantity)
SELECT pg_temp.uid(1),'shipments.created',p,'2026-01-01',n FROM (VALUES ('day',2),('month',5),('year',9)) t(p,n);
SELECT is(public.saas_entitlement_usage_v1(pg_temp.uid(1),'shipments.created',p,'2026-01-01 12:00+00'),
  n::numeric,p || ' ignores the other two counters with the same start')
FROM (VALUES ('day',2),('month',5),('year',9)) t(p,n);

SELECT is(public.saas_entitlement_usage_v1(pg_temp.uid(1),'users.active'),1::numeric,'actor consumes one seat');
SELECT is(pg_temp.reserve('first')->>'idempotent','false','first invite reserves the last available seat');
SELECT is(pg_temp.reserve('first')->>'idempotent','true','same request replays the active hold');
SELECT is((SELECT count(*) FROM public.tenant_user_invite_seat_reservations WHERE organization_id = pg_temp.uid(1)),
  1::bigint,'only one hold exists');
SELECT is(public.saas_entitlement_usage_v1(pg_temp.uid(1),'users.active'),2::numeric,'wrapper includes the pending seat');
SELECT is(public.saas_entitlement_usage_v1(organization_id,entitlement_key,'month',expires_at),1::numeric,
  'the hold expires at the supplied instant') FROM public.tenant_user_invite_seat_reservations WHERE organization_id = pg_temp.uid(1);
SELECT is(public.saas_entitlement_usage_v1(organization_id,entitlement_key,'month',expires_at - interval '1 microsecond'),
  2::numeric,'just before expiry the hold counts') FROM public.tenant_user_invite_seat_reservations WHERE organization_id = pg_temp.uid(1);
SELECT is(pg_temp.reserve('second')->>'code','seat_limit_reached','another invite cannot overbook the held seat');
SELECT throws_ok($$ SELECT api.tenant_user_invite_reserve_v1(pg_temp.args('first') || '{"email":"other@example.test"}') $$,
  '42501',NULL,'same key cannot replay another email');
SELECT throws_ok($$ SELECT api.tenant_user_invite_reserve_v1(pg_temp.args('first') || jsonb_build_object('actor_user_id',pg_temp.uid(5))) $$,
  '42501',NULL,'same key cannot replay another actor');
SELECT throws_like($$ INSERT INTO public.users(id,organization_id,email,full_name,user_type,status,access_scope_type)
  VALUES (pg_temp.uid(6),pg_temp.uid(1),'other@example.test','Other','account_manager','active','tenant') $$,
  'plan_limit:%','the regular insert trigger also respects the hold');
UPDATE public.saas_subscriptions SET status = 'past_due' WHERE organization_id = pg_temp.uid(1);
SELECT is(pg_temp.reserve('blocked')->>'ok','false','standing denies a new reservation');
SELECT throws_ok($$ SELECT pg_temp.apply_member('first',5) $$,'P0001','billing_entitlement_denied',
  'a hold cannot bypass a standing change during Auth');
UPDATE public.saas_subscriptions SET status = 'active' WHERE organization_id = pg_temp.uid(1);
CREATE TEMP TABLE first_apply AS SELECT pg_temp.apply_member('first',5) AS answer;
SELECT is(answer->>'user_id',pg_temp.uid(5)::text,'matching insert can consume its own hold') FROM first_apply;
SELECT is(public.saas_entitlement_usage_v1(pg_temp.uid(1),'users.active'),2::numeric,'apply counts the seat exactly once');
SELECT is(pg_temp.reserve('second')->>'code','seat_limit_reached','no extra credit after apply');
SELECT is(api.tenant_user_invite_seat_release_v1(pg_temp.seat('first'))->>'code','rollback_required','release cannot orphan apply');
CREATE TEMP TABLE final_args AS SELECT pg_temp.seat('first') || jsonb_build_object('auth_user_id',pg_temp.uid(5),
  'result',jsonb_build_object('ok',true,'invite_email_sent',true,'result',answer)) AS args FROM first_apply;
SELECT is(api.tenant_user_invite_seat_finalize_v1(jsonb_set(args,'{result,result,user_id}',to_jsonb(pg_temp.uid(6))))->>'ok',
  'false','a mismatched response cannot poison replay') FROM final_args;
CREATE TEMP TABLE finalized AS SELECT api.tenant_user_invite_seat_finalize_v1(args) AS answer FROM final_args;
SELECT is(answer->>'status','finalized','first finalization succeeds') FROM finalized;
SELECT is(answer->>'idempotent','false','first finalization is new') FROM finalized;
SELECT is(api.tenant_user_invite_seat_finalize_v1(args)->>'idempotent','true','finalize retry is idempotent') FROM final_args;
SELECT is(pg_temp.reserve('first')->'result',args->'result','finalized replay returns the original result') FROM final_args;
SELECT is(pg_temp.reserve('second')->>'ok','false','committed seat still consumes capacity');
SELECT is(pg_temp.reserve('third')->>'code','seat_limit_reached','a different invite cannot overbook');
SELECT is(api.tenant_user_invite_seat_release_v1(pg_temp.seat('first'))->>'status','finalized','terminal status is preserved');
SELECT is(api.tenant_user_invite_seat_release_v1(pg_temp.seat('first'))->>'ok','false','finalized seats cannot be released');
SELECT is(api.tenant_user_invite_rollback_v1(pg_temp.args('first') || args)->>'ok','false','lost finalize reply cannot undo success')
  FROM final_args;
SELECT is(public.saas_entitlement_usage_v1(pg_temp.uid(1),'users.active'),2::numeric,'failed release preserves usage');

SELECT pg_temp.cap(3);
SELECT is(pg_temp.reserve('third')->>'ok','true','capacity increase permits a hold');
CREATE TEMP TABLE released AS SELECT pg_temp.seat('third') AS old_id,
  api.tenant_user_invite_seat_release_v1(pg_temp.seat('third') || '{"release_code":"auth_failure"}') AS answer;
SELECT is(answer->>'status','released','release succeeds') FROM released;
SELECT is(answer->>'idempotent','false','first release is new') FROM released;
SELECT is(api.tenant_user_invite_seat_release_v1(old_id)->>'idempotent','true','release retry is idempotent') FROM released;
SELECT is(api.tenant_user_invite_seat_release_v1(old_id)->>'release_code','auth_failure','release preserves reason') FROM released;
SELECT is(pg_temp.reserve('third')->>'idempotent','false','released capacity can be reserved again');
SELECT is(pg_temp.reserve('third')->>'idempotent','true','the new attempt is replayable');
SELECT is(api.tenant_user_invite_seat_release_v1(old_id)->>'ok','false','stale release cannot cancel the retry') FROM released;

SELECT pg_temp.cap(4);
SELECT is(pg_temp.reserve('rollback')->>'ok','true','rollback fixture gets a seat');
CREATE TEMP TABLE applied AS SELECT pg_temp.apply_member('rollback',7) AS answer;
CREATE TEMP TABLE rollback_args AS SELECT pg_temp.args('rollback') || pg_temp.seat('rollback')
  || jsonb_build_object('auth_user_id',pg_temp.uid(7),'release_code','finalize_failure') AS args;
SELECT is(api.tenant_user_invite_rollback_v1(args || jsonb_build_object('auth_user_id',pg_temp.uid(5)))->>'ok',
  'false','rollback rejects a different user') FROM rollback_args;
SELECT is(api.tenant_user_invite_rollback_v1(args)->>'status','released','rollback compensates the owned apply') FROM rollback_args;
SELECT is((SELECT count(*) FROM public.users WHERE id = pg_temp.uid(7)),0::bigint,'owned user removed');
SELECT is((SELECT count(*) FROM public.rbac_user_role_assignments WHERE id = (answer->>'rbac_user_role_assignment_id')::uuid),
  0::bigint,'owned assignment removed') FROM applied;
SELECT is(api.tenant_user_invite_rollback_v1(args)->>'idempotent','true','rollback retry is safe') FROM rollback_args;
SELECT ok(EXISTS (SELECT FROM auth.users WHERE id = pg_temp.uid(7)),'emailed Auth survives compensation');
SELECT is(pg_temp.reserve('after-rollback')->>'ok','true','released seat is available again');
SELECT is(pg_temp.reserve('first')->>'status','finalized','another membership survives compensation');
SELECT is(api.tenant_user_invite_reserve_v1(pg_temp.args('driver') || '{"user_type":"driver","entitlement_key":"users.active"}')->>'ok',
  'true','a driver uses a separate server-selected gauge');
SELECT is(public.saas_entitlement_usage_v1(pg_temp.uid(1),'drivers.active'),1::numeric,'driver hold counts as one driver');
SELECT is(public.saas_entitlement_usage_v1(pg_temp.uid(1),'users.active'),4::numeric,'driver does not consume a user seat');

SELECT is(pg_temp.apply_member('after-rollback',8)->>'ok','true','a second membership applies successfully');
UPDATE public.tenant_user_invite_seat_reservations SET expires_at = now() - interval '1 second'
  WHERE organization_id = pg_temp.uid(1) AND idempotency_key = 'after-rollback';
SELECT is(pg_temp.reserve('after-rollback')#>>'{result,result,user_id}',pg_temp.uid(8)::text,
  'a lost worker after apply recovers the committed response without a new hold');

-- Expired owner loses deletion rights even when another key reuses the same Auth identity.
SELECT pg_temp.cap(5);
INSERT INTO public.users(id,organization_id,email,full_name,user_type,status,access_scope_type)
VALUES (pg_temp.uid(9),pg_temp.uid(1),'seat-platform@example.test','Platform','super_admin','active','platform');
CREATE TEMP TABLE owner_args AS SELECT pg_temp.args('reuse') || jsonb_build_object('idempotency_key','old',
  'actor_user_id',pg_temp.uid(9),'send_invite_email',false) AS args;
SELECT is(api.tenant_user_invite_reserve_v1(args)->>'status','reserved','platform holds a no-email seat') FROM owner_args;
UPDATE owner_args SET args = args || pg_temp.seat('old') || jsonb_build_object(
  'auth_user_id',pg_temp.uid(10),'created_auth_version',now(),'release_code','apply_failure');
INSERT INTO auth.users(id,email,updated_at,raw_app_meta_data)
VALUES (pg_temp.uid(10),'reuse@example.test',now(),'{}');
SELECT is(api.tenant_user_invite_rollback_v1(args)->>'code','rollback_ownership_conflict',
  'matching email and ID do not confer ownership of an existing login') FROM owner_args;
UPDATE auth.users SET raw_app_meta_data = jsonb_build_object('invite_reservation_id',pg_temp.seat('old')->>'reservation_id'),
  updated_at = now() + interval '1 second' WHERE id = pg_temp.uid(10);
SELECT is(api.tenant_user_invite_rollback_v1(args)->>'code','rollback_ownership_conflict',
  'a changed login is preserved') FROM owner_args;
UPDATE auth.users SET updated_at = now() WHERE id = pg_temp.uid(10);
SELECT is(pg_temp.reserve('reuse')->>'ok','false','a different key cannot take over a live hold');
UPDATE public.tenant_user_invite_seat_reservations SET expires_at = now() - interval '1 second'
  WHERE id = (pg_temp.seat('old')->>'reservation_id')::uuid;
SELECT is(pg_temp.reserve('reuse')->>'idempotent','false','another key can take the expired seat');
SELECT is(api.tenant_user_invite_rollback_v1(args)->>'code','rollback_ownership_conflict',
  'late cleanup cannot delete the login during reuse') FROM owner_args;
CREATE TEMP TABLE reused AS SELECT pg_temp.apply_member('reuse',10) AS answer;
SELECT is(api.tenant_user_invite_seat_finalize_v1(pg_temp.seat('reuse') || jsonb_build_object('auth_user_id',pg_temp.uid(10),
  'result',jsonb_build_object('ok',true,'invite_email_sent',true,'result',answer)))->>'status','finalized',
  'the competing request finalizes') FROM reused;
SELECT is(api.tenant_user_invite_rollback_v1(args)->>'ok','false','late rollback replay remains denied') FROM owner_args;
SELECT ok(EXISTS (SELECT FROM auth.users a JOIN public.users u USING(id) WHERE a.id = pg_temp.uid(10)),
  'finalized membership still has its login');

SELECT ok(NOT has_table_privilege(role_name,'public.tenant_user_invite_seat_reservations','SELECT,INSERT,UPDATE,DELETE'),
  role_name || ' cannot touch private seats') FROM unnest(ARRAY['anon','authenticated','service_role']) role_name;
SELECT ok(to_regclass('api.tenant_user_invite_seat_reservations') IS NULL,'no API relation exposes reservations');
SELECT ok(has_function_privilege('service_role',sig,'EXECUTE') AND NOT has_function_privilege('anon',sig,'EXECUTE')
  AND NOT has_function_privilege('authenticated',sig,'EXECUTE'),sig || ' is service only')
FROM (SELECT s || '.tenant_user_invite_' || f || '_v1(jsonb)' AS sig
  FROM unnest(ARRAY['api','public']) s CROSS JOIN unnest(ARRAY['reserve','apply','seat_finalize','seat_release','rollback']) f) t;
SELECT ok(NOT has_function_privilege(role_name,sig,'EXECUTE'),role_name || ' cannot call ' || sig)
FROM unnest(ARRAY['anon','authenticated','service_role']) role_name CROSS JOIN unnest(ARRAY[
  'public.saas_entitlement_usage_v1(uuid,text,text,timestamptz)','public.saas_entitlement_usage_v1(uuid,text)',
  'public.saas_committed_usage_v1(uuid,text,text,timestamptz)','public.tenant_user_invite_send_guard_v1(jsonb)',
  'public.tenant_user_invite_apply_base_v1(jsonb)']) sig;
SELECT * FROM finish();
ROLLBACK;
