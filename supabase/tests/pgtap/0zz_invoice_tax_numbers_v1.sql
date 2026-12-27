-- pgTAP: tax numbers of the organization and the client, and the copy an invoice keeps from the day it is issued.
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
CREATE TEMP TABLE ids (name text PRIMARY KEY, id uuid NOT NULL DEFAULT gen_random_uuid());
INSERT INTO ids (name) SELECT unnest(ARRAY['org', 'org2', 'client', 'client2', 'client3', 'u_ops', 'u_ops2', 'u_client', 'u_driver',
  'inv', 'inv_void', 'inv_none', 'inv_direct']);
CREATE FUNCTION pg_temp.id(p_name text) RETURNS uuid LANGUAGE sql STABLE AS $id$ SELECT id FROM pg_temp.ids WHERE name = p_name $id$;
GRANT SELECT ON ids TO PUBLIC;
CREATE FUNCTION pg_temp.save(p_client text, p_number text) RETURNS jsonb LANGUAGE sql AS $f$
  SELECT api.client_tax_number_save_v1(jsonb_build_object('client_id', pg_temp.id(p_client), 'tax_number', p_number)) $f$;
CREATE FUNCTION pg_temp.company(p_value jsonb) RETURNS void LANGUAGE sql AS $f$
  SELECT public.upsert_settings_value_v1('organization_business_profile', 'tenant', pg_temp.id('org'), p_value, 'pgtap', 1, 'test'); $f$;

INSERT INTO public.organizations (id, name, slug) VALUES
  (pg_temp.id('org'), 'Seller', 'tax-' || pg_temp.id('org')), (pg_temp.id('org2'), 'Other seller', 'tax-' || pg_temp.id('org2'));
INSERT INTO public.clients (id, organization_id, name, slug, status) VALUES
  (pg_temp.id('client'), pg_temp.id('org'), 'Buyer', 'tax-' || pg_temp.id('client'), 'active'),
  (pg_temp.id('client2'), pg_temp.id('org'), 'Buyer two', 'tax-' || pg_temp.id('client2'), 'active'),
  (pg_temp.id('client3'), pg_temp.id('org2'), 'Other buyer', 'tax-' || pg_temp.id('client3'), 'active');
INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type, access_scope_id)
SELECT pg_temp.id(u.name), pg_temp.id(u.org), pg_temp.id(u.name) || '@example.test', u.name, u.user_type, 'active', u.scope, pg_temp.id(u.scope_name)
  FROM (VALUES ('u_ops', 'org', 'ops_admin', 'tenant', NULL), ('u_ops2', 'org2', 'ops_admin', 'tenant', NULL),
    ('u_client', 'org', 'client_admin', 'client', 'client'), ('u_driver', 'org', 'driver', 'tenant', NULL)) AS u(name, org, user_type, scope, scope_name);
INSERT INTO public.billing_invoices (id, organization_id, client_id, invoice_number, status, currency, subtotal, tax_total, total, amount_due, seller_tax_number)
SELECT pg_temp.id(v.name), pg_temp.id('org'), pg_temp.id(v.client), v.number, 'draft', 'SAR', 100, 15, 115, 115, 'made up'
  FROM (VALUES ('inv', 'client', 'TAX-1'), ('inv_void', 'client', 'TAX-2'), ('inv_none', 'client2', 'TAX-3')) v(name, client, number);
SELECT is((SELECT count(*) FROM public.billing_invoices WHERE organization_id = pg_temp.id('org') AND seller_tax_number IS NOT NULL),
  0::bigint, 'a draft has no numbers, not even ones written to it');

-- The client's number.
SELECT pg_temp.act(pg_temp.id('u_ops'));
SET LOCAL ROLE authenticated;
SELECT is(pg_temp.save('client', ' 300000000000003 ')->>'tax_number', '300000000000003', 'staff who may edit clients save the number');
SELECT is(api.client_tax_number_v1(pg_temp.id('client'))->>'tax_number', '300000000000003', 'and read it back');
SELECT lives_ok($$SELECT pg_temp.save('client', '300000000000003')$$, 'saving the same number again is fine');
SELECT is(pg_temp.save('client', 'GB 123.456-7')->>'tax_number', 'GB 123.456-7', 'a number of another country is accepted');
SELECT throws_ok(format($$SELECT pg_temp.save('client', %L)$$, bad), '22023', 'tax_number:invalid', bad || ' is refused')
  FROM unnest(ARRAY['12', 'not a number!', repeat('1', 51)]) bad;
SELECT is(pg_temp.save('client', '')->>'tax_number', NULL, 'an empty number removes it');
SELECT is(pg_temp.save('client', '300000000000003')->>'tax_number', '300000000000003', 'and it can be set again');
SELECT throws_ok($$SELECT api.client_tax_number_save_v1(jsonb_build_object('client_id', pg_temp.id('client')))$$, '22023', 'tax_number:invalid_request', 'a request without the number changes nothing');
SELECT throws_ok($$SELECT pg_temp.save('client3', '300000000000003')$$, 'P0002', 'tax_number:client_not_found', 'a client of another organization is not found');
SELECT throws_ok($$SELECT api.client_tax_number_v1(pg_temp.id('client3'))$$, 'P0002', 'tax_number:client_not_found', 'nor can its number be read');
RESET ROLE;
SELECT is((SELECT count(*) FROM public.decision_log WHERE resource_id = pg_temp.id('client') AND decision_point = 'client_tax_number_save_v1'),
  4::bigint, 'each change is recorded, a repeat is not');

