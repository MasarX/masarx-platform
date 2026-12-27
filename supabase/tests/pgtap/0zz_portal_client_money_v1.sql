-- pgTAP: cash, payout statements and invoices reach only the client or sender they belong to.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SELECT no_plan();

CREATE FUNCTION pg_temp.act(p_user uuid) RETURNS void LANGUAGE plpgsql AS $act$
BEGIN
  PERFORM set_config('request.jwt.claim.sub', p_user::text, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', p_user, 'role', 'authenticated')::text, true);
END;
$act$;

-- One tenant with two clients (the first with two senders), and a second tenant.
CREATE TEMP TABLE ids (name text PRIMARY KEY, id uuid NOT NULL DEFAULT gen_random_uuid());
INSERT INTO ids (name) SELECT unnest(ARRAY[
  'org', 'org2', 'client', 'client2', 'client3', 'sender', 'sibling', 'sender2', 'sender3',
  'u_client', 'u_sender', 'u_sibling', 'u_client2', 'u_client3', 'u_ops', 'u_driver']);
CREATE FUNCTION pg_temp.id(p_name text) RETURNS uuid LANGUAGE sql STABLE AS $id$ SELECT id FROM pg_temp.ids WHERE name = p_name $id$;
GRANT SELECT ON ids TO PUBLIC;

INSERT INTO public.organizations (id, name, slug) VALUES
  (pg_temp.id('org'), 'Portal tenant', 'pct-' || pg_temp.id('org')), (pg_temp.id('org2'), 'Other tenant', 'pct-' || pg_temp.id('org2'));
INSERT INTO public.clients (id, organization_id, name, slug, status) VALUES
  (pg_temp.id('client'), pg_temp.id('org'), 'Own client', 'pct-' || pg_temp.id('client'), 'active'),
  (pg_temp.id('client2'), pg_temp.id('org'), 'Other client', 'pct-' || pg_temp.id('client2'), 'active'),
  (pg_temp.id('client3'), pg_temp.id('org2'), 'Other tenant client', 'pct-' || pg_temp.id('client3'), 'active');
INSERT INTO public.senders (id, client_id, name, status) VALUES
  (pg_temp.id('sender'), pg_temp.id('client'), 'Own sender', 'active'), (pg_temp.id('sibling'), pg_temp.id('client'), 'Sibling sender', 'active'),
  (pg_temp.id('sender2'), pg_temp.id('client2'), 'Other client sender', 'active'), (pg_temp.id('sender3'), pg_temp.id('client3'), 'Other tenant sender', 'active');
INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type, access_scope_id)
SELECT pg_temp.id(u.name), pg_temp.id(u.org), pg_temp.id(u.name) || '@example.test', u.name, u.user_type, 'active', u.scope, pg_temp.id(u.scope_name)
  FROM (VALUES
    ('u_client', 'org', 'client_admin', 'client', 'client'), ('u_sender', 'org', 'sender_user', 'sender', 'sender'),
    ('u_sibling', 'org', 'sender_user', 'sender', 'sibling'), ('u_client2', 'org', 'client_admin', 'client', 'client2'),
    ('u_client3', 'org2', 'client_admin', 'client', 'client3'), ('u_ops', 'org', 'ops_admin', 'tenant', NULL),
    ('u_driver', 'org', 'driver', 'tenant', NULL)
  ) AS u(name, org, user_type, scope, scope_name);
-- Shipments: one collected short and then corrected, one collected in full, one still to deliver, one cancelled.
INSERT INTO ids (name) SELECT unnest(ARRAY['s_own', 's_full', 's_wait', 's_cancel', 's_sibling', 's_other', 's_tenant',
  'st_posted', 'st_approved', 'st_open', 'st_sender', 'st_other', 'st_branch', 'st_tenant', 'inv', 'inv_draft', 'inv_sender', 'inv_other', 'inv_tenant', 'inv_void']);
