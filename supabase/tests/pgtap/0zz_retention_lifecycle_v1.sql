BEGIN;
SET LOCAL timezone TO 'UTC';
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(73);
SELECT set_config('request.jwt.claims', '{"role":"service_role"}', TRUE);

SELECT ok((SELECT count(*) = 3 AND bool_and(p.prosecdef
  AND has_function_privilege('service_role', p.oid, 'EXECUTE')
  AND NOT has_function_privilege('anon', p.oid, 'EXECUTE')
  AND NOT has_function_privilege('authenticated', p.oid, 'EXECUTE')
  AND NOT has_function_privilege('edge_marketing_role', p.oid, 'EXECUTE'))
  FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
  AND p.proname IN ('set_recipient_use_v1','record_demo_disposition_v1','set_incident_investigation_v1')),
  'only service writers can decide closure, including for marketing intake');
SELECT is((SELECT array_agg(rule_key ORDER BY rule_key) FROM public.retention_policy_rules WHERE enabled),
  ARRAY['address_code_registry'], 'no new rule activated');
SELECT is((SELECT array_agg(retention_days ORDER BY rule_key) FROM public.retention_policy_rules
  WHERE rule_key IN ('demo_converted','demo_requests','signup_approved','signup_rejected')),
  ARRAY[90,30,90,30], 'converted and approved intake have their own periods');
SELECT throws_ok($$UPDATE public.retention_policy_rules SET retention_days = 30 WHERE rule_key = 'demo_converted'$$,
  '23514', 'Unsafe intake retention cohorts', 'cannot shorten the converted period to the unqualified period');
SELECT throws_ok($$UPDATE public.retention_policy_rules SET state_values = ARRAY['converted','unqualified']
  WHERE rule_key = 'demo_requests'$$, '23514', NULL, 'cannot widen the short rule to converted leads');
SELECT throws_ok($$UPDATE public.retention_policy_rules SET state_column = NULL, state_values = '{}'
  WHERE rule_key = 'demo_requests'$$, '23514', NULL, 'cannot remove the disposition filter');
SELECT throws_ok($$UPDATE public.retention_policy_rules SET state_column = NULL, state_values = '{}'
  WHERE rule_key = 'staff_contacts'$$, '23514', 'Retention requires a confirmed closure', 'cannot trust legacy clocks');
SELECT throws_ok($$INSERT INTO public.marketing_demo_requests(email, company, retention_outcome)
  VALUES ('forged@example.test', 'Synthetic', 'unqualified')$$, '42501', 'Lifecycle decision on intake',
  'intake cannot supply an outcome');

CREATE TEMP TABLE scope_fixture AS SELECT gen_random_uuid() org, gen_random_uuid() other_org,
  gen_random_uuid() client, gen_random_uuid() contact, gen_random_uuid() reporter, gen_random_uuid() incident,
  gen_random_uuid() decision;
GRANT SELECT ON scope_fixture TO authenticated, service_role;
INSERT INTO public.organizations(id, name, slug)
  SELECT org, 'Lifecycle fixture', 'fixture-' || org FROM scope_fixture
  UNION ALL SELECT other_org, 'Other fixture', 'fixture-' || other_org FROM scope_fixture;
INSERT INTO public.clients(id, organization_id, name, slug, status)
  SELECT client, org, 'Client fixture', 'fixture-' || client, 'active' FROM scope_fixture;
INSERT INTO public.recipients(id, organization_id, client_id, name, phone_number, created_at)
  SELECT contact, org, client, 'Contact fixture', '+99900001122', '2000-01-01Z' FROM scope_fixture;
CREATE TEMP VIEW contact_state AS SELECT f.*, r.retention_revision rev, r.retention_closed_at closed
  FROM scope_fixture f JOIN public.recipients r ON r.id = f.contact;
