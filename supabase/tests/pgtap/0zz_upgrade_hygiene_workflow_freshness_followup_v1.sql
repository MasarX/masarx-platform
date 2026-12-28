-- pgTAP regression coverage for workflow freshness follow-up repairs.
-- The legacy outbound bridge must pin the live wrapper version, while an actual
-- template version/checksum change must remain fail-closed.
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(8);

DO $fixture$
DECLARE
  v_template uuid := gen_random_uuid();
  v_step uuid := gen_random_uuid();
  v_run uuid := gen_random_uuid();
BEGIN
  INSERT INTO public.workflow_templates (id, name, version, status, scope_type, steps_checksum)
  VALUES (v_template, 'freshness-follow-up-' || v_template, 1, 'active', 'global', NULL);
  INSERT INTO public.workflow_template_steps (
    id, workflow_template_id, sequence_order, operation_name, transition_condition,
    handler_key, handler_version, enabled
  ) VALUES (
    v_step, v_template, 1, 'workflow_binding_noop', 'always',
    'workflow_binding_noop', 'v1', TRUE
  );

  PERFORM set_config('test.upgrade_hygiene_run_id', v_run::text, true);
  PERFORM set_config('app.workflow_run_id', v_run::text, true);
  INSERT INTO public.workflow_runs (
    id, workflow_template_id, workflow_template_version, entry_point,
    workflow_status, context
  ) VALUES (
    v_run, v_template,
    (SELECT version FROM public.workflow_templates WHERE id = v_template),
    'pgtap', 'pending', '{}'::jsonb
  );

  INSERT INTO public.workflow_run_steps (
    id, workflow_run_id, workflow_template_step_id, sequence_order,
    step_status, operation_name, handler_key, handler_version, max_retries
  ) VALUES (
    gen_random_uuid(), v_run, v_step, 1,
    'pending', 'workflow_binding_noop', 'workflow_binding_noop', 'v1', 1
  );
END;
$fixture$;

SELECT ok(
  (SELECT workflow_template_steps_checksum IS NOT NULL FROM public.workflow_runs
    WHERE id = current_setting('test.upgrade_hygiene_run_id')::uuid),
  'new workflow runs pin a non-null template checksum'
);
SELECT ok(
  NOT public.workflow_run_template_is_stale_v1((SELECT wr FROM public.workflow_runs wr WHERE wr.id = current_setting('test.upgrade_hygiene_run_id')::uuid)),
  'a run created against the current template is fresh'
);
SELECT lives_ok(
  $$UPDATE public.workflow_run_steps SET step_status = 'in_progress'
    WHERE workflow_run_id = current_setting('test.upgrade_hygiene_run_id')::uuid$$,
  'a fresh run advances without a false-positive stale rejection'
);
SELECT ok(
  NOT EXISTS (
    SELECT 1 FROM public.workflow_run_steps
     WHERE workflow_run_id = current_setting('test.upgrade_hygiene_run_id')::uuid
       AND step_status <> 'pending'
       AND NULLIF(btrim(handler_key), '') IS NULL
  ),
  'materialized active steps retain a handler key'
);

DO $runtime_expansion$
DECLARE
  v_run UUID := current_setting('test.upgrade_hygiene_run_id')::UUID;
  v_template UUID;
  v_before TEXT;
BEGIN
  SELECT workflow_template_id, workflow_template_steps_checksum
    INTO v_template, v_before FROM public.workflow_runs WHERE id = v_run;
  PERFORM set_config('app.workflow_run_id', v_run::TEXT, TRUE);
  INSERT INTO public.workflow_template_steps (
    id, workflow_template_id, sequence_order, operation_name, transition_condition,
    handler_key, handler_version, enabled
  ) VALUES (
    gen_random_uuid(), v_template, 2, 'runtime_step', 'always',
    'workflow_binding_noop', 'v1', TRUE
  );
  IF (SELECT workflow_template_steps_checksum FROM public.workflow_runs WHERE id = v_run)
       IS DISTINCT FROM v_before THEN
    RAISE EXCEPTION 'runtime step expansion changed the pinned template checksum';
  END IF;
END;
$runtime_expansion$;
SELECT ok(
  NOT public.workflow_run_template_is_stale_v1((SELECT wr FROM public.workflow_runs wr
    WHERE wr.id = current_setting('test.upgrade_hygiene_run_id')::UUID)),
  'a validated runtime step expansion keeps the active run fresh'
);

UPDATE public.workflow_templates
   SET version = version + 1,
       steps_checksum = md5('freshness-follow-up-mutated')
 WHERE id = (SELECT workflow_template_id FROM public.workflow_runs WHERE id = current_setting('test.upgrade_hygiene_run_id')::uuid);
SELECT ok(
  public.workflow_run_template_is_stale_v1((SELECT wr FROM public.workflow_runs wr WHERE wr.id = current_setting('test.upgrade_hygiene_run_id')::uuid)),
  'a changed template is still detected as stale'
);
SELECT throws_like(
  $$UPDATE public.workflow_run_steps SET step_status = 'completed'
      WHERE workflow_run_id = current_setting('test.upgrade_hygiene_run_id')::uuid$$,
  '40001', format('workflow_run_stale: template changed after run %s was created',
    current_setting('test.upgrade_hygiene_run_id')) || '%',
  'advancing a stale run remains fail-closed'
);

DO $wrapper$
DECLARE
  v_call uuid := gen_random_uuid();
  v_run uuid;
  v_template_version integer;
BEGIN
  PERFORM set_config('app.workflow_run_id', '', true);
  PERFORM set_config('app.workflow_run_step_id', '', true);
  INSERT INTO public.outbound_calls (
    id, call_type, target_type, target_id, method, url, status, context
  ) VALUES (
    v_call, 'provider_api', 'provider', gen_random_uuid(), 'POST',
    'https://example.test/freshness-follow-up', 'pending',
    jsonb_build_object('organization_id', gen_random_uuid())
  );
  SELECT s.workflow_run_id INTO v_run
    FROM public.outbound_calls o
    JOIN public.workflow_run_steps s ON s.id = o.workflow_run_step_id
   WHERE o.id = v_call;
  SELECT version INTO v_template_version
    FROM public.workflow_templates
   WHERE id = '99990000-0000-0000-0000-000000350000';
  IF v_run IS NULL THEN
    RAISE EXCEPTION 'wrapper did not create a workflow run';
  END IF;
  IF (SELECT workflow_template_version FROM public.workflow_runs WHERE id = v_run) IS DISTINCT FROM v_template_version THEN
    RAISE EXCEPTION 'wrapper run did not pin current template version';
  END IF;
  IF public.workflow_run_template_is_stale_v1((SELECT wr FROM public.workflow_runs wr WHERE wr.id = v_run)) THEN
    RAISE EXCEPTION 'wrapper run is falsely stale';
  END IF;
  IF (SELECT handler_key FROM public.workflow_run_steps WHERE workflow_run_id = v_run) IS DISTINCT FROM 'outbound_http' THEN
    RAISE EXCEPTION 'wrapper step handler_key is not outbound_http';
  END IF;
END;
$wrapper$;
SELECT ok(TRUE, 'legacy outbound wrapper pins its current version and handler key');

SELECT * FROM finish();
ROLLBACK;
