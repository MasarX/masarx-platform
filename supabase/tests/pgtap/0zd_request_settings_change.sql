-- Test Suite: request_settings_change_v1 (settings_versions + domain_events)
SET search_path TO public, pgtap, extensions, pg_temp;
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(16);

CREATE FUNCTION pg_temp.settings_request_tap() RETURNS SETOF TEXT LANGUAGE plpgsql AS $$
DECLARE
  v_org UUID := gen_random_uuid();
  v_user UUID := gen_random_uuid();
  v_client UUID := gen_random_uuid();
  v_sender UUID := gen_random_uuid();
  v_sv UUID;
  v_event UUID;
  v_retry text;
BEGIN
  EXECUTE 'SET LOCAL ROLE postgres';

  PERFORM set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);

  INSERT INTO organizations (id, name, slug)
  VALUES (v_org, 'Settings Request Org', 'settings-request-org-' || left(v_org::text, 8));

  PERFORM set_config('app.organization_onboarding_source', '', true);

  INSERT INTO clients (id, organization_id, name, slug, status)
  VALUES (
    v_client,
    v_org,
    'Settings Request Client',
    'settings-request-client-' || left(v_client::text, 8),
    'active'
  );

  INSERT INTO senders (id, client_id, name, brand_name, auto_provisioned, status)
  VALUES (
    v_sender,
    v_client,
    'Settings Request Sender',
    'Settings Request Sender',
    TRUE,
    'active'
  );

  PERFORM bootstrap_tenant_onboarding_v1(
    v_org,
    'pgtap:request-settings-change-fixture-bootstrap'
  );

  INSERT INTO users (id, organization_id, email, full_name, access_scope_type, access_scope_id)
  VALUES (
    v_user,
    v_org,
    'settings-request-' || left(v_user::text, 8) || '@example.com',
    'Settings Request User',
    'tenant',
    NULL
  );

  EXECUTE 'SET CONSTRAINTS ALL IMMEDIATE';

  RETURN NEXT is(
    COALESCE(public.resolve_domain_event_policy(
      '00000000-0000-0000-0000-000000000000'::uuid,
      'settings_change.requested'
    )->>'workflow_template_id', ''),
    '99990000-0000-0000-0000-000000560020',
    'global domain_event_policy maps settings_change.requested to settings approval workflow'
  );

  PERFORM public.upsert_tenant_domain_event_policy(
    v_org,
    jsonb_build_object(
      'settings_change.requested',
      jsonb_build_object('workflow_template_id', '99990000-0000-0000-0000-000000560020')
    )
  );

  INSERT INTO public.system_work_noisy_neighbor_policy
    (scope_type, scope_id, queue_key, max_inflight, max_per_minute) VALUES ('tenant', v_org, 'requests', 1, 1);
  PERFORM set_config('request.jwt.claim.sub', v_user::text, true);
  v_retry := format($retry$SELECT * FROM public.request_settings_change_v1('domain_event_policy', 'tenant', %L,
    jsonb_build_object('events', jsonb_build_object('integration.paused',
      jsonb_build_object('workflow_template_id', gen_random_uuid()))), 'refused by pause')$retry$, v_org);
  UPDATE public.system_work_worker_state SET paused = true WHERE worker_name = 'domain_events_worker';
  RETURN NEXT throws_ok(v_retry, 'PT429', 'system_work_requests_busy', 'worker pause blocks inline approval');
  UPDATE public.system_work_worker_state SET paused = false WHERE worker_name = 'domain_events_worker';
  UPDATE public.organizations SET billing_status = 'suspended' WHERE id = v_org;
  -- A suspended principal cannot reach the RPC. Exercise the insert trigger as the service.
  RETURN NEXT throws_ok(format($paused$INSERT INTO public.domain_events
      (organization_id, event_type, resource_type, resource_id)
    SELECT scope_id, 'settings_change.requested', 'settings_version', settings_version_id
      FROM public.settings WHERE category = 'domain_event_policy' AND scope_type = 'tenant' AND scope_id = %L$paused$,
    v_org), 'PT429', 'system_work_requests_busy', 'tenant pause blocks inline approval');
  UPDATE public.organizations SET billing_status = 'active' WHERE id = v_org;
  RETURN NEXT is((SELECT count(*)::int FROM public.settings_versions WHERE scope_id = v_org
    AND change_reason = 'refused by pause'), 0, 'a pause leaves no partial request');
  RETURN NEXT is(public.system_work_capacity_v1('requests', v_org, 0, 1), 1, 'pause leaves the first minute credit');
  EXECUTE 'SET LOCAL ROLE authenticated';

  SELECT settings_version_id, domain_event_id
    INTO v_sv, v_event
    FROM public.request_settings_change_v1(
      p_category := 'domain_event_policy',
      p_scope_type := 'tenant',
      p_scope_id := v_org,
      p_value := jsonb_build_object('events', jsonb_build_object('integration.settings_request', jsonb_build_object('workflow_template_id', gen_random_uuid()))),
      p_change_reason := 'integration test request',
      p_effective_from := now()
    );

  RETURN NEXT ok(v_sv IS NOT NULL, 'request_settings_change_v1 returns settings_version_id');
  RETURN NEXT ok(v_event IS NOT NULL, 'request_settings_change_v1 returns domain_event_id');

  EXECUTE 'RESET ROLE';
  EXECUTE 'SET LOCAL ROLE postgres';

  RETURN NEXT is(
    (SELECT COUNT(*)::INT FROM public.settings_versions WHERE id = v_sv),
    1,
    'settings_versions row inserted'
  );

  RETURN NEXT ok(
    (SELECT approved_at IS NULL AND requested_by = v_user FROM public.settings_versions WHERE id = v_sv LIMIT 1),
    'settings_versions starts unapproved and requested_by is captured'
  );

  RETURN NEXT is(
    (SELECT COUNT(*)::INT FROM public.domain_events
      WHERE id = v_event AND event_type = 'settings_change.requested'
        AND resource_type = 'settings_version' AND resource_id = v_sv
        AND status = 'processing' AND workflow_run_id IS NOT NULL),
    1,
    'settings_change.requested starts the inline approval workflow'
  );
  RETURN NEXT is(public.system_work_capacity_v1('requests', v_org, 0, 1), 0,
    'inline approval spent the shared request minute');
  INSERT INTO public.domain_events (organization_id, event_type, resource_type, resource_id)
    VALUES (v_org, 'settings_change.requested', 'settings_version', v_sv);
  RETURN NEXT is((SELECT count(*)::int FROM public.domain_events d JOIN public.domain_events first_event
      ON first_event.id = v_event AND first_event.workflow_run_id = d.workflow_run_id
      WHERE d.resource_id = v_sv AND d.status = 'skipped'), 1,
    'a duplicate still resolves the original run when the budget is exhausted');

  UPDATE public.system_work_noisy_neighbor_policy SET max_inflight = 2 WHERE scope_id = v_org AND queue_key = 'requests';
  RETURN NEXT throws_ok(format(
    $request$SELECT * FROM public.request_settings_change_v1('domain_event_policy', 'tenant', %L,
      jsonb_build_object('events', jsonb_build_object('integration.busy',
        jsonb_build_object('workflow_template_id', gen_random_uuid()))), 'refused by minute')$request$, v_org),
    'PT429', 'system_work_requests_busy', 'minute exhaustion is retryable');
  UPDATE public.system_work_noisy_neighbor_policy SET max_inflight = 1, max_per_minute = 2
    WHERE scope_id = v_org AND queue_key = 'requests';
  RETURN NEXT throws_ok(format(
    $request$SELECT * FROM public.request_settings_change_v1('domain_event_policy', 'tenant', %L,
      jsonb_build_object('events', jsonb_build_object('integration.busy',
        jsonb_build_object('workflow_template_id', gen_random_uuid()))), 'refused by concurrency')$request$, v_org),
    'PT429', 'system_work_requests_busy', 'an active approval also blocks dispatch with minute credit left');
  RETURN NEXT is((SELECT count(*)::int FROM public.settings_versions WHERE scope_id = v_org
      AND change_reason IN ('refused by minute', 'refused by concurrency')), 0, 'neither refusal leaves a settings version');
  RETURN NEXT is((SELECT count(*)::int FROM public.domain_events WHERE organization_id = v_org
      AND event_type = 'settings_change.requested' AND resource_id <> v_sv), 0, 'neither refusal leaves an orphan event');
END $$;
SELECT * FROM pg_temp.settings_request_tap();

SELECT * FROM finish();
ROLLBACK;