GRANT SELECT ON contact_state TO service_role;
CREATE TEMP TABLE initial_contact AS SELECT * FROM contact_state;
GRANT SELECT ON initial_contact TO service_role;
SET LOCAL ROLE authenticated;
SELECT throws_ok($$SELECT public.set_recipient_use_v1(org, client, contact, NULL, FALSE) FROM scope_fixture$$,
  '42501', NULL, 'a tenant session cannot retire a contact');
RESET ROLE;
SET LOCAL ROLE service_role;
SELECT throws_ok($$SELECT public.set_recipient_use_v1(other_org, client, contact, rev, FALSE) FROM contact_state$$,
  '42501', 'Recipient outside scope or stale', 'different organization cannot retire the contact');
SELECT throws_ok($$SELECT public.set_recipient_use_v1(org, gen_random_uuid(), contact, rev, FALSE) FROM contact_state$$,
  '42501', 'Recipient outside scope or stale', 'different client cannot retire the contact');
SELECT ok((SELECT closed IS NULL FROM contact_state), 'decades of inactivity do not close a contact');
SELECT public.set_recipient_use_v1(org, client, contact, rev, FALSE) FROM contact_state;
SELECT ok((SELECT closed IS NOT NULL FROM contact_state), 'explicit end of use closes the scoped contact');
SELECT throws_ok($$SELECT public.set_recipient_use_v1(org, client, contact, rev, TRUE) FROM initial_contact$$,
  '42501', 'Recipient outside scope or stale', 'a stale revision cannot replace the newer decision');
SELECT public.set_recipient_use_v1(org, client, contact, rev, TRUE) FROM contact_state;
SELECT ok((SELECT closed IS NULL FROM contact_state), 'explicit return to use clears closure');
SELECT public.set_recipient_use_v1(org, client, contact, rev, FALSE) FROM contact_state;
RESET ROLE;
INSERT INTO public.recipient_channel_sessions(recipient_id, channel) SELECT contact, 'whatsapp' FROM scope_fixture;
SELECT ok((SELECT closed IS NULL FROM contact_state), 'a channel session reopens a retired contact');
SELECT throws_ok($$SELECT public.set_recipient_use_v1(org, client, contact, rev, FALSE) FROM contact_state$$,
  '55000', 'Recipient still referenced', 'a shared contact cannot be retired');
DELETE FROM public.recipient_channel_sessions WHERE recipient_id = (SELECT contact FROM scope_fixture);
SELECT ok((SELECT closed IS NULL FROM contact_state), 'losing the last reference does not infer retirement');
SELECT public.set_recipient_use_v1(org, client, contact, rev, FALSE) FROM contact_state;
UPDATE public.recipients SET name = 'Updated fixture' WHERE id = (SELECT contact FROM scope_fixture);
SELECT ok((SELECT closed IS NULL FROM contact_state), 'editing a retired contact resumes use');

-- Reproduce a pre-upgrade service clock. The original lifetime guard stays on.
ALTER TABLE public.recipients DISABLE TRIGGER refresh_retention_revision;
UPDATE public.recipients SET retention_revision = NULL, retention_closed_at = '2001-01-01Z'
  WHERE id = (SELECT contact FROM scope_fixture);
ALTER TABLE public.recipients ENABLE TRIGGER refresh_retention_revision;
UPDATE public.retention_policy_rules SET enabled = TRUE WHERE rule_key = 'staff_contacts';
SELECT is(public.retention_delete_batch_v1('staff_contacts', 1, '2002-01-01Z'), 0,
  'an unverified service timestamp cannot qualify an unused contact');
SET LOCAL ROLE service_role;
SELECT throws_ok($$UPDATE public.recipients SET retention_confirmed = TRUE WHERE id = (SELECT contact FROM scope_fixture)$$,
  '42501', 'Use the lifecycle writer', 'service cannot bless an old contact timestamp directly');
SELECT public.set_recipient_use_v1(org, client, contact, rev, FALSE) FROM contact_state;
RESET ROLE;
SELECT ok((SELECT retention_confirmed AND retention_closed_at > '2001-01-01Z' AND retention_revision IS NOT NULL
  FROM public.recipients WHERE id = (SELECT contact FROM scope_fixture)), 'confirmation restarts the legacy contact clock');