INSERT INTO public.shipments (id, organization_id, client_id, sender_id, service_type, tracking_number, status, cod_amount, cod_currency)
SELECT pg_temp.id(v.name), pg_temp.id(v.org), pg_temp.id(v.client), pg_temp.id(v.sender), 'delivery', v.tracking, v.status, v.cod, 'SAR'
  FROM (VALUES
    ('s_own', 'org', 'client', 'sender', 'PCMOWN', 'delivered', 100), ('s_full', 'org', 'client', 'sender', 'PCMFULL', 'delivered', 50),
    ('s_wait', 'org', 'client', 'sender', 'PCMWAIT', 'pending', 30), ('s_cancel', 'org', 'client', 'sender', 'PCMCANCEL', 'cancelled', 70),
    ('s_sibling', 'org', 'client', 'sibling', 'PCMSIB', 'delivered', 20), ('s_other', 'org', 'client2', 'sender2', 'PCMOTHER', 'delivered', 900),
    ('s_tenant', 'org2', 'client3', 'sender3', 'PCMTENANT', 'delivered', 800)
  ) v(name, org, client, sender, tracking, status, cod);
INSERT INTO public.shipment_actions (organization_id, client_id, shipment_id, action_type, action_category, action_data, "timestamp")
SELECT s.organization_id, s.client_id, s.id, 'delivery_complete', 'operational', jsonb_build_object('delivery_completion', jsonb_build_object('payment_collection',
         jsonb_build_object('expected_amount', s.cod_amount, 'collected_amount', v.collected, 'currency', 'SAR', 'outcome', 'collected'))), now()
  FROM (VALUES ('s_own', 90), ('s_full', 50), ('s_sibling', 20), ('s_other', 900), ('s_tenant', 800)) v(name, collected)
  JOIN public.shipments s ON s.id = pg_temp.id(v.name);

CREATE TEMP TABLE events (name text, id uuid DEFAULT gen_random_uuid(), org text, event_type text, amount numeric, subject_type text, subject text, metadata jsonb DEFAULT '{}', statement text);
INSERT INTO events (name, org, event_type, amount, subject_type, subject, metadata, statement) VALUES
  ('fix', 'org', 'adjustment', 5, 'shipment', 's_own', '{"adjustment_type":"cod_collected_amount","adjustment_amount":"5"}', 'st_posted'),
  ('own', 'org', 'cod_collected', 90, 'shipment', 's_own', '{}', 'st_posted'),
  ('stray', 'org', 'cod_collected', 900, 'shipment', 's_other', '{}', 'st_posted'),
  ('fee', 'org', 'fee', 10, 'settlement_batch', 'st_posted', '{}', 'st_posted'),
  ('paid', 'org', 'payout', 85, 'settlement_batch', 'st_posted', '{}', 'st_posted'),
  ('handover', 'org', 'cod_handover', 95, 'settlement_batch', 'st_posted', '{}', 'st_posted'),
  ('sender', 'org', 'cod_collected', 50, 'shipment', 's_full', '{}', 'st_sender'),
  ('other', 'org', 'cod_collected', 900, 'shipment', 's_other', '{}', 'st_other');
INSERT INTO public.settlement_batches (id, organization_id, kind, scope_type, client_id, sender_id, status, window_start_at, window_end_at)
SELECT pg_temp.id(v.name), pg_temp.id(v.org), v.kind, v.scope, pg_temp.id(v.client), pg_temp.id(v.sender), v.status, now() - interval '7 days', now()
  FROM (VALUES
    ('st_posted', 'org', 'payout', 'client_cycle', 'client', NULL, 'posted'), ('st_approved', 'org', 'cod', 'accounting_period', 'client', NULL, 'approved'),
    ('st_open', 'org', 'payout', 'client_cycle', 'client', NULL, 'open'), ('st_sender', 'org', 'payout', 'client_cycle', 'client', 'sender', 'approved'),
    ('st_other', 'org', 'payout', 'client_cycle', 'client2', NULL, 'posted'), ('st_branch', 'org', 'cod', 'branch_day', 'client', NULL, 'posted'),
    ('st_tenant', 'org2', 'payout', 'client_cycle', 'client3', NULL, 'posted')
  ) v(name, org, kind, scope, client, sender, status);
INSERT INTO public.finance_events (id, organization_id, event_type, direction, amount, currency, account_type, subject_type, subject_id, metadata, occurred_at)
SELECT e.id, pg_temp.id(e.org), e.event_type, 'credit', e.amount, 'SAR', 'client', e.subject_type, pg_temp.id(e.subject), e.metadata, now() FROM events e;
INSERT INTO public.settlement_batch_finance_events (settlement_batch_id, organization_id, finance_event_id, finance_occurred_at)
SELECT pg_temp.id(e.statement), pg_temp.id(e.org), e.id, now() FROM events e;

