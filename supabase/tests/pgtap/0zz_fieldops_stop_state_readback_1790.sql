BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL TIME ZONE 'UTC';
SELECT no_plan();

CREATE FUNCTION pg_temp.fieldops_stop_state_matrix() RETURNS SETOF TEXT
LANGUAGE plpgsql AS $test$
DECLARE
  org UUID := gen_random_uuid();
  other_org UUID := gen_random_uuid();
  client UUID := gen_random_uuid();
  branch UUID := gen_random_uuid();
  driver UUID := gen_random_uuid();
  other_driver UUID := gen_random_uuid();
  foreign_driver UUID := gen_random_uuid();
  dispatcher UUID := gen_random_uuid();
  supervisor UUID := gen_random_uuid();
  loader UUID := gen_random_uuid();
  read_dispatcher UUID := gen_random_uuid();
  read_supervisor UUID := gen_random_uuid();
  read_loader UUID := gen_random_uuid();
  inactive_dispatcher UUID := gen_random_uuid();
  run UUID := gen_random_uuid();
  skipped_run UUID := gen_random_uuid();
  shipment UUID;
  stop UUID;
  box UUID;
  sibling UUID;
  tracking TEXT;
  recorded_at CONSTANT TIMESTAMPTZ := '2026-11-20 10:30:00+00';
  recorded_text CONSTANT TEXT := '2026-11-20T10:30:00+00:00';
  scan_at TIMESTAMPTZ := now();
  seq INT := 0;
  policy JSONB;
  policy_schema INT;
  fixture RECORD;
  actor RECORD;
  detail JSONB;
  console_row JSONB;
  actor_tasks JSONB;
  cases JSONB := '[]';