CREATE TEMP TABLE confirmed_contact AS SELECT * FROM contact_state;
SELECT public.set_recipient_use_v1(org, client, contact, rev, FALSE) FROM contact_state;
SELECT is((SELECT rev FROM contact_state), (SELECT rev FROM confirmed_contact), 'repeating retirement preserves the clock');

CREATE TEMP TABLE provider_job AS SELECT gen_random_uuid() id, jsonb_build_object(
  'organization_id', org, 'client_id', client, 'recipient_id', contact) AS context FROM scope_fixture;
INSERT INTO public.outbound_calls(id, call_type, target_type, target_id, method, url, status, context)
  SELECT id, 'comms_whatsapp', 'provider', gen_random_uuid(), 'POST', 'https://example.test/fixture',
    'pending_edge', context FROM provider_job;
SELECT ok((SELECT closed IS NULL FROM contact_state), 'provider job reopens via context recipient');
SELECT throws_ok($$SELECT public.set_recipient_use_v1(org, client, contact, rev, FALSE) FROM contact_state$$,
  '55000', 'Recipient still referenced', 'pending provider job blocks retirement');
UPDATE public.outbound_calls SET context = jsonb_set(context, '{organization_id}', to_jsonb(f.other_org))
  FROM scope_fixture f WHERE id = (SELECT id FROM provider_job);
SELECT public.set_recipient_use_v1(org, client, contact, rev, FALSE) FROM contact_state;
SELECT ok((SELECT closed IS NOT NULL FROM contact_state), 'another organisation cannot block retirement');
UPDATE public.outbound_calls o SET context = jsonb_set(j.context, '{client_id}', to_jsonb(gen_random_uuid()))
  FROM provider_job j WHERE o.id = j.id;
SELECT ok((SELECT closed IS NOT NULL FROM contact_state), 'another client cannot reopen the contact');
SELECT public.set_recipient_use_v1(org, client, contact, rev, FALSE) FROM contact_state;
UPDATE public.outbound_calls o SET context = jsonb_set(j.context, '{organization_id}', to_jsonb(f.other_org))
  FROM provider_job j, scope_fixture f WHERE o.id = j.id;
SELECT ok((SELECT closed IS NOT NULL FROM contact_state), 'another organisation cannot reopen the contact');
UPDATE public.outbound_calls o SET context = j.context FROM provider_job j WHERE o.id = j.id;
SELECT ok((SELECT closed IS NULL FROM contact_state), 'corrected context alone reopens the contact');
UPDATE public.outbound_calls SET context = context - 'recipient_id' WHERE id = (SELECT id FROM provider_job);
SELECT ok((SELECT closed IS NULL FROM contact_state), 'removing a job reference never infers retirement');
SELECT public.set_recipient_use_v1(org, client, contact, rev, FALSE) FROM contact_state;
UPDATE public.outbound_calls SET context = jsonb_build_object('recipient_id', 'invalid') WHERE id = (SELECT id FROM provider_job);
SELECT ok((SELECT closed IS NOT NULL FROM contact_state), 'malformed context cannot select a recipient');
UPDATE public.outbound_calls o SET context = jsonb_build_object('recipient_id', j.context->>'recipient_id')
  FROM provider_job j WHERE o.id = j.id;
SELECT ok((SELECT closed IS NULL FROM contact_state), 'a legacy job can reference its recipient without optional scope keys');
DELETE FROM public.outbound_calls WHERE id = (SELECT id FROM provider_job);

SELECT public.set_recipient_use_v1(org, client, contact, rev, FALSE) FROM contact_state;
INSERT INTO public.outbound_calls(call_type, target_type, target_id, method, url, status)
  SELECT 'comms_sms', 'recipient', contact, 'POST', 'https://example.test/fixture', 'pending' FROM scope_fixture;