-- The organization's number.
SELECT throws_ok($$SELECT pg_temp.company('{"tax_number": "!!"}')$$, '22023', 'tax_number:invalid', 'the organization''s number is checked too');
SELECT lives_ok($$SELECT pg_temp.company('{"legal_name": "Seller LLC", "tax_number": "311111111111113"}')$$, 'a Saudi number is saved');

-- Issue.
SELECT pg_temp.act(pg_temp.id('u_ops'));
SET LOCAL ROLE authenticated;
SELECT ok((api.billing_invoice_send_v1(jsonb_build_object('billing_invoice_id', pg_temp.id(name)))->>'ok')::boolean, name || ' is issued')
  FROM unnest(ARRAY['inv', 'inv_none']) name;
SELECT is((SELECT jsonb_build_array(d->'seller_tax_number', d->'buyer_tax_number', d->'tax_total', d->'issuer_name', d->'client_name')
  FROM api.billing_invoice_document_v1(pg_temp.id('inv')) d), '["311111111111113", "300000000000003", 15, "Seller", "Buyer"]'::jsonb, 'an issued invoice has both numbers and the tax');
SELECT is(api.billing_invoice_document_v1(pg_temp.id('inv_none'))->'buyer_tax_number', 'null'::jsonb, 'a missing number stays empty');
SELECT lives_ok($$SELECT pg_temp.save('client', '399999999999993')$$, 'the client changes its number later');
RESET ROLE;
SELECT pg_temp.company('{"legal_name": "Seller LLC", "tax_number": "322222222222223"}');
SELECT throws_ok($$UPDATE public.billing_invoices SET buyer_tax_number = '1234' WHERE id = pg_temp.id('inv')$$, '22023', 'billing_invoice:tax_numbers_are_fixed', 'the numbers of an issued invoice cannot be changed');
SELECT pg_temp.act(pg_temp.id('u_ops'));
SET LOCAL ROLE authenticated;
SELECT ok((api.billing_invoice_mark_paid_v1(jsonb_build_object('billing_invoice_id', pg_temp.id('inv'), 'payment_amount', 115, 'payment_reference', 'T-1'))->>'ok')::boolean, 'payment still works');
SELECT is((SELECT jsonb_build_array(d->'seller_tax_number', d->'buyer_tax_number') FROM api.billing_invoice_document_v1(pg_temp.id('inv')) d),
  '["311111111111113", "300000000000003"]'::jsonb, 'the invoice keeps the numbers it was issued with');
SELECT ok((api.void_billing_invoice_v1(jsonb_build_object('billing_invoice_id', pg_temp.id('inv_void'), 'status_reason', 'test'))->>'ok')::boolean, 'a draft is cancelled');
SELECT is(api.billing_invoice_document_v1(pg_temp.id('inv_void'))->'seller_tax_number', 'null'::jsonb, 'and gets no numbers');
RESET ROLE;
INSERT INTO public.billing_invoices (id, organization_id, client_id, invoice_number, status, currency, total, issued_at)
VALUES (pg_temp.id('inv_direct'), pg_temp.id('org'), pg_temp.id('client'), 'TAX-4', 'issued', 'SAR', 5, now());
SELECT is((SELECT seller_tax_number || '/' || buyer_tax_number FROM public.billing_invoices WHERE id = pg_temp.id('inv_direct')),
  '322222222222223/399999999999993', 'an invoice added as issued gets the numbers of that day');

-- The client sees them on the own invoice only, and cannot use the staff functions.
SELECT pg_temp.act(pg_temp.id('u_client'));
SET LOCAL ROLE authenticated;
SELECT is((SELECT jsonb_build_array(d #> '{invoice,seller_tax_number}', d #> '{invoice,buyer_tax_number}') FROM api.client_invoice_get_v1(pg_temp.id('inv')) d),
  '["311111111111113", "300000000000003"]'::jsonb, 'the client sees both numbers');
SELECT is(api.client_invoice_get_v1(pg_temp.id('inv_none')) #>> '{error,code}', 'invoice_not_found', 'another client''s invoice is not found');
SELECT throws_ok($$SELECT pg_temp.save('client', '300000000000003')$$, '42501', 'tax_number:not_allowed', 'a client user cannot change the number');
SELECT throws_ok($$SELECT api.client_tax_number_v1(pg_temp.id('client'))$$, '42501', 'tax_number:not_allowed', 'nor use the staff read');
SELECT throws_ok($$SELECT api.billing_invoice_document_v1(pg_temp.id('inv'))$$, '42501', 'billing_invoice:not_allowed', 'nor the staff document');
RESET ROLE;

SELECT pg_temp.act(pg_temp.id('u_driver'));
SET LOCAL ROLE authenticated;
SELECT throws_ok($$SELECT pg_temp.save('client', '300000000000003')$$, '42501', NULL, 'a driver cannot change a client');
SELECT throws_ok($$SELECT api.billing_invoice_document_v1(pg_temp.id('inv'))$$, '42501', NULL, 'nor open an invoice');
RESET ROLE;
SELECT pg_temp.act(pg_temp.id('u_ops2'));
SET LOCAL ROLE authenticated;
SELECT throws_ok($$SELECT api.billing_invoice_document_v1(pg_temp.id('inv'))$$, 'P0002', 'billing_invoice:not_found', 'an invoice of another organization is not found');
RESET ROLE;
SET LOCAL ROLE anon;
SELECT throws_ok('SELECT public.' || call, '42501', NULL, 'anon cannot run ' || call)
  FROM unnest(ARRAY['client_tax_number_v1(NULL)', 'client_tax_number_save_v1(NULL)', 'billing_invoice_document_v1(NULL)']) call;
RESET ROLE;

SELECT * FROM finish();
ROLLBACK;