BEGIN
  INSERT INTO public.organizations (id, name, slug)
  SELECT id, 'Stop state fixture', 'pgt-closeout-' || id FROM unnest(ARRAY[org, other_org]) AS o(id);
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type)
  SELECT id, tenant, id || '@example.test', 'Stop fixture', user_type, 'active', 'tenant'
  FROM (VALUES (driver, org, 'fieldops_money_driver'), (other_driver, org, 'driver'),
    (foreign_driver, other_org, 'driver'), (dispatcher, org, 'ops_admin'), (supervisor, org, 'driver'),
    (loader, org, 'driver'), (read_dispatcher, org, 'driver'), (read_supervisor, org, 'driver'),
    (read_loader, org, 'driver'), (inactive_dispatcher, org, 'driver')) a(id, tenant, user_type);
  INSERT INTO public.clients (id, organization_id, name, slug, status)
  VALUES (client, org, 'Fixture client', 'pgt-closeout-' || client, 'active');
  INSERT INTO public.branches (id, organization_id, name, code, timezone)
  VALUES (branch, org, 'Fixture branch', 'pgt-' || left(branch::text, 8), 'UTC');
  PERFORM public.provision_rbac_roles_from_templates_v1(org, ARRAY['driver', 'supervisor'], driver);
  INSERT INTO public.rbac_roles (organization_id, key, name) VALUES
    (org, 'dispatcher', 'Dispatcher'), (org, 'loader', 'Loader');
  INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id)
  SELECT org, a.id, r.id
  FROM (VALUES (driver, 'driver'), (other_driver, 'driver'), (dispatcher, 'dispatcher'),
    (supervisor, 'supervisor'), (loader, 'loader'), (read_dispatcher, 'dispatcher'),
    (read_supervisor, 'supervisor'), (read_loader, 'loader'), (inactive_dispatcher, 'dispatcher')) a(id, role_key)
  JOIN public.rbac_roles r ON r.organization_id = org AND r.key = a.role_key;
  INSERT INTO public.mobile_v2_active_role (user_id, organization_id, role_key) VALUES
    (dispatcher, org, 'dispatcher'), (supervisor, org, 'supervisor'), (loader, org, 'loader'),
    (read_dispatcher, org, 'dispatcher'), (read_supervisor, org, 'supervisor'), (read_loader, org, 'loader');
  policy := public.resolve_settings_merged('access_control_policy', 'tenant', org);
  SELECT version INTO STRICT policy_schema FROM public.schema_registry
  WHERE category = 'access_control_policy' AND is_active ORDER BY version DESC LIMIT 1;
  SELECT jsonb_set(jsonb_set(policy, '{roles}', policy->'roles' || jsonb_agg(DISTINCT jsonb_build_object(
    'key', role_key, 'label', role_key, 'capability_keys', '["routes.read"]'::jsonb || extras::jsonb))),
    '{assignments,user_id}', COALESCE(policy #> '{assignments,user_id}', '{}') ||
      jsonb_object_agg(id::text, jsonb_build_array(role_key))) INTO policy
  FROM (VALUES
    (dispatcher, 'closeout_dispatcher', '["routes.write","shipments.read","tasks.complete"]'),
    (supervisor, 'closeout_supervisor', '["routes.write","shipments.read","tasks.read","tasks.complete"]'),
    (loader, 'closeout_loader', '["routes.write","shipments.read","tasks.read","hold.write"]'),
    (read_dispatcher, 'closeout_route_reader', '[]'), (read_supervisor, 'closeout_route_reader', '[]'),
    (read_loader, 'closeout_route_reader', '[]')
  ) a(id, role_key, extras);
  PERFORM public.upsert_settings_value_v1('access_control_policy', 'tenant', org, policy, policy_schema, 'Stop closeout fixture');
  INSERT INTO public.route_runs (id, organization_id, branch_id, driver_user_id, status, planned_date, ended_at)
  VALUES (run, org, branch, driver, 'in_progress', scan_at::date, NULL),
    (gen_random_uuid(), org, branch, other_driver, 'in_progress', scan_at::date, NULL),
    (skipped_run, org, branch, driver, 'completed', recorded_at::date, recorded_at);

  FOR fixture IN SELECT * FROM (VALUES
    ('pending', 'open', NULL, NULL, NULL), ('open', 'open', NULL, NULL, NULL),
    ('assigned', 'open', NULL, NULL, NULL), ('in_progress', 'open', NULL, NULL, NULL),
    (NULL, 'open', NULL, NULL, NULL), ('done', 'delivered', 'delivered', NULL, NULL),
    ('failed', 'failed', 'failed', 'recipient_unavailable', NULL), ('partial', 'partial', 'partial', 'partial_delivery', NULL),
    ('held', 'held', NULL, NULL, NULL), ('rto', 'returned', NULL, NULL, NULL),
    ('pending', 'skipped', NULL, NULL, NULL), ('cancelled', 'cancelled', NULL, NULL, NULL),
    ('future_state', 'unknown', NULL, NULL, NULL), (NULL, 'delivered', NULL, 'delivered', 'full'),
    (NULL, 'partial', NULL, 'partial_delivery', 'partial'), (NULL, 'failed', NULL, 'access_restricted', NULL)
  ) f(raw_state, state, outcome, reason_code, completion_kind)
  LOOP
    shipment := gen_random_uuid();
    stop := gen_random_uuid();
    box := gen_random_uuid();
    sibling := gen_random_uuid();
    tracking := 'PGT' || upper(left(shipment::text, 12));
    seq := seq + 1;
    INSERT INTO public.shipments (id, organization_id, client_id, tracking_number, service_type, status, box_count, cod_amount)
    VALUES (shipment, org, client, tracking, 'delivery', 'out_for_delivery', 2, 25);
    INSERT INTO public.route_stops (id, organization_id, route_run_id, client_id, shipment_id, sequence_order, metadata)
    VALUES (stop, org, CASE WHEN fixture.state = 'skipped' THEN skipped_run ELSE run END,
      client, shipment, seq, jsonb_strip_nulls(jsonb_build_object(
      'status', fixture.raw_state, 'parcels', 2,
      'delivery_completion', CASE WHEN fixture.completion_kind IS NOT NULL THEN jsonb_build_object(
        'completion_kind', fixture.completion_kind, 'completed_at', recorded_at, 'status_reason', fixture.reason_code) END,
      'last_proof', CASE WHEN fixture.outcome IS NOT NULL THEN jsonb_build_object(
        'outcome', fixture.outcome, 'submitted_at', recorded_at,
        'evidence', jsonb_build_object(CASE WHEN fixture.outcome = 'partial' THEN 'status_reason' ELSE 'reason_code' END,
          fixture.reason_code, 'exception_notes', 'synthetic note')) END)));
    INSERT INTO public.shipment_boxes (id, shipment_id, organization_id, client_id, box_number, barcode, status, delivered_at)
    VALUES
      (box, shipment, org, client, 1, tracking || ':1',
        CASE WHEN fixture.state IN ('delivered', 'partial') THEN 'delivered' ELSE 'pending' END,
        CASE WHEN fixture.state IN ('delivered', 'partial') THEN recorded_at END),
      (sibling, shipment, org, client, 2, tracking || ':2', 'pending', NULL);
    IF fixture.state = 'skipped' THEN
      UPDATE public.route_runs SET metadata = jsonb_build_object(
        'route_closeout', jsonb_build_object('remaining_stop_ids', jsonb_build_array(stop))) WHERE id = skipped_run;
    ELSIF fixture.state = 'failed' AND fixture.raw_state IS NULL THEN
      INSERT INTO public.shipment_actions (organization_id, client_id, shipment_id, action_type, action_category,
        canonical_status, action_data, timestamp)
      VALUES (org, client, shipment, 'exception', 'exception', 'delivery_failed',
        jsonb_build_object('route_stop_id', stop, 'outcome_reason', fixture.reason_code), recorded_at);
    ELSIF fixture.state = 'held' THEN
      INSERT INTO public.shipment_holds (organization_id, parcel_id, reported_by_user_id, severity_id, status, created_at)
      VALUES (org, box, driver, 'crushed', 'open', recorded_at),
        (other_org, box, foreign_driver, 'wrong_tenant', 'open', recorded_at + INTERVAL '1 second');
    ELSIF fixture.state = 'returned' THEN
      INSERT INTO public.decision_log (organization_id, decision_category, resource_type, resource_id,
        decision_point, decision_outcome, timestamp)
      VALUES (org, 'fieldops_return_received', 'route_stop', stop, 'mark_return_received', 'rto', scan_at);
    ELSIF fixture.raw_state = 'pending' THEN
      INSERT INTO public.shipment_holds (organization_id, parcel_id, reported_by_user_id, severity_id, status, created_at)
      VALUES (org, sibling, driver, 'crushed', 'open', recorded_at);
      PERFORM set_config('request.jwt.claim.sub', driver::text, true);
      PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', driver, 'role', 'authenticated')::text, true);
      INSERT INTO public.scan_events (organization_id, actor_user_id, route_run_id, route_stop_id, branch_id, client_id,
        shipment_id, scan_type, barcode, captured_at, metadata)
      VALUES (org, driver, run, stop, branch, client, shipment, 'stop_parcel', tracking || ':1', scan_at,
        '{"scan_input_mode":"camera"}'),
        (org, driver, run, stop, branch, client, shipment, 'load', tracking || ':1', scan_at, '{}');
    END IF;
    cases := cases || jsonb_build_array(jsonb_build_object(
      'id', stop, 'state', fixture.state, 'reason_code', fixture.reason_code,
      'source', COALESCE(fixture.raw_state, CASE WHEN fixture.state = 'open' THEN 'no recorded status' ELSE 'console' END),
      'closed_at', CASE
        WHEN fixture.outcome IS NOT NULL OR fixture.state = 'skipped'
          OR (fixture.raw_state IS NULL AND fixture.state <> 'open') THEN recorded_text
        WHEN fixture.state = 'returned' THEN to_jsonb(scan_at) #>> '{}'
      END,
      'box', box));
  END LOOP;

  FOR actor IN SELECT * FROM (VALUES
    (driver, 'driver', 'authenticated', 'driver', ARRAY['reschedule_stop', 'flag_damage_hold', 'mark_return_received'], FALSE),
    (dispatcher, 'dispatcher', 'authenticated', 'dispatcher', ARRAY[]::text[], TRUE),
    (supervisor, 'supervisor', 'authenticated', 'supervisor', ARRAY['reschedule_stop'], TRUE),
    (loader, 'loader', 'authenticated', 'loader', ARRAY['flag_damage_hold'], TRUE),
    (read_dispatcher, 'read-only dispatcher', 'authenticated', 'dispatcher', ARRAY[]::text[], FALSE),
    (read_supervisor, 'read-only supervisor', 'authenticated', 'supervisor', ARRAY[]::text[], FALSE),
    (read_loader, 'read-only loader', 'authenticated', 'loader', ARRAY[]::text[], FALSE),
    (inactive_dispatcher, 'dispatcher without active role', 'authenticated', 'dispatcher', NULL, FALSE),
    (other_driver, 'other route', 'authenticated', 'driver', NULL, FALSE),
    (foreign_driver, 'other tenant', 'authenticated', 'driver', NULL, FALSE),
    (NULL::uuid, 'anonymous', 'anon', 'driver', NULL, FALSE)
  ) a(id, label, db_role, active_role, capable_actions, can_read_manifest) LOOP
    PERFORM set_config('request.jwt.claim.sub', COALESCE(actor.id::text, ''), true);
    PERFORM set_config('request.jwt.claim.role', actor.db_role, true);
    PERFORM set_config('request.jwt.claims', jsonb_strip_nulls(jsonb_build_object(
      'sub', actor.id, 'role', actor.db_role,
      'organization_id', CASE WHEN actor.id = foreign_driver THEN other_org WHEN actor.id IS NOT NULL THEN org END,
      'access_scope_type', CASE WHEN actor.id IS NOT NULL THEN 'tenant' END))::text, true);
    -- Call the internal read with the same JWT before the API can reject an actor.
    IF actor.capable_actions IS NULL THEN
      RETURN NEXT is(workflow_handlers.route_stop_state_readback_v1(stop, FALSE, actor.active_role),
        NULL::jsonb, actor.label || ' is denied by the shared closeout read');
    ELSIF actor.id IN (read_dispatcher, read_supervisor, read_loader) THEN
      RETURN NEXT is(workflow_handlers.route_stop_state_readback_v1(stop, FALSE),
        NULL::jsonb, actor.label || ' needs an active role for closeout');
    END IF;
    EXECUTE format('SET LOCAL ROLE %I', actor.db_role);
    -- Snapshot resolve_fieldops_tasks_v1() once per actor; the fixture loop is read-only.
    IF actor.db_role = 'authenticated' AND (actor.capable_actions IS NULL OR actor.id = driver) THEN
      SELECT COALESCE(
        jsonb_object_agg(
          t.task_id,
          CASE
            WHEN t.meta->'closeout' IS NULL THEN jsonb_build_object('present', TRUE)
            ELSE jsonb_build_object('present', TRUE, 'closeout', t.meta->'closeout')
          END
        ),
        '{}'::jsonb
      )
      INTO actor_tasks
      FROM api.resolve_fieldops_tasks_v1() t;
    ELSE
      actor_tasks := NULL;
    END IF;
    FOR fixture IN SELECT * FROM jsonb_to_recordset(cases)
      f(id UUID, state TEXT, reason_code TEXT, closed_at TEXT, box UUID, source TEXT) LOOP
      IF actor.capable_actions IS NULL THEN
        RETURN NEXT throws_ok(format('SELECT api.resolve_fieldops_stop_detail_v1(%L, %L)', fixture.id, actor.active_role),
          '42501', CASE WHEN actor.id = inactive_dispatcher THEN 'FieldOps route read requires an authorized active role' END,
          actor.label || ' cannot read ' || fixture.state || ' stop or parcels');
        IF actor.db_role = 'authenticated' THEN
          RETURN NEXT ok(NOT (actor_tasks ? ('stop:' || fixture.id)),
            actor.label || ' has no task for ' || fixture.state || ' stop');
        END IF;
        CONTINUE;
      END IF;
      detail := api.resolve_fieldops_stop_detail_v1(fixture.id, actor.active_role);
      RETURN NEXT is(detail->'closeout', jsonb_build_object(
        'state', fixture.state, 'reason_code', fixture.reason_code, 'closed_at', fixture.closed_at,
        'allowed_actions', ARRAY(SELECT action FROM unnest(actor.capable_actions) WITH ORDINALITY a(action, position)
          WHERE fixture.state IN ('failed', 'partial', 'skipped')
             OR (fixture.state IN ('open', 'held') AND action <> 'mark_return_received')
             OR (fixture.state = 'cancelled' AND action = 'mark_return_received')
          ORDER BY position)),
        actor.label || ' reads ' || fixture.source || ' as ' || fixture.state || ' with exact closeout details');
      IF actor.can_read_manifest THEN
        console_row := api.ui_get_resource_v1('route_stops', fixture.id);
        RETURN NEXT is(console_row #> '{metadata,closeout}', detail->'closeout',
          'Console shares the exact ' || actor.label || ' closeout for ' || fixture.state);
        RETURN NEXT is(console_row #> '{metadata,parcels}', '2'::jsonb, 'Console keeps the parcel count');
        RETURN NEXT is(
          (SELECT p->>'state' FROM jsonb_array_elements(console_row #> '{metadata,parcel_states}') p
           WHERE p->>'id' = fixture.box::text),
          (SELECT p->>'state' FROM jsonb_array_elements(detail->'parcels') p WHERE p->>'id' = fixture.box::text),
          'Console shares the first parcel state for ' || fixture.state);
      ELSIF actor.id = driver THEN
        RETURN NEXT is(actor_tasks -> ('stop:' || fixture.id) -> 'closeout',
          CASE WHEN fixture.state <> 'skipped' THEN detail->'closeout' END,
          'Task and detail share the driver closeout for ' || fixture.state);
      END IF;

      IF actor.label = 'driver' AND fixture.state = 'held' THEN
        RETURN NEXT ok(EXISTS (SELECT 1 FROM jsonb_array_elements(detail->'parcels') p
          WHERE p @> jsonb_build_object('id', fixture.box, 'state', 'held', 'status', 'damaged',
            'reason_code', 'crushed', 'closed_at', recorded_text)),
          'Persisted hold surfaces on the exact parcel and ignores the other tenant');
        RETURN NEXT ok(EXISTS (SELECT 1 FROM jsonb_array_elements(detail->'parcels') p
          WHERE p->>'id' <> fixture.box::text AND p @> '{"state":"pending","status":"pending"}'),
          'An unheld sibling stays pending');
      ELSIF actor.label = 'driver' AND fixture.source = 'pending' AND fixture.state = 'open' THEN
        RETURN NEXT ok(EXISTS (SELECT 1 FROM jsonb_array_elements(detail->'parcels') p
          WHERE p->>'id' = fixture.box::text AND p->>'status' = 'scanned'),
          'Open stop keeps confirmed ledger scan status');
        RETURN NEXT is((detail #>> '{paymentCollection,expectedAmount}')::numeric, 25::numeric,
          'Open stop keeps COD expected amount');
        RETURN NEXT ok(EXISTS (SELECT 1 FROM jsonb_array_elements(detail->'parcels') p
          WHERE p->>'id' <> fixture.box::text AND p @> '{"state":"held","status":"damaged"}'),
          'A boxed damage hold survives reload without closing the parent stop');
      ELSIF actor.label = 'driver' AND fixture.state IN ('delivered', 'partial', 'returned', 'failed') THEN
        RETURN NEXT ok(EXISTS (SELECT 1 FROM jsonb_array_elements(detail->'parcels') p
          WHERE p @> jsonb_build_object('id', fixture.box,
            'state', CASE WHEN fixture.state = 'partial' THEN 'delivered' ELSE fixture.state END,
            'closed_at', fixture.closed_at)),
          'First parcel shows the recorded time and state for ' || fixture.state);
      ELSIF actor.label = 'dispatcher' AND fixture.source = 'pending' AND fixture.state = 'open' THEN
        RETURN NEXT is((SELECT load_scan_count FROM api.route_stops WHERE id = fixture.id), 1,
          'Manifest preserves the authorized load scan summary');
      END IF;
    END LOOP;
    RESET ROLE;
  END LOOP;

  PERFORM set_config('request.jwt.claim.sub', supervisor::text, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', supervisor, 'role', 'authenticated')::text, true);
  FOR fixture IN SELECT * FROM (VALUES ('clarify', TRUE), ('approve', FALSE), ('reject', FALSE)) f(action, visible) LOOP
    INSERT INTO public.route_runs (organization_id, status) VALUES (org, 'pending_review') RETURNING id INTO run;
    SET LOCAL ROLE authenticated;
    PERFORM api.submit_fieldops_supervisor_decision_v1('run:' || run, fixture.action, 'Review fixture', gen_random_uuid());
    RETURN NEXT is(EXISTS (SELECT 1 FROM api.resolve_fieldops_tasks_v1('supervisor') t
      WHERE t.task_id = 'run:' || run), fixture.visible, 'Supervisor task visibility after ' || fixture.action);
    RESET ROLE;
  END LOOP;
END;
$test$;
SELECT ok(NOT has_function_privilege('anon', 'api.resolve_fieldops_tasks_v1(text,jsonb)', 'EXECUTE'),
  'Anonymous callers cannot read the task list');
SELECT * FROM pg_temp.fieldops_stop_state_matrix();
SELECT * FROM finish();
ROLLBACK;