SELECT ok((SELECT closed IS NULL FROM contact_state), 'a polymorphic outbound reference reopens the contact');
SELECT throws_ok($$SELECT public.set_recipient_use_v1(org, client, contact, rev, FALSE) FROM contact_state$$,
  '55000', 'Recipient still referenced', 'an outbound target prevents retirement without a foreign key');

-- Real lead dispatch plus explicit, separately authorized disposition.
CREATE TEMP TABLE lead_fixture AS
  SELECT public.marketing_lead_request_create_v1('lead-' || gen_random_uuid() || '@example.test', 'Synthetic',
    p_marketing => '{"retention_outcome":"unqualified"}', p_turnstile_verified => TRUE) AS result;
CREATE TEMP VIEW lead_state AS SELECT d.id demo, t.id task, t.version, t.organization_id org,
  d.retention_revision rev, d.retention_closed_at closed, d.retention_outcome outcome
  FROM lead_fixture f JOIN public.marketing_demo_requests d ON d.id = (f.result->>'id')::UUID
  JOIN public.tasks t ON t.id = (f.result->>'task_id')::UUID;
GRANT SELECT ON lead_state TO service_role;
SELECT ok((SELECT closed IS NULL AND outcome IS NULL FROM lead_state), 'marketing JSON cannot decide disposition');
SELECT throws_ok($$SELECT public.record_demo_disposition_v1(org, demo, task, version, rev, 'unqualified') FROM lead_state$$,
  '55000', 'Lead review incomplete or inconsistent', 'open follow-up prevents disposition');
UPDATE public.tasks SET status = 'completed', completed_at = now(), version = version + 1
  WHERE id = (SELECT task FROM lead_state);
-- A legacy demo has neither a disposition nor a dispatch decision.
ALTER TABLE public.marketing_demo_requests DISABLE TRIGGER refresh_retention_revision;
INSERT INTO public.marketing_demo_requests(email, company, created_at) VALUES ('legacy-demo@example.test', 'Synthetic', '2000-01-01Z');
UPDATE public.marketing_demo_requests SET retention_closed_at = '2001-01-01Z' WHERE email = 'legacy-demo@example.test';
ALTER TABLE public.marketing_demo_requests ENABLE TRIGGER refresh_retention_revision;
UPDATE public.retention_policy_rules SET enabled = TRUE WHERE rule_key IN ('demo_requests','demo_converted');
SELECT is(public.retention_delete_batch_v1('demo_requests', 1, '2002-01-01Z'), 0, 'legacy demo has no short disposition');
SELECT is(public.retention_delete_batch_v1('demo_converted', 1, '2002-01-01Z'), 0, 'legacy demo has no long disposition');
SET LOCAL ROLE service_role;
SELECT ok((SELECT closed IS NULL FROM lead_state), 'task completion alone does not establish conversion');
SELECT throws_ok($$SELECT public.record_demo_disposition_v1(org, demo, task, version - 1, rev, 'converted') FROM lead_state$$,
  '42501', 'Missing scoped lead review', 'a stale task version cannot close a lead');
SELECT throws_ok($$SELECT public.record_demo_disposition_v1(gen_random_uuid(), demo, task, version, rev, 'approved') FROM lead_state$$,
  '42501', 'Missing scoped lead review', 'review from a different organization is refused');
SELECT throws_ok($$SELECT public.record_demo_disposition_v1(org, demo, task, version, rev, 'closed') FROM lead_state$$,
  '22023', 'Invalid or downgraded disposition', 'ambiguous closure has no cohort');
