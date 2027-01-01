-- Work that waited longer than an integer number of milliseconds can hold (24.8 days) still finishes and stays readable.
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(15);

SELECT set_config('masarx.workflow_engine', '1', true);

SELECT gen_random_uuid() AS owner_org, gen_random_uuid() AS owner_provider \gset
INSERT INTO public.organizations (id, name, slug)
VALUES (:'owner_org', 'Outbound duration fixture', 'outbound-duration-' || :'owner_org')
ON CONFLICT (id) DO NOTHING;
INSERT INTO public.providers (id, organization_id, name, provider_type)
VALUES (:'owner_provider', :'owner_org', 'Outbound duration provider', 'http')
ON CONFLICT (id) DO NOTHING;

-- Each insert leaves its step in these settings, and the next call would join it. Clear them so every call gets its own.
CREATE FUNCTION pg_temp.record_call(p_provider uuid, p_id uuid, p_status text, p_created timestamptz, p_completed timestamptz) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('app.workflow_run_id', '', true), set_config('app.workflow_run_step_id', '', true);
  INSERT INTO public.outbound_calls(id, call_type, target_type, target_id, method, url, status, created_at, completed_at)
    VALUES (p_id, 'provider_api', 'provider', p_provider, 'POST', 'https://example.test/span', p_status, p_created, p_completed);
END;
$$;

-- An outbound call without a workflow step gets one; its span is limited to 0..2147483647 ms.
CREATE TEMP TABLE spans(label text PRIMARY KEY, id uuid DEFAULT gen_random_uuid(), created_at timestamptz, completed_at timestamptz, expected integer);
INSERT INTO spans(label, created_at, completed_at, expected) VALUES
  ('30 days', now() - interval '30 days', now(), 2147483647),
  ('completed 91 days before it was recorded', now(), now() - interval '91 days', 0),
  ('1.5 seconds', now() - interval '1.5 seconds', now(), 1500);
SELECT lives_ok(format('SELECT pg_temp.record_call(%L, %L, ''completed'', %L, %L)', :'owner_provider', id, created_at, completed_at),
  'an outbound call is recorded: ' || label) FROM spans ORDER BY label;
SELECT is((SELECT s.duration_ms FROM public.outbound_calls o JOIN public.workflow_run_steps s ON s.id = o.workflow_run_step_id WHERE o.id = spans.id),
  expected, 'its step duration: ' || label) FROM spans ORDER BY label;
SELECT is((SELECT d.duration_ms FROM public.outbound_calls o JOIN public.workflow_run_steps s ON s.id = o.workflow_run_step_id
    JOIN public.v_workflow_run_directory d ON d.id = s.workflow_run_id WHERE o.id = spans.id),
  expected, 'the workflow run list shows it: ' || label) FROM spans ORDER BY label;

-- A call that waited 30 days is answered now.
CREATE TEMP TABLE waits(path text PRIMARY KEY, id uuid DEFAULT gen_random_uuid());
INSERT INTO waits(path) VALUES ('finalize_outbound_workflow_step_v1'), ('store_response');
SELECT pg_temp.record_call(:'owner_provider', id, 'pending_edge', now() - interval '30 days', NULL) FROM waits;
UPDATE public.outbound_calls SET status = 'completed', response_status_code = 200, completed_at = now()
  WHERE id = (SELECT id FROM waits WHERE path = 'finalize_outbound_workflow_step_v1');

SELECT lives_ok(format('SELECT public.finalize_outbound_workflow_step_v1(%L)', id), 'the step of a long wait can be finished')
  FROM waits WHERE path = 'finalize_outbound_workflow_step_v1';
SELECT lives_ok(format('SELECT public.store_response(%L, %L, 200)', id, '{"ok":true}'), 'the answer of a long wait can be stored')
  FROM waits WHERE path = 'store_response';
SELECT is((SELECT s.step_status || ' ' || s.duration_ms FROM public.outbound_calls o
    JOIN public.workflow_run_steps s ON s.id = o.workflow_run_step_id WHERE o.id = waits.id),
  'completed 2147483647', path || ' completes the step with the longest duration') FROM waits ORDER BY path;

SELECT ok(NOT has_function_privilege('anon', 'public.finalize_outbound_workflow_step_v1(uuid,text)', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'public.finalize_outbound_workflow_step_v1(uuid,text)', 'EXECUTE'),
  'only the service can finish an outbound workflow step');
SELECT ok((SELECT reloptions @> ARRAY['security_invoker=true'] FROM pg_class WHERE oid = 'public.v_workflow_run_directory'::regclass),
  'the workflow run list still applies the row rules of its reader');

SELECT * FROM finish();
ROLLBACK;