INSERT INTO public.billing_invoices (id, organization_id, client_id, sender_id, invoice_number, status, currency, subtotal, tax_total, total, amount_paid, amount_due, issued_at, due_at)
SELECT pg_temp.id(v.name), pg_temp.id(v.org), pg_temp.id(v.client), pg_temp.id(v.sender), v.number, v.status, 'SAR', 100, 15, 115, 0, 115, now() - interval '40 days', v.due
  FROM (VALUES
    ('inv', 'org', 'client', NULL, 'PCM-1', 'sent', now() - interval '1 day'), ('inv_draft', 'org', 'client', 'sender', 'PCM-2', 'draft', now()),
    ('inv_sender', 'org', 'client', 'sender', 'PCM-3', 'issued', now() + interval '9 days'), ('inv_other', 'org', 'client2', NULL, 'PCM-4', 'sent', now()),
    ('inv_tenant', 'org2', 'client3', NULL, 'PCM-5', 'sent', now()), ('inv_void', 'org', 'client', NULL, 'PCM-6', 'void', now() - interval '9 days')
  ) v(name, org, client, sender, number, status, due);
INSERT INTO public.billing_invoice_lines (invoice_id, organization_id, line_type, description, quantity, unit_price, amount, currency)
SELECT i.id, i.organization_id, 'shipment_charge', 'Deliveries', 10, 10, 100, 'SAR' FROM public.billing_invoices i WHERE i.invoice_number LIKE 'PCM-%';

CREATE FUNCTION pg_temp.item(p_list jsonb, p_key text, p_value text) RETURNS jsonb LANGUAGE sql AS $f$
  SELECT item FROM jsonb_array_elements(p_list->'items') item WHERE item->>p_key = p_value $f$;
CREATE FUNCTION pg_temp.names(p_list jsonb, p_key text) RETURNS text LANGUAGE sql AS $f$
  SELECT string_agg(item->>p_key, ',' ORDER BY item->>p_key) FROM jsonb_array_elements(p_list->'items') item $f$;

-- Client.
SELECT pg_temp.act(pg_temp.id('u_client'));
SET LOCAL ROLE authenticated;
SELECT is(pg_temp.names(api.client_cash_list_v1(), 'tracking_number'), 'PCMFULL,PCMOWN,PCMSIB,PCMWAIT', 'a client sees cash of its own shipments, not of cancelled ones');
SELECT is((SELECT jsonb_build_array(r->'expected', r->'collected', r->'adjustment', r->'difference', r->'state') FROM pg_temp.item(api.client_cash_list_v1(), 'tracking_number', 'PCMOWN') r),
  '[100, 95, 5, -5, "paid_out"]'::jsonb, 'the collected amount includes the correction, and a posted statement marks it paid');