SELECT public.record_demo_disposition_v1(org, demo, task, version, rev, 'unqualified') FROM lead_state;
SELECT ok((SELECT closed IS NOT NULL AND outcome = 'unqualified' FROM lead_state), 'explicit unqualified closure');
SELECT public.record_demo_disposition_v1(org, demo, task, version, rev, 'converted') FROM lead_state;
SELECT ok((SELECT closed IS NOT NULL AND outcome = 'converted' FROM lead_state), 'later conversion supersedes short clock');
RESET ROLE;
-- Repair through the real intake path, keeping the original dispatch.
CREATE TEMP TABLE original_lead AS SELECT result FROM lead_fixture;
DELETE FROM public.tasks WHERE id = (SELECT task FROM lead_state);
UPDATE lead_fixture SET result = public.marketing_lead_request_create_v1(
  (SELECT email FROM public.marketing_demo_requests WHERE id = (result->>'id')::UUID),
  'Synthetic recovery', p_turnstile_verified => TRUE);
SELECT ok((SELECT o.result->>'id' = f.result->>'id' AND o.result->>'task_id' <> f.result->>'task_id'
  AND o.result->>'dispatch_id' <> f.result->>'dispatch_id' FROM original_lead o, lead_fixture f),
  'repair creates a distinct task and dispatch for the same lead');
UPDATE public.tasks SET status = 'completed', completed_at = now(), version = version + 1
  WHERE id = (SELECT task FROM lead_state);
SELECT public.record_demo_disposition_v1(org, demo, task, version, rev, 'converted') FROM lead_state;
SELECT ok((SELECT d.retention_closed_at IS NOT NULL AND d.retention_dispatch_id = (f.result->>'dispatch_id')::UUID
  FROM lead_fixture f JOIN public.marketing_demo_requests d ON d.id = (f.result->>'id')::UUID),
  'the repaired dispatch authorizes its exact task');
UPDATE public.workflow_binding_dispatches SET outcome = 'failed' WHERE id = (SELECT (result->>'dispatch_id')::UUID FROM original_lead);
SELECT ok((SELECT closed IS NOT NULL FROM lead_state), 'changing unrelated historical evidence preserves closure');
UPDATE public.workflow_binding_dispatches SET outcome = 'completed' WHERE id = (SELECT (result->>'dispatch_id')::UUID FROM original_lead);
CREATE TEMP TABLE repair_dispatch AS SELECT id, step_operation_result FROM public.workflow_binding_dispatches
  WHERE id = (SELECT (result->>'dispatch_id')::UUID FROM lead_fixture);
UPDATE public.workflow_binding_dispatches SET step_operation_result = jsonb_build_object('task_id', gen_random_uuid())
  WHERE id = (SELECT id FROM repair_dispatch);
SELECT ok((SELECT closed IS NULL AND outcome = 'converted' FROM lead_state), 'withdrawing task evidence clears only the clock');
SELECT throws_ok($$SELECT public.record_demo_disposition_v1(org, demo, task, version, rev, 'converted') FROM lead_state$$,
  '42501', 'Missing scoped lead review', 'a different dispatched task cannot authorize the replacement');
UPDATE public.workflow_binding_dispatches d SET step_operation_result = r.step_operation_result FROM repair_dispatch r WHERE d.id = r.id;
SELECT public.record_demo_disposition_v1(org, demo, task, version, rev, 'converted') FROM lead_state;
SELECT ok((SELECT closed IS NOT NULL FROM lead_state), 'restored evidence supports a fresh decision');
SELECT is(public.retention_delete_batch_v1('demo_requests', 1, (SELECT closed FROM lead_state) + interval '30 days'),
  0, 'converted intake cannot qualify at the unqualified boundary');
SELECT ok((SELECT outcome = 'converted' FROM lead_state), 'converted lead survived the short batch');
UPDATE public.tasks SET status = 'open', completed_at = NULL, version = version + 1
  WHERE id = (SELECT task FROM lead_state);
SELECT ok((SELECT closed IS NULL AND outcome = 'converted' FROM lead_state), 'reopened review clears time but preserves conversion');
UPDATE public.tasks SET status = 'completed', completed_at = now(), version = version + 1
  WHERE id = (SELECT task FROM lead_state);
SELECT throws_ok($$SELECT public.record_demo_disposition_v1(org, demo, task, version, rev, 'rejected') FROM lead_state$$,
  '22023', 'Invalid or downgraded disposition', 'reopening cannot downgrade conversion to 30 days');
