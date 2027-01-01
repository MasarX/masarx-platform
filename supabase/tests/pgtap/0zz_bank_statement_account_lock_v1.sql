BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(23);

CREATE FUNCTION pg_temp.check_statement_accounts()
RETURNS SETOF TEXT LANGUAGE plpgsql AS $test$
DECLARE
  tenant UUID := gen_random_uuid();
  neighbor UUID := gen_random_uuid();
  first_id UUID := gen_random_uuid();
  second_id UUID := gen_random_uuid();
  inactive_id UUID := gen_random_uuid();
  foreign_id UUID := gen_random_uuid();
  missing_id UUID := gen_random_uuid();
  request JSONB := jsonb_build_object(
    'organization_id', tenant, 'direction', 'in', 'amount', 17, 'currency', 'SAR',
    'idempotency_key', 'first-line', 'bank_account_id', first_id
  );
  fresh JSONB := request || '{"idempotency_key":"new-line"}'::jsonb;
  original RECORD;
  replay RECORD;
  other RECORD;
  failure RECORD;
BEGIN
  INSERT INTO public.organizations (id, name, slug)
  VALUES (tenant, 'Statement tenant', 'statement-' || tenant),
         (neighbor, 'Statement neighbor', 'statement-' || neighbor);
  INSERT INTO public.bank_accounts (id, organization_id, key, currency, is_active)
  VALUES (first_id, tenant, 'first', 'SAR', TRUE),
         (second_id, tenant, 'second', 'SAR', TRUE),
         (inactive_id, tenant, 'historical', 'SAR', FALSE),
         (foreign_id, neighbor, 'first', 'SAR', TRUE);

  RETURN NEXT ok(NOT has_function_privilege('anon', 'public.record_bank_statement_event_v1(jsonb)', 'EXECUTE'),
    'anonymous callers cannot invoke the service');
  RETURN NEXT ok(NOT has_function_privilege('authenticated', 'public.record_bank_statement_event_v1(jsonb)', 'EXECUTE'),
    'authenticated callers must use the scoped wrapper');

  PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', TRUE);
  SET LOCAL ROLE service_role;
  SELECT * INTO STRICT original FROM public.record_bank_statement_event_v1(request);
  RETURN NEXT ok(original.created AND original.finance_event_id IS NOT NULL AND original.decision_log_id IS NOT NULL,
    'existing tenant UUID creates a statement and decision');
  RETURN NEXT ok(EXISTS (
    SELECT FROM public.finance_events e JOIN public.finance_event_dedupe d
      ON d.organization_id = e.organization_id AND d.finance_event_id = e.id
     WHERE e.organization_id = tenant AND e.id = original.finance_event_id
       AND d.idempotency_key = 'first-line' AND e.decision_log_id = original.decision_log_id
       AND e.account_id = first_id AND e.subject_id = first_id
       AND e.metadata->>'bank_account_id' = first_id::text AND e.metadata->>'bank_account_key' = 'first'
  ), 'ledger, receipt and metadata agree on the original account');

  SELECT * INTO STRICT replay FROM public.record_bank_statement_event_v1(
    (request - 'bank_account_id') || '{"bank_account_key":" FIRST "}'::jsonb
  );
  RETURN NEXT ok(NOT replay.created AND replay.finance_event_id = original.finance_event_id
    AND replay.decision_log_id = original.decision_log_id, 'active key replay returns both original IDs');
  SELECT * INTO STRICT replay FROM public.record_bank_statement_event_v1(request || '{"bank_account_key":"first"}'::jsonb);
  RETURN NEXT ok(NOT replay.created AND replay.finance_event_id = original.finance_event_id
    AND replay.decision_log_id = original.decision_log_id, 'matching UUID and key replay the same receipt');

  FOR failure IN SELECT * FROM (VALUES
    (fresh || jsonb_build_object('bank_account_id', missing_id), '23503', 'missing UUID'),
    (fresh || jsonb_build_object('bank_account_id', foreign_id), '23503', 'foreign UUID'),
    (request || jsonb_build_object('bank_account_id', missing_id), '23503', 'missing UUID on replay'),
    (request || jsonb_build_object('bank_account_id', foreign_id), '23503', 'foreign UUID on replay'),
    (request || jsonb_build_object('bank_account_id', second_id), '23505', 'another local account reusing the key'),
    ((request - 'bank_account_id') || '{"bank_account_key":"second"}'::jsonb, '23505', 'another active key reusing the receipt'),
    (fresh || '{"bank_account_key":"second"}'::jsonb, '23503', 'conflicting UUID and key'),
    (fresh || '{"bank_account_id":"invalid","bank_account_key":"first"}'::jsonb, '23514', 'malformed UUID with valid key'),
    ((fresh - 'bank_account_id') || '{"bank_account_key":"historical"}'::jsonb, '23514', 'inactive key'),
    (fresh || jsonb_build_object('metadata', jsonb_build_object('bank_account_id', foreign_id)), '23514', 'foreign metadata ID'),
    (fresh || '{"metadata":{"bank_account_key":"second"}}'::jsonb, '23514', 'conflicting metadata key')
  ) AS cases(payload, expected, label) LOOP
    RETURN NEXT throws_ok(format('SELECT * FROM public.record_bank_statement_event_v1(%L::jsonb)', failure.payload),
      failure.expected, NULL, failure.label);
  END LOOP;

  DELETE FROM public.bank_accounts WHERE organization_id = tenant AND id = first_id;
  RETURN NEXT throws_ok(format('SELECT * FROM public.record_bank_statement_event_v1(%L::jsonb)', request),
    '23503', NULL, 'deleted UUID cannot replay its own receipt');

  RESET ROLE;
  RETURN NEXT is((SELECT count(*) FROM public.decision_log WHERE organization_id = tenant
    AND decision_point = 'bank_statement_ingest'), 1::bigint, 'no extra audit for replays or rejected writes');
  RETURN NEXT is((SELECT count(*) FROM public.finance_events WHERE organization_id = tenant
    AND idempotency_key IN ('first-line','new-line')), 1::bigint, 'no extra ledger row');
  RETURN NEXT is((SELECT count(*) FROM public.finance_event_dedupe WHERE organization_id = tenant
    AND idempotency_key IN ('first-line','new-line')), 1::bigint, 'no extra dedupe row');

  SET LOCAL ROLE service_role;
  SELECT * INTO STRICT other FROM public.record_bank_statement_event_v1(
    fresh || jsonb_build_object('bank_account_id', inactive_id)
  );
  RETURN NEXT ok(other.created AND other.finance_event_id <> original.finance_event_id,
    'an explicit historical UUID still works and the rejected key remains free');
  SELECT * INTO STRICT other FROM public.record_bank_statement_event_v1(
    (request - 'bank_account_id') || jsonb_build_object('organization_id', neighbor, 'bank_account_key', 'first')
  );
  RETURN NEXT ok(other.created AND other.finance_event_id <> original.finance_event_id AND EXISTS (
    SELECT FROM public.finance_events WHERE organization_id = neighbor AND id = other.finance_event_id
      AND account_id = foreign_id
  ), 'another tenant can independently use the same key and receipt name');
  RESET ROLE;
END;
$test$;

SELECT * FROM pg_temp.check_statement_accounts();
SELECT * FROM finish();
ROLLBACK;