SELECT is((SELECT jsonb_build_array(r->'collected', r->'state') FROM pg_temp.item(api.client_cash_list_v1(), 'tracking_number', 'PCMWAIT') r), '[null, "awaiting"]'::jsonb, 'cash not collected yet has no amount');
SELECT is(api.client_cash_list_v1()->'summary', '[{"currency":"SAR","awaiting":30,"collected":165,"paid_out":95,"not_paid_out":70}]'::jsonb, 'totals cover the whole scope');
SELECT is(pg_temp.names(api.client_cash_list_v1('{"state":"awaiting"}'), 'tracking_number'), 'PCMWAIT', 'the list filters by state');
SELECT is(pg_temp.names(api.client_cash_list_v1('{"search":"pcmfu"}'), 'tracking_number'), 'PCMFULL', 'and by number');
SELECT is(api.client_cash_list_v1('{"limit":1}')->>'total', '4', 'a page still reports the full count');
SELECT is(api.client_cash_list_v1('{"state":"nope"}') #>> '{error,code}', 'invalid_request', 'an unknown state is refused');
SELECT is(api.client_cash_list_v1('{"limit":"x"}') #>> '{error,code}', 'invalid_request', 'a bad page size is refused');
SELECT is(pg_temp.names(api.client_cash_list_v1('{"search":"PCMOTHER"}'), 'tracking_number'), NULL, 'searching another client''s number finds nothing');
SELECT ok(api.client_cash_list_v1()::text !~ 'driver|branch|finance_event', 'cash rows carry no driver, branch or ledger detail');

SELECT is((SELECT array_agg((i->>'id')::uuid ORDER BY i->>'id') FROM jsonb_array_elements(api.client_statements_list_v1()->'items') i),
  (SELECT array_agg(id ORDER BY id::text) FROM ids WHERE name IN ('st_posted', 'st_approved', 'st_sender')), 'a client sees approved and posted statements of its own, not open, branch or other ones');
SELECT is(pg_temp.item(api.client_statements_list_v1(), 'id', pg_temp.id('st_posted')::text)->'amounts',
  '[{"currency":"SAR","collected":90,"adjustments":5,"fees":10,"refunds":null,"paid":85}]'::jsonb, 'statement amounts leave out another client''s shipment and cash custody moves');
SELECT is(api.client_statement_get_v1(pg_temp.id('st_posted')) #> '{statement,line_total}', '4'::jsonb, 'statement lines are the client''s own');
SELECT ok(api.client_statement_get_v1(pg_temp.id('st_posted'))::text !~ 'PCMOTHER|cod_handover', 'no line names another client''s shipment');
SELECT is(api.client_statement_get_v1(pg_temp.id(name)) #>> '{error,code}', 'statement_not_found', name || ' is not found')
  FROM unnest(ARRAY['st_open', 'st_branch', 'st_other', 'st_tenant', 'org']) name;

SELECT is(pg_temp.names(api.client_invoices_list_v1(), 'invoice_number'), 'PCM-1,PCM-3,PCM-6', 'a client sees issued invoices, not drafts');
SELECT is(api.client_invoices_list_v1()->'summary', '[{"due":230,"overdue":115,"currency":"SAR"}]'::jsonb, 'the amount due leaves out the void invoice');
SELECT is(pg_temp.names(api.client_invoices_list_v1('{"state":"overdue"}'), 'invoice_number'), 'PCM-1', 'an unpaid invoice after its due date is overdue');
SELECT is((SELECT jsonb_build_array(r #> '{invoice,total}', r #> '{invoice,tax_total}', r #> '{invoice,issuer_name}', r #> '{invoice,client_name}', jsonb_array_length(r #> '{invoice,lines}')) FROM api.client_invoice_get_v1(pg_temp.id('inv')) r),
  '[115, 15, "Portal tenant", "Own client", 1]'::jsonb, 'the invoice has totals, parties and lines');
SELECT is(api.client_invoice_get_v1(pg_temp.id(name)) #>> '{error,code}', 'invoice_not_found', name || ' is not found')
  FROM unnest(ARRAY['inv_draft', 'inv_other', 'inv_tenant', 'org']) name;
SELECT is((SELECT count(*) FROM public.billing_invoices WHERE status = 'draft'), 0::bigint, 'the invoice table shows a client no draft');
SELECT is((SELECT count(*) FROM public.billing_invoice_lines WHERE invoice_id = pg_temp.id('inv_draft')), 0::bigint, 'nor its lines');
SELECT is((SELECT count(*) FROM public.settlement_batches), 0::bigint, 'the settlement table stays closed to a client');
SELECT throws_ok('SELECT 1 FROM public.finance_events', '42501', NULL, 'and so do finance events');
SELECT ok(NOT public.user_has_capability_v1('cod.read') AND NOT public.user_has_capability_v1('settlements.read') AND NOT public.user_has_capability_v1('billing.read'), 'the client role has no staff finance capability');
RESET ROLE;

-- Reversals, transfers, refunds, other currencies and cash batches without a payout.
INSERT INTO ids (name) SELECT unnest(ARRAY['m_fee', 'm_batch', 'm_rev', 'm_undone', 'm_usd', 'mt_paid', 'mt_batch', 'mt_batch_paid', 'mt_undone', 'mt_pair']);
INSERT INTO public.shipments (id, organization_id, client_id, sender_id, service_type, tracking_number, status, cod_amount, cod_currency)
SELECT pg_temp.id(name), pg_temp.id('org'), pg_temp.id('client'), pg_temp.id('sibling'), 'delivery', 'MX' || upper(name), 'delivered', 40, 'SAR'
  FROM unnest(ARRAY['m_fee', 'm_batch', 'm_rev', 'm_undone', 'm_usd']) name;
INSERT INTO public.shipment_actions (organization_id, client_id, shipment_id, action_type, action_category, action_data, "timestamp")
SELECT s.organization_id, s.client_id, s.id, 'delivery_complete', 'operational', '{"delivery_completion":{"payment_collection":{"expected_amount":40,"collected_amount":40,"currency":"SAR","outcome":"collected"}}}', now()
  FROM public.shipments s WHERE s.tracking_number LIKE 'MXM%';
INSERT INTO public.settlement_batches (id, organization_id, kind, scope_type, client_id, status, window_start_at, window_end_at)
SELECT pg_temp.id(v.name), pg_temp.id('org'), v.kind, 'client_cycle', pg_temp.id('client'), 'posted', now() - interval '7 days', now()
  FROM (VALUES ('mt_paid', 'payout'), ('mt_batch', 'cod'), ('mt_batch_paid', 'cod'), ('mt_undone', 'payout'), ('mt_pair', 'payout')) v(name, kind);
CREATE TEMP TABLE more (name text, id uuid DEFAULT gen_random_uuid(), event_type text, direction text DEFAULT 'credit', amount numeric, currency text DEFAULT 'SAR',
  account_type text DEFAULT 'client', account text, subject_type text, subject text, metadata jsonb DEFAULT '{}', statement text);
INSERT INTO more (name, event_type, amount, subject_type, subject, metadata, statement) VALUES
  ('fee', 'fee', 3, 'shipment', 'm_fee', '{}', 'mt_paid'),
  ('batch', 'cod_collected', 40, 'shipment', 'm_batch', '{}', 'mt_batch'),
  ('rev', 'cod_collected', 40, 'shipment', 'm_rev', '{}', 'mt_batch_paid'),
  ('rev_fix', 'adjustment', 5, 'shipment', 'm_rev', '{"adjustment_type":"cod_collected_amount","adjustment_amount":"-5"}', 'mt_batch_paid'),
  ('rev_pay', 'payout', 40, 'settlement_batch', 'mt_batch_paid', '{}', 'mt_batch_paid'),
  ('undone', 'cod_collected', 40, 'shipment', 'm_undone', '{}', 'mt_undone'),
  ('undone_pay', 'payout', 40, 'settlement_batch', 'mt_undone', '{}', 'mt_undone');
INSERT INTO more (name, event_type, amount, currency, subject_type, subject, metadata) VALUES
  ('usd', 'adjustment', 7, 'USD', 'shipment', 'm_usd', '{"adjustment_type":"cod_collected_amount","adjustment_amount":"7"}');
INSERT INTO more (name, event_type, direction, amount, account_type, account, subject_type, subject, metadata, statement)
SELECT kind || side, kind, CASE side WHEN 'from' THEN 'out' ELSE 'in' END, amount, account, CASE account WHEN 'client' THEN 'client' ELSE 'org' END, 'settlement_batch', 'mt_pair',
       jsonb_build_object('transfer_id', kind, 'side', side), 'mt_pair'
  FROM (VALUES ('payout', 'from', 60, 'company'), ('payout', 'to', 60, 'client'), ('fee', 'from', 4, 'client'), ('fee', 'to', 4, 'company'),
               ('refund', 'from', 9, 'company'), ('refund', 'to', 9, 'client')) v(kind, side, amount, account);
-- What ui_reverse_finance_event_v1 writes: same amount and metadata, other direction, attached to the same statements.
INSERT INTO more (name, event_type, direction, amount, account_type, account, subject_type, subject, metadata, statement)
SELECT 'x_' || name, 'adjustment', 'debit', amount, account_type, account, subject_type, subject,
       metadata || jsonb_build_object('reversal', true, 'reverses_finance_event_id', id, 'original_event_type', event_type), statement
  FROM more WHERE name IN ('rev_fix', 'undone_pay', 'feefrom', 'feeto');
INSERT INTO public.finance_events (id, organization_id, event_type, direction, amount, currency, account_type, account_id, subject_type, subject_id, metadata, occurred_at)
SELECT id, pg_temp.id('org'), event_type, direction, amount, currency, account_type, pg_temp.id(account), subject_type, pg_temp.id(subject), metadata, now() FROM more;
INSERT INTO public.settlement_batch_finance_events (settlement_batch_id, organization_id, finance_event_id, finance_occurred_at)
SELECT pg_temp.id(statement), pg_temp.id('org'), id, now() FROM more WHERE statement IS NOT NULL;

CREATE FUNCTION pg_temp.cash(p_tracking text) RETURNS jsonb LANGUAGE sql AS $f$
  SELECT jsonb_agg(jsonb_build_array(i->'currency', i->'expected', i->'collected', i->'state') ORDER BY i->>'currency')
    FROM jsonb_array_elements(api.client_cash_list_v1(jsonb_build_object('search', p_tracking))->'items') i $f$;
SELECT pg_temp.act(pg_temp.id('u_client'));
SET LOCAL ROLE authenticated;
SELECT is(pg_temp.cash('MXM_FEE'), '[["SAR", 40, 40, "collected"]]'::jsonb, 'a fee about the shipment on a paid statement does not pay its cash');
SELECT is(pg_temp.cash('MXM_BATCH'), '[["SAR", 40, 40, "collected"]]'::jsonb, 'nor does a posted cash batch without a payout');
SELECT is(pg_temp.cash('MXM_REV'), '[["SAR", 40, 40, "paid_out"]]'::jsonb, 'a cash batch with a payout does, and a reversed correction is gone, not doubled');
SELECT is(pg_temp.cash('MXM_UNDONE'), '[["SAR", 40, 40, "collected"]]'::jsonb, 'a reversed payout leaves the cash unpaid');
SELECT is(pg_temp.cash('MXM_USD'), '[["SAR", 40, 40, "collected"], ["USD", 0, 7, "difference"]]'::jsonb, 'a correction in another currency keeps its own currency');
SELECT is((SELECT i FROM jsonb_array_elements(api.client_cash_list_v1()->'summary') i WHERE i->>'currency' = 'USD'),
  '{"currency":"USD","awaiting":0,"collected":7,"paid_out":0,"not_paid_out":7}'::jsonb, 'and its own total');
SELECT is((SELECT jsonb_build_array(i->'amounts', i->'paid_out') FROM pg_temp.item(api.client_statements_list_v1(), 'id', pg_temp.id(v.statement)::text) i), v.expected::jsonb, v.what)
  FROM (VALUES
    ('mt_batch_paid', '[[{"currency":"SAR","collected":40,"adjustments":0,"fees":null,"refunds":null,"paid":40}], true]', 'a reversed correction adds up to nothing'),
    ('mt_undone', '[[{"currency":"SAR","collected":40,"adjustments":null,"fees":null,"refunds":null,"paid":0}], false]', 'a reversed payout is taken off the paid amount'),
    ('mt_batch', '[[{"currency":"SAR","collected":40,"adjustments":null,"fees":null,"refunds":null,"paid":null}], false]', 'a cash batch without a payout is not paid'),
    ('mt_pair', '[[{"currency":"SAR","collected":null,"adjustments":null,"fees":0,"refunds":9,"paid":60}], true]', 'each transfer counts once, refunds have a total, and a reversed fee is taken off')
  ) v(statement, expected, what);
SELECT is(api.client_statement_get_v1(pg_temp.id('mt_pair')) #> '{statement,amounts}', pg_temp.item(api.client_statements_list_v1(), 'id', pg_temp.id('mt_pair')::text)->'amounts', 'the statement page has the same amounts');
SELECT is(api.client_statement_get_v1(pg_temp.id('mt_undone')) #> '{statement,paid_out}', 'false'::jsonb, 'and the same paid answer');
SELECT is((SELECT string_agg(concat_ws(' ', l->>'kind', l->>'amount', l->>'is_reversal'), ', ' ORDER BY l->>'kind', (l->>'amount')::numeric)
    FROM jsonb_array_elements(api.client_statement_get_v1(pg_temp.id('mt_pair')) #> '{statement,lines}') l),
  'fee -4 true, fee 4 false, payout 60 false, refund 9 false', 'its lines show one side of each transfer, and the reversal as such');
RESET ROLE;

-- A reversed collection.
WITH original AS (
  SELECT * FROM more WHERE name = 'batch'
), reversal AS (
  INSERT INTO public.finance_events (organization_id, event_type, direction, amount, currency, account_type, subject_type, subject_id, metadata, occurred_at)
  SELECT pg_temp.id('org'), 'adjustment', 'debit', amount, currency, account_type, subject_type, pg_temp.id(subject),
         jsonb_build_object('reverses_finance_event_id', id, 'original_event_type', event_type), now() FROM original RETURNING id, occurred_at
)
INSERT INTO public.settlement_batch_finance_events (settlement_batch_id, organization_id, finance_event_id, finance_occurred_at)
SELECT pg_temp.id('mt_batch'), pg_temp.id('org'), id, occurred_at FROM reversal;
SET LOCAL ROLE authenticated;
SELECT is(pg_temp.cash('MXM_BATCH'), '[["SAR", 40, 0, "difference"]]'::jsonb, 'a reversed collection is taken off the collected amount');
SELECT is(pg_temp.item(api.client_statements_list_v1(), 'id', pg_temp.id('mt_batch')::text) #> '{amounts,0,collected}', '0'::jsonb, 'and off its statement');
RESET ROLE;

-- Sender.
SELECT pg_temp.act(pg_temp.id('u_sender'));
SET LOCAL ROLE authenticated;
SELECT is(pg_temp.names(api.client_cash_list_v1(), 'tracking_number'), 'PCMFULL,PCMOWN,PCMWAIT', 'a sender sees cash of its own shipments only');
SELECT is(pg_temp.item(api.client_cash_list_v1(), 'tracking_number', 'PCMOWN')->>'state', 'difference', 'a client statement is not the sender''s, so it does not mark cash as paid');
SELECT is((SELECT string_agg(i->>'id', ',') FROM jsonb_array_elements(api.client_statements_list_v1()->'items') i), pg_temp.id('st_sender')::text, 'a sender sees statements that name it');
SELECT is(api.client_statement_get_v1(pg_temp.id('st_posted')) #>> '{error,code}', 'statement_not_found', 'a client-level statement is not found for a sender');
SELECT is(pg_temp.names(api.client_invoices_list_v1(), 'invoice_number'), 'PCM-3', 'a sender sees invoices that name it');
SELECT is(api.client_invoice_get_v1(pg_temp.id('inv')) #>> '{error,code}', 'invoice_not_found', 'a client-level invoice is not found for a sender');
RESET ROLE;

-- Other client, other tenant, staff, anon and a client without the capability.
SELECT pg_temp.act(pg_temp.id('u_client2'));
SET LOCAL ROLE authenticated;
SELECT is(pg_temp.names(api.client_cash_list_v1(), 'tracking_number'), 'PCMOTHER', 'another client sees its own cash');
SELECT is(api.client_statement_get_v1(pg_temp.id('st_posted')) #>> '{error,code}', 'statement_not_found', 'and not the first client''s statement');
RESET ROLE;
SELECT pg_temp.act(pg_temp.id('u_client3'));
SET LOCAL ROLE authenticated;
SELECT is(pg_temp.names(api.client_invoices_list_v1(), 'invoice_number'), 'PCM-5', 'another tenant''s client sees its own invoices');
RESET ROLE;
SELECT pg_temp.act(pg_temp.id('u_ops'));
SET LOCAL ROLE authenticated;
SELECT throws_ok('SELECT api.' || call, '42501', 'client_money: client_scope_required', 'staff do not use ' || call)
  FROM unnest(ARRAY['client_cash_list_v1()', 'client_statements_list_v1()', 'client_statement_get_v1(NULL)', 'client_invoices_list_v1()', 'client_invoice_get_v1(NULL)']) call;
SELECT is((SELECT count(*) FROM public.billing_invoices WHERE status = 'draft' AND organization_id = pg_temp.id('org')), 1::bigint, 'staff still see drafts');
RESET ROLE;
SET LOCAL ROLE anon;
SELECT throws_ok('SELECT public.' || call, '42501', NULL, 'anon cannot run ' || call)
  FROM unnest(ARRAY['client_cash_list_v1()', 'client_statements_list_v1()', 'client_statement_get_v1(NULL)', 'client_invoices_list_v1()', 'client_invoice_get_v1(NULL)']) call;
RESET ROLE;
UPDATE public.users SET user_type = 'billing_viewer' WHERE id = pg_temp.id('u_sibling');
SELECT pg_temp.act(pg_temp.id('u_sibling'));
SET LOCAL ROLE authenticated;
SELECT throws_ok('SELECT api.client_cash_list_v1()', '42501', 'client_money: capability_denied', 'a sender without client_statements.read is refused');
SELECT throws_ok('SELECT api.client_invoices_list_v1()', '42501', 'client_money: capability_denied', 'and without client_invoices.read');
RESET ROLE;

SELECT * FROM finish();
ROLLBACK;