SELECT public.record_demo_disposition_v1(org, demo, task, version, rev, 'approved') FROM lead_state;
-- Advance only the worker cutoff. The synthetic policy changes roll back with the fixture.
SELECT is(public.retention_delete_batch_v1('demo_requests', 1, (SELECT closed FROM lead_state) + interval '90 days'),
  0, 'short rule cannot select approved intake even after 90 days');
SELECT is(public.retention_delete_batch_v1('demo_converted', 1, (SELECT closed FROM lead_state) + interval '89 days'),
  0, 'approved intake survives just before its own boundary');
-- Remove only the repair. The original completed dispatch remains.
CREATE TEMP TABLE withdrawn_dispatch AS SELECT * FROM public.workflow_binding_dispatches WHERE id = (SELECT id FROM repair_dispatch);
DELETE FROM public.workflow_binding_dispatches WHERE id = (SELECT id FROM repair_dispatch);
SELECT ok((SELECT closed IS NULL AND outcome = 'approved' FROM lead_state) AND EXISTS (
  SELECT FROM public.workflow_binding_dispatches WHERE id = (SELECT (result->>'dispatch_id')::UUID FROM original_lead)
    AND outcome = 'completed'), 'deleting the bound dispatch reopens despite the surviving historical dispatch');
SELECT throws_ok($$SELECT public.record_demo_disposition_v1(org, demo, task, version, rev, 'approved') FROM lead_state$$,
  '42501', 'Missing scoped lead review', 'historical dispatch alone cannot close a replacement task');
INSERT INTO public.workflow_binding_dispatches SELECT * FROM withdrawn_dispatch;
SELECT public.record_demo_disposition_v1(org, demo, task, version, rev, 'approved') FROM lead_state;
SELECT is(public.retention_delete_batch_v1('demo_converted', 1, (SELECT closed FROM lead_state) + interval '90 days'),
  1, 'approved intake first qualifies at its own boundary');

INSERT INTO public.users(id, organization_id, email, full_name, user_type, status, access_scope_type)
  SELECT reporter, org, reporter || '@example.test', 'Operator', 'ops_admin', 'active', 'tenant' FROM scope_fixture;
SELECT throws_ok($$INSERT INTO public.fieldops_v2_incidents
  (organization_id, reported_by_user_id, type_id, severity, investigation_decision_id)
  SELECT org, reporter, 'breakdown', 'low', decision FROM scope_fixture$$,
  '42501', 'Lifecycle decision on intake', 'intake cannot attach an investigation decision');
INSERT INTO public.fieldops_v2_incidents(id, organization_id, reported_by_user_id, type_id, severity, metadata, created_at)
  SELECT incident, org, reporter, 'breakdown', 'low', '{"retention_state":"resolved"}', '2000-01-01Z' FROM scope_fixture;
CREATE TEMP VIEW incident_state AS SELECT f.*, i.retention_revision rev, i.retention_closed_at closed
  FROM scope_fixture f JOIN public.fieldops_v2_incidents i ON i.id = f.incident;
GRANT SELECT ON incident_state TO service_role;
SET LOCAL ROLE service_role;
SELECT throws_ok($$UPDATE public.fieldops_v2_incidents SET retention_closed_at = statement_timestamp()
  WHERE id = (SELECT incident FROM scope_fixture)$$, '42501', 'Use the lifecycle writer', 'raw service timestamp refused');
SELECT throws_ok($$SELECT public.set_incident_investigation_v1(org, incident, rev, decision, TRUE) FROM incident_state$$,
  '55000', 'Missing final supervisor decision', 'reporter metadata cannot authorize closure');
RESET ROLE;
INSERT INTO public.fieldops_supervisor_decisions(organization_id, resource_type, resource_id, action, decision_log_id)
  SELECT org, 'fieldops_incident', incident, 'clarify', decision FROM scope_fixture;
