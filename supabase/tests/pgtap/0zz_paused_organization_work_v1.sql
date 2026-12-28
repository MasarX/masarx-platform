-- An organization without access gets no background work, and gets it back when it is reactivated.
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
SELECT no_plan();

CREATE FUNCTION pg_temp.test_paused_work() RETURNS SETOF text LANGUAGE plpgsql AS $test$
DECLARE
  paused uuid := gen_random_uuid();
  working uuid := gen_random_uuid();
  org uuid;
  template uuid;
  follow_up uuid;
  template_step uuid;
  client uuid;
  run uuid;
  step uuid;
  trigger_id uuid;
  picked text;
  round text;
BEGIN
  PERFORM set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);
  INSERT INTO public.organizations (id, name, slug) VALUES (paused, 'Paused', 'pw-' || paused), (working, 'Working', 'pw-' || working);
  PERFORM set_config('app.organization_onboarding_source', '', true);
  RETURN NEXT ok(COALESCE(paused::text = ANY (public.paused_organization_ids_v1()), FALSE) IS FALSE, 'an active organization is not paused');

  CREATE TEMP TABLE work (org uuid, kind text, id uuid);
  FOREACH org IN ARRAY ARRAY[paused, working] LOOP
    template := gen_random_uuid(); follow_up := gen_random_uuid(); template_step := gen_random_uuid(); client := gen_random_uuid(); run := gen_random_uuid(); step := gen_random_uuid(); trigger_id := gen_random_uuid();
    INSERT INTO public.clients (id, organization_id, name, slug, status) VALUES (client, org, 'Client', 'pw-' || client, 'active');
    INSERT INTO public.workflow_templates (id, name, description, version, status, scope_type, scope_id, notes)
    VALUES (template, 'pw-' || template, 'Pause test', 1, 'active', 'tenant', org, 'Pause test'),
      (follow_up, 'pw-' || follow_up, 'Pause test follow-up', 1, 'active', 'tenant', org, 'Pause test');
    -- A step of a fixed type: what the run does must not depend on which seeded step comes first.
    INSERT INTO public.workflow_template_steps (id, workflow_template_id, sequence_order, operation_name, transition_condition, handler_key, handler_version)
    VALUES (template_step, template, 1, 'pause_test', 'success', 'outbound_http', 'v1');
    INSERT INTO public.workflow_schedule_triggers (id, organization_id, scope_type, scope_id, workflow_template_id, schedule, next_run_at)
    VALUES (gen_random_uuid(), org, 'tenant', org, template, '{"type": "interval", "interval_seconds": 60}', now() - interval '1 minute');
    INSERT INTO work SELECT org, 'schedule', s.id FROM public.workflow_schedule_triggers s WHERE s.organization_id = org;
    -- Only who gets picked is under test, not the flows that write these rows.
    SET LOCAL session_replication_role = replica;
    INSERT INTO public.workflow_runs (id, workflow_template_id, workflow_template_version, entry_point, workflow_status, context)
    VALUES (run, template, 1, 'manual', 'pending', CASE WHEN org = paused THEN '{}'::jsonb ELSE jsonb_build_object('organization_id', org) END);
    INSERT INTO public.workflow_run_steps (id, workflow_run_id, workflow_template_step_id, sequence_order, step_status, operation_name, max_retries, run_at, handler_key, handler_version)
    VALUES (step, run, template_step, 1, 'pending', 'pause_test', 3, now() - interval '1 minute', 'outbound_http', 'v1');
    INSERT INTO public.workflow_run_triggers (id, organization_id, scope_type, scope_id, source_workflow_template_id, target_workflow_template_id)
    VALUES (trigger_id, org, 'tenant', org, template, follow_up);
    INSERT INTO public.workflow_trigger_fires (organization_id, workflow_run_trigger_id, source_workflow_run_id) VALUES (org, trigger_id, run);
    INSERT INTO public.domain_events (organization_id, event_type, status) VALUES (org, 'pause_test', 'pending');
    INSERT INTO public.outbound_calls (call_type, target_type, target_id, method, url, status, priority, workflow_run_step_id, scheduled_at, context)
    VALUES ('api', 'provider', gen_random_uuid(), 'POST', 'https://example.test/pause', 'pending', 1000, step, now() - interval '1 minute', '{}');
    SET LOCAL session_replication_role = origin;
    INSERT INTO work VALUES (org, 'run', run), (org, 'step', step);
    INSERT INTO work SELECT org, 'fire', f.id FROM public.workflow_trigger_fires f WHERE f.organization_id = org
      UNION ALL SELECT org, 'event', e.id FROM public.domain_events e WHERE e.organization_id = org AND e.event_type = 'pause_test'
      UNION ALL SELECT org, 'call', c.id FROM public.outbound_calls c WHERE c.workflow_run_step_id = step;
  END LOOP;

  RETURN NEXT is(public.workflow_run_organization_v1('{}', (SELECT workflow_template_id FROM public.workflow_schedule_triggers WHERE organization_id = paused)),
    paused::text, 'a run that names no organization belongs to the owner of its workflow');
  RETURN NEXT is(public.workflow_run_organization_v1(jsonb_build_object('payload', jsonb_build_object('organization_id', upper(working::text))), NULL),
    working::text, 'one started by a payload belongs to the organization in it');

  INSERT INTO public.organization_lifecycle (organization_id, status, reason) VALUES (paused, 'suspended', 'Test');
  RETURN NEXT ok(paused::text = ANY (public.paused_organization_ids_v1()) AND NOT working::text = ANY (public.paused_organization_ids_v1()),
    'only the suspended organization is paused');
  RETURN NEXT is(public.progress_workflow_run((SELECT id FROM work WHERE work.org = paused AND kind = 'run')) ->> 'reason', 'organization_paused',
    'its run takes no new step, also when asked directly');

  FOREACH round IN ARRAY ARRAY['suspended', 'reactivated'] LOOP
    IF round = 'reactivated' THEN
      UPDATE public.organization_lifecycle SET status = 'active' WHERE organization_id = paused;
      RETURN NEXT ok(public.paused_organization_ids_v1() IS NULL OR NOT paused::text = ANY (public.paused_organization_ids_v1()), 'reactivating ends the pause');
    END IF;
    -- Each worker waits a while between two turns.
    UPDATE public.cron_config SET last_run_at = NULL, enabled = TRUE;
    PERFORM public.run_workflow_schedule_triggers_worker();
    RETURN NEXT is((SELECT s.last_run_at IS NOT NULL OR s.last_error_at IS NOT NULL FROM public.workflow_schedule_triggers s JOIN work w USING (id) WHERE w.org = paused),
      round = 'reactivated', round || ': schedules');
    FOR picked IN SELECT id FROM public.claim_pending_edge_job_ids_v1(50) AS c(id) LOOP
      INSERT INTO work VALUES (NULL, round, picked::uuid);
    END LOOP;
    INSERT INTO work SELECT NULL, round, j.job_id FROM public.claim_pending_jobs(50) j;
    RETURN NEXT is(EXISTS (SELECT 1 FROM work c JOIN work w ON w.id = c.id AND w.kind = 'call' WHERE c.kind = round AND w.org = paused),
      round = 'reactivated', round || ': outgoing calls');
    IF round = 'suspended' THEN
      RETURN NEXT ok(EXISTS (SELECT 1 FROM work c JOIN work w ON w.id = c.id AND w.kind = 'call' WHERE c.kind = round AND w.org = working),
        'while others send theirs');
      RETURN NEXT ok((SELECT s.last_run_at IS NOT NULL OR s.last_error_at IS NOT NULL FROM public.workflow_schedule_triggers s JOIN work w USING (id) WHERE w.org = working),
        'and run their schedules');
    END IF;
    PERFORM public.run_domain_events_worker();
    RETURN NEXT is((SELECT e.status <> 'pending' OR e.retry_count > 0 FROM public.domain_events e JOIN work w USING (id) WHERE w.org = paused), round = 'reactivated', round || ': events');
    PERFORM public.run_workflow_run_triggers_worker();
    RETURN NEXT is((SELECT f.fire_status <> 'pending' FROM public.workflow_trigger_fires f JOIN work w USING (id) WHERE w.org = paused), round = 'reactivated', round || ': follow-up workflows');
    RETURN NEXT is(public.run_workflow_engine_worker_step_v1((SELECT id FROM work WHERE work.org = paused AND kind = 'run')) ->> 'status' <> 'idle',
      round = 'reactivated', round || ': runs already started');
    IF round = 'suspended' THEN
      RETURN NEXT isnt(public.run_workflow_engine_worker_step_v1((SELECT id FROM work WHERE work.org = working AND kind = 'run')) ->> 'status', 'idle', 'while the run of another organization goes on');
    END IF;
  END LOOP;

  UPDATE public.organizations SET billing_status = 'suspended' WHERE id = working;
  RETURN NEXT ok(working::text = ANY (public.paused_organization_ids_v1()), 'a billing suspension pauses work too');
END;
$test$;

SELECT * FROM pg_temp.test_paused_work();
SELECT * FROM finish();
ROLLBACK;