SELECT throws_ok($$SELECT public.set_incident_investigation_v1(org, incident, rev, decision, TRUE) FROM incident_state$$,
  '55000', 'Missing final supervisor decision', 'clarification is not final');
UPDATE public.fieldops_supervisor_decisions SET action = 'reject' WHERE resource_id = (SELECT incident FROM scope_fixture);
SET LOCAL ROLE service_role;
SELECT ok((SELECT closed IS NULL FROM incident_state), 'final queue decision alone does not close the investigation');
SELECT throws_ok($$SELECT public.set_incident_investigation_v1(other_org, incident, rev, decision, TRUE) FROM incident_state$$,
  '42501', 'Incident outside scope or stale', 'incident tenant mismatch denied');
SELECT throws_ok($$SELECT public.set_incident_investigation_v1(org, incident, rev, gen_random_uuid(), TRUE) FROM incident_state$$,
  '55000', 'Missing final supervisor decision', 'unrelated decision ID rejected');
RESET ROLE;
ALTER TABLE public.fieldops_v2_incidents DISABLE TRIGGER refresh_retention_revision;
SET LOCAL ROLE service_role;
UPDATE public.fieldops_v2_incidents SET retention_revision = NULL, retention_closed_at = '2001-01-01Z'
  WHERE id = (SELECT incident FROM scope_fixture);
RESET ROLE;
ALTER TABLE public.fieldops_v2_incidents ENABLE TRIGGER refresh_retention_revision;
UPDATE public.retention_policy_rules SET enabled = TRUE WHERE rule_key = 'field_incidents';
SELECT is(public.retention_delete_batch_v1('field_incidents', 1, '2003-01-01Z'), 0,
  'unconfirmed legacy timestamp remains ineligible even with final supervisor review');
SET LOCAL ROLE service_role;
SELECT public.set_incident_investigation_v1(org, incident, rev, decision, TRUE) FROM incident_state;
RESET ROLE;
SELECT ok((SELECT i.retention_confirmed AND i.investigation_decision_id = f.decision
  AND i.retention_closed_at > '2001-01-01Z' AND i.retention_revision IS NOT NULL
  FROM public.fieldops_v2_incidents i JOIN scope_fixture f ON i.id = f.incident),
  'fresh investigation closure binds the exact decision and replaces the legacy clock');
CREATE TEMP TABLE confirmed_incident AS SELECT * FROM incident_state;
SELECT public.set_incident_investigation_v1(org, incident, rev, decision, TRUE) FROM incident_state;
SELECT is((SELECT rev FROM incident_state), (SELECT rev FROM confirmed_incident), 'unchanged confirmed decision is idempotent');
UPDATE public.fieldops_supervisor_decisions SET decision_log_id = gen_random_uuid()
  WHERE resource_id = (SELECT incident FROM scope_fixture);
SELECT ok((SELECT closed IS NULL FROM incident_state), 'replacing the confirmed decision reopens the upgraded incident');
UPDATE public.fieldops_supervisor_decisions SET decision_log_id = (SELECT decision FROM scope_fixture)
  WHERE resource_id = (SELECT incident FROM scope_fixture);
SET LOCAL ROLE service_role;
SELECT public.set_incident_investigation_v1(org, incident, rev, decision, TRUE) FROM incident_state;
SELECT ok((SELECT closed IS NOT NULL FROM incident_state), 'investigation can close after final review');
SELECT public.set_incident_investigation_v1(org, incident, rev, NULL, FALSE) FROM incident_state;
SELECT ok((SELECT closed IS NULL FROM incident_state), 'investigation can reopen');
SELECT public.set_incident_investigation_v1(org, incident, rev, decision, TRUE) FROM incident_state;
RESET ROLE;
UPDATE public.fieldops_supervisor_decisions SET action = 'clarify' WHERE resource_id = (SELECT incident FROM scope_fixture);
SELECT ok((SELECT closed IS NULL FROM incident_state), 'withdrawn final decision reopens investigation');

SELECT * FROM finish();
ROLLBACK;
