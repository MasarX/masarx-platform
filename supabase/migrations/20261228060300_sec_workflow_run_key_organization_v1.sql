-- The key that makes a workflow start only once counts inside one organization. On a template that several organizations use, each
-- organization has its own run for the same key.
--
-- * The unique index takes the organization of the run as its last column. workflow_runs_keep_organization_v1 sets that organization
--   when a run is created and keeps it. It now also gives it one spelling on every change, refuses a value that is no id, and drops
--   an empty one. The index compares that spelling too, so it does not depend on the trigger. Keys do not change.
-- * public.start_workflow_run and public.domain_event_ended_run_v1 look for the run of the organization. A run from before
--   a run had to have an organization is found only by the one whose records it names, which workflow_context_names_only_org_v1
--   decides, or by a start that has no organization either. Only the lines for that change.
-- * workflow_handlers.execute_label_print_prepare_v1 takes inputs from the run that started it and from a webhook source only if they
--   belong to the organization of the run. Any other one counts as missing.
-- * workflow_handlers.dispatch_followup_workflow_v1 takes only a run of the same organization for a follow-up that it already started.
--
-- Signatures, owners and grants stay as they are. The new function is for the server only.
--
-- Every row that fits the previous index fits the new one, because the new one has the same columns and one more. Runs without an
-- organization share one value, so their keys stay unique too. No function or client names the previous index. The functions and the
-- index change in one transaction: the previous index has to go with it, since it allows only one organization per key.
-- The migration runs in a transaction, so the index is not built CONCURRENTLY. Starts and updates of runs wait while it builds, about
-- a second for 200,000 runs on a local copy. From DROP INDEX to the end of the transaction, a few milliseconds, reads wait too.
-- lock_timeout limits the wait for each lock. No row changes.
-- Rollback: a later migration restores the previous function bodies. The previous index fits only while no key is used by two
-- organizations.
BEGIN;

SET LOCAL lock_timeout = '10s';

CREATE UNIQUE INDEX idx_workflow_runs_unique_template_key_org
  ON public.workflow_runs (workflow_template_id, idempotency_key, (CASE
    WHEN btrim(context->>'organization_id') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN lower(btrim(context->>'organization_id'))
    ELSE '' END))
  WHERE idempotency_key IS NOT NULL;
DROP INDEX public.idx_workflow_runs_unique_template_key;

CREATE FUNCTION public.workflow_context_names_only_org_v1(p_context jsonb, p_organization_id uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
  WITH named AS (
    SELECT n.kind, CASE WHEN pg_input_is_valid(n.id, 'uuid') THEN n.id::uuid END AS id
      FROM (VALUES ('shipment', p_context->>'shipment_id'), ('address', p_context->>'address_id'), ('sender', p_context->>'sender_id'),
        ('recipient', p_context->>'recipient_id'), ('webhook', p_context->>'webhook_id'), ('domain_event', p_context->>'domain_event_id'),
        (p_context->>'resource_type', p_context->>'resource_id')) n(kind, id)
     WHERE NULLIF(n.id, '') IS NOT NULL AND n.kind IN ('shipment', 'address', 'sender', 'recipient', 'webhook', 'domain_event')
  )
  SELECT p_organization_id = '00000000-0000-0000-0000-000000000000'
    OR CASE WHEN NULLIF(p_context #>> '{payload,organization_id}', '') IS NOT NULL
      THEN lower(btrim(p_context #>> '{payload,organization_id}')) = p_organization_id::text
      ELSE COALESCE((SELECT bool_and(o.organization_id IS NOT DISTINCT FROM p_organization_id) FROM named n LEFT JOIN LATERAL (
        -- The same id can belong to shipments or addresses of two organizations. Then each of them counts.
        SELECT s.organization_id FROM public.shipments s WHERE n.kind = 'shipment' AND s.id = n.id
        UNION ALL SELECT a.organization_id FROM public.addresses a WHERE n.kind = 'address' AND a.id = n.id
        UNION ALL SELECT c.organization_id FROM public.senders s JOIN public.clients c ON c.id = s.client_id WHERE n.kind = 'sender' AND s.id = n.id
        UNION ALL SELECT r.organization_id FROM public.recipients r WHERE n.kind = 'recipient' AND r.id = n.id
        UNION ALL SELECT COALESCE(s.organization_id, w.organization_id) FROM public.webhook_inbox w LEFT JOIN public.webhook_sources s ON s.id = w.webhook_source_id
          WHERE n.kind = 'webhook' AND w.id = n.id
        UNION ALL SELECT e.organization_id FROM public.domain_events e WHERE n.kind = 'domain_event' AND e.id = n.id
      ) o ON TRUE), FALSE) END;
$function$;
REVOKE ALL ON FUNCTION public.workflow_context_names_only_org_v1(jsonb, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.workflow_context_names_only_org_v1(jsonb, uuid) TO service_role;
COMMENT ON FUNCTION public.workflow_context_names_only_org_v1(jsonb, uuid) IS
  'Whether a workflow context without an organization names records of this organization and of no other. Always true for the platform.';

CREATE OR REPLACE FUNCTION public.workflow_runs_keep_organization_v1()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  c_platform CONSTANT uuid := '00000000-0000-0000-0000-000000000000';
  v_named text := NULLIF(btrim(NEW.context->>'organization_id'), '');
  v_label text := NULLIF(btrim(NEW.context#>>'{label_print,organization_id}'), '');
  v_client text := NULLIF(btrim(NEW.context->>'client_id'), '');
  v_client_org uuid;
  v_org uuid;
  -- Edge Functions and workers have the role of the service, or no claims. Their subject is a name, or missing. Everyone
  -- else is a user, also without a valid user id.
  v_claims jsonb := NULLIF(current_setting('request.jwt.claims', true), '')::jsonb;
  v_subject text := COALESCE(NULLIF(current_setting('request.jwt.claim.sub', true), ''), v_claims->>'sub');
  v_has_user_id boolean := v_subject IS NOT NULL AND pg_input_is_valid(v_subject, 'uuid');
  v_is_user boolean := v_has_user_id
    OR COALESCE(NULLIF(current_setting('request.jwt.claim.role', true), ''), v_claims->>'role') IN ('anon', 'authenticated');
  v_caller_org uuid;
BEGIN
  IF v_client IS NOT NULL AND pg_input_is_valid(v_client, 'uuid') THEN
    SELECT c.organization_id INTO v_client_org FROM public.clients c WHERE c.id = v_client::uuid;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF v_has_user_id THEN
      v_caller_org := public.current_user_org_id();
    END IF;
    IF NOT pg_input_is_valid(COALESCE(v_named, c_platform::text), 'uuid') THEN
      RAISE EXCEPTION 'workflow_run_organization_mismatch' USING ERRCODE = '42501';
    ELSIF v_named IS NULL THEN
      v_org := COALESCE(public.resolve_workflow_context_org_id('{}', NEW.workflow_template_id), v_caller_org, v_client_org);
    ELSE
      v_org := v_named::uuid;
    END IF;
    IF v_is_user AND (v_org IS NULL OR v_org IS DISTINCT FROM v_caller_org)
       AND (v_has_user_id AND public.is_platform_user()) IS NOT TRUE THEN
      RAISE EXCEPTION 'workflow_run_organization_mismatch' USING ERRCODE = '42501';
    END IF;
    IF v_org::text IS DISTINCT FROM NEW.context->>'organization_id' AND v_org IS NOT NULL THEN
      NEW.context := CASE WHEN jsonb_typeof(NEW.context) = 'object' THEN NEW.context ELSE '{}'::jsonb END
        || jsonb_build_object('organization_id', v_org);
    END IF;
  ELSE
    -- A run from before this rule can be without one. It belongs to its template, or else to its client.
    v_org := public.resolve_workflow_context_org_id(OLD.context, OLD.workflow_template_id);
    IF public.resolve_workflow_context_org_id(NEW.context, NEW.workflow_template_id) IS DISTINCT FROM v_org
       OR v_named IS NULL AND NULLIF(btrim(OLD.context->>'organization_id'), '') IS NOT NULL
       OR NOT pg_input_is_valid(COALESCE(v_named, c_platform::text), 'uuid') AND v_named IS DISTINCT FROM btrim(OLD.context->>'organization_id') THEN
      RAISE EXCEPTION 'workflow_run_organization_mismatch' USING ERRCODE = '42501';
    END IF;
  END IF;

  -- The index for the key of a run compares this value, so it has one spelling, and an empty value is no value.
  IF jsonb_typeof(NEW.context) = 'object' AND NULLIF(btrim(NEW.context->>'organization_id'), '') IS NULL THEN
    NEW.context := NEW.context - 'organization_id';
  ELSIF v_org IS NOT NULL AND NEW.context->>'organization_id' IS DISTINCT FROM v_org::text THEN
    NEW.context := NEW.context || jsonb_build_object('organization_id', v_org);
  END IF;

  -- A platform run may name the client that it is about. It still finds only records of the platform.
  IF v_client_org IS DISTINCT FROM v_org AND v_client_org IS NOT NULL AND v_org IS DISTINCT FROM c_platform
     OR v_label IS NOT NULL AND lower(v_label) IS DISTINCT FROM v_org::text THEN
    RAISE EXCEPTION 'workflow_run_organization_mismatch' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION public.start_workflow_run(p_workflow_template_id uuid, p_context jsonb DEFAULT '{}'::jsonb)
 RETURNS uuid
 LANGUAGE plpgsql
AS $function$
DECLARE
    v_template workflow_templates%ROWTYPE;
    v_run_id UUID;
    v_now TIMESTAMPTZ := now();
    v_idem_key TEXT;
    v_entry_point TEXT := COALESCE(NULLIF(p_context->>'trigger_source', ''), 'webhook');
    v_inserted BOOLEAN := FALSE;
    v_version INTEGER;
    v_allow_inactive_raw TEXT;
    v_allow_inactive BOOLEAN := FALSE;
    v_scope_type TEXT;
    v_scope_id UUID;
    v_org UUID;
    v_old_run_id UUID;
    v_old_context JSONB;
BEGIN
    SELECT * INTO v_template
    FROM workflow_templates
    WHERE id = p_workflow_template_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'start_workflow_run: template % not found', p_workflow_template_id;
    END IF;

    IF v_template.scope_type IS DISTINCT FROM public.get_root_scope_type_key_v1()
       AND NULLIF(p_context->>'organization_id', '') IS NOT NULL
       AND public.resolve_organization_id_for_scope_v1(v_template.scope_type, v_template.scope_id)::text
           IS DISTINCT FROM p_context->>'organization_id'
       AND public.is_platform_user() IS NOT TRUE THEN
        RAISE EXCEPTION 'start_workflow_run: template % belongs to another organization', p_workflow_template_id
          USING ERRCODE = '42501';
    END IF;

    IF v_template.status <> 'active' THEN
        v_allow_inactive_raw := lower(COALESCE(NULLIF(p_context #>> '{ui,allow_inactive}', ''), ''));
        v_allow_inactive := v_allow_inactive_raw IN ('1', 't', 'true', 'y', 'yes');

        IF v_allow_inactive THEN
            v_scope_type := public.current_user_scope_type();
            v_scope_id := public.current_user_scope_id();
            PERFORM public.assert_capability_v1('workflow_runs.write', v_scope_type, v_scope_id);
        ELSE
            RAISE EXCEPTION 'start_workflow_run: template % is not active', p_workflow_template_id;
        END IF;
    END IF;

    v_idem_key := compute_workflow_idempotency_key(p_workflow_template_id, p_context);

    -- A key belongs to one organization: the one that workflow_runs_keep_organization_v1 gives to the new run.
    IF v_idem_key IS NOT NULL THEN
        v_org := CASE WHEN NULLIF(btrim(p_context->>'organization_id'), '') IS NULL THEN COALESCE(
            public.resolve_workflow_context_org_id('{}'::jsonb, p_workflow_template_id),
            CASE WHEN pg_input_is_valid(COALESCE(NULLIF(current_setting('request.jwt.claim.sub', true), ''),
                NULLIF(current_setting('request.jwt.claims', true), '')::jsonb->>'sub', ''), 'uuid') THEN public.current_user_org_id() END) END;
        v_org := COALESCE(v_org, public.resolve_workflow_context_org_id(p_context, p_workflow_template_id));

        SELECT r.id INTO v_run_id
        FROM workflow_runs r
        WHERE r.workflow_template_id = p_workflow_template_id
          AND r.idempotency_key = v_idem_key
          AND public.resolve_workflow_context_org_id(r.context, r.workflow_template_id) IS NOT DISTINCT FROM v_org
        LIMIT 1;
        -- A run from before that rule can be without an organization. Only the one whose records it names finds it.
        IF v_run_id IS NULL AND v_org IS NOT NULL THEN
            SELECT r.id, r.context INTO v_old_run_id, v_old_context
            FROM workflow_runs r
            WHERE r.workflow_template_id = p_workflow_template_id
              AND r.idempotency_key = v_idem_key
              AND public.resolve_workflow_context_org_id(r.context, r.workflow_template_id) IS NULL
            LIMIT 1;
            IF v_old_run_id IS NOT NULL AND public.workflow_context_names_only_org_v1(v_old_context, v_org) THEN
                v_run_id := v_old_run_id;
            END IF;
        END IF;
        IF v_run_id IS NOT NULL THEN
            PERFORM set_config('app.workflow_run_id', v_run_id::text, true);
            RETURN v_run_id;
        END IF;
    END IF;

    v_run_id := gen_random_uuid();
    PERFORM set_config('app.workflow_run_id', v_run_id::text, true);
    v_version := resolve_template_version(v_template.id);

    BEGIN
        INSERT INTO workflow_runs (
            id,
            workflow_template_id,
            workflow_template_version,
            triggered_by_request_id,
            entry_point,
            workflow_status,
            context,
            metadata,
            idempotency_key,
            created_at,
            updated_at
        )
        VALUES (
            v_run_id,
            v_template.id,
            v_version,
            NULL,
            v_entry_point,
            'pending',
            COALESCE(p_context, '{}'::jsonb),
            jsonb_build_object('template_notes', v_template.notes),
            v_idem_key,
            v_now,
            v_now
        );
        v_inserted := TRUE;
    EXCEPTION WHEN unique_violation THEN
        IF v_idem_key IS NULL THEN RAISE; END IF;
        SELECT r.id INTO v_run_id
        FROM workflow_runs r
        WHERE r.workflow_template_id = p_workflow_template_id
          AND r.idempotency_key = v_idem_key
          AND public.resolve_workflow_context_org_id(r.context, r.workflow_template_id) IS NOT DISTINCT FROM v_org
        LIMIT 1;
        IF v_run_id IS NULL THEN RAISE; END IF;
        PERFORM set_config('app.workflow_run_id', v_run_id::text, true);
        v_inserted := FALSE;
    END;

    IF v_inserted THEN
        WITH step_src AS (
            SELECT DISTINCT ON (wts.sequence_order)
                wts.id               AS template_step_id,
                wts.sequence_order   AS seq,
                wts.operation_name   AS op_name,
                wts.metadata         AS meta,
                wts.handler_key      AS hkey,
                COALESCE(NULLIF(wts.handler_version, ''), 'v1') AS hver,
                wts.updated_at
            FROM workflow_template_steps wts
            WHERE wts.workflow_template_id = v_template.id
              AND wts.enabled = TRUE
            ORDER BY wts.sequence_order, wts.updated_at DESC
        )
        INSERT INTO workflow_run_steps (
            id,
            workflow_run_id,
            workflow_template_step_id,
            sequence_order,
            step_status,
            operation_name,
            max_retries,
            metadata,
            handler_key,
            handler_version,
            enqueued_at,
            created_at,
            updated_at
        )
        SELECT
            gen_random_uuid(),
            v_run_id,
            template_step_id,
            seq,
            'pending',
            op_name,
            COALESCE(NULLIF(meta->>'max_retries', '')::INT, 3),
            COALESCE(meta, '{}'::jsonb),
            hkey,
            hver,
            v_now,
            v_now,
            v_now
        FROM step_src
        ORDER BY seq;
    END IF;

    RETURN v_run_id;
END;
$function$;

CREATE OR REPLACE FUNCTION public.domain_event_ended_run_v1(p_event domain_events)
 RETURNS uuid
 LANGUAGE sql
 STABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
  WITH rule AS (
    SELECT policy, NULLIF(policy->>'workflow_template_id', '')::uuid AS template_id
    FROM public.resolve_domain_event_policy(p_event.organization_id, p_event.event_type) policy
  ), runs AS (
    SELECT wr.id, wr.workflow_status FROM public.workflow_runs wr WHERE wr.id = p_event.workflow_run_id
    UNION ALL
    SELECT wr.id, wr.workflow_status FROM rule JOIN public.workflow_runs wr
      ON wr.workflow_template_id = rule.template_id
      AND wr.idempotency_key = public.compute_workflow_idempotency_key(rule.template_id,
        jsonb_strip_nulls(jsonb_build_object('domain_event_id', p_event.id, 'resource_type', p_event.resource_type,
          'resource_id', p_event.resource_id))
        || jsonb_strip_nulls(COALESCE(rule.policy->'context_patch', '{}'::jsonb)))
      AND COALESCE(public.resolve_workflow_context_org_id(wr.context, wr.workflow_template_id) = p_event.organization_id,
        public.workflow_context_names_only_org_v1(wr.context, p_event.organization_id))
  )
  SELECT id FROM runs WHERE workflow_status IN ('completed', 'failed', 'cancelled', 'stopped') LIMIT 1;
$function$;

CREATE OR REPLACE FUNCTION workflow_handlers.execute_label_print_prepare_v1(p_step workflow_run_steps, p_run workflow_runs, p_operation_result jsonb DEFAULT '{}'::jsonb)
 RETURNS workflow_handler_response
 LANGUAGE plpgsql
AS $function$
DECLARE
    v_row RECORD;
    v_item JSONB;
    v_response workflow_handler_response;
    v_metadata JSONB := COALESCE(p_step.metadata, '{}'::jsonb);
    v_context JSONB := COALESCE(p_run.context, '{}'::jsonb);
    v_payload JSONB := COALESCE(v_context->'payload', '{}'::jsonb);
    v_bundle JSONB := COALESCE(v_payload->'bundle', '{}'::jsonb);
    v_shipments JSONB := COALESCE(v_payload->'shipments', '[]'::jsonb);
    v_options JSONB := COALESCE(v_payload->'options', '{}'::jsonb);
    v_org_id UUID := COALESCE(
        NULLIF(v_context->>'organization_id', '')::uuid,
        NULLIF(v_payload->>'organization_id', '')::uuid,
        NULLIF(v_bundle->>'organization_id', '')::uuid
    );
    v_policy JSONB;
    v_defaults JSONB;
    v_poll_seconds INT;
    v_max_wait_seconds INT;
    v_targets JSONB := '[]'::jsonb;
    v_ready JSONB := '[]'::jsonb;
    v_pending JSONB := '[]'::jsonb;
    v_timed_out JSONB := '[]'::jsonb;
    v_out_of_scope JSONB := '[]'::jsonb;
    v_invalid_boxes JSONB := '[]'::jsonb;
    v_counts JSONB := '{}'::jsonb;
    v_now TIMESTAMPTZ := now();
    v_elapsed INT := GREATEST(0, (extract(epoch FROM (v_now - p_step.enqueued_at)))::INT);
    v_has_enqueued BOOLEAN := COALESCE((v_context->'label_print'->>'generation_enqueued')::BOOLEAN, FALSE);
    v_total_requested INT := 0;
    v_in_scope INT := 0;
    v_ready_count INT := 0;
    v_pending_count INT := 0;
    v_out_scope_count INT := 0;
    v_invalid_box_count INT := 0;
    v_has_shipments BOOLEAN := jsonb_typeof(v_shipments) = 'array' AND jsonb_array_length(v_shipments) > 0;
    v_generation_source TEXT := COALESCE(NULLIF(v_metadata->>'requested_source', ''), 'workflow.labels_print');
    v_label_id_array UUID[] := NULL;
    v_started_run_id UUID;
    v_started_context JSONB := '{}'::jsonb;
    v_requested_by UUID;
    v_webhook_source_id UUID;
    v_webhook_id UUID;
    v_scope_org_id UUID;
    v_scope_sender_id UUID;
    v_scope_client_id UUID;
BEGIN
    v_started_run_id := COALESCE(
        NULLIF(p_run.metadata->>'started_by_run_id', '')::uuid,
        NULLIF(v_context->>'started_by_run_id', '')::uuid
    );

    IF v_started_run_id IS NOT NULL THEN
        SELECT context
        INTO v_started_context
        FROM workflow_runs
        WHERE id = public.workflow_run_record_id_v1(p_run, 'public.workflow_runs', v_started_run_id::text);

        IF NOT FOUND OR v_started_context IS NULL THEN
            v_started_context := '{}'::jsonb;
        END IF;
    END IF;

    v_webhook_source_id := COALESCE(
        NULLIF(v_context->>'webhook_source_id', '')::uuid,
        NULLIF(v_started_context->>'webhook_source_id', '')::uuid,
        NULLIF(v_started_context->'payload'->>'webhook_source_id', '')::uuid
    );

    IF v_webhook_source_id IS NULL THEN
        v_webhook_id := COALESCE(
            NULLIF(v_context->>'webhook_id', '')::uuid,
            NULLIF(v_payload->>'webhook_id', '')::uuid,
            NULLIF(v_started_context->>'webhook_id', '')::uuid,
            NULLIF(v_started_context->'payload'->>'webhook_id', '')::uuid
        );
        IF v_webhook_id IS NOT NULL THEN
            SELECT wi.webhook_source_id
            INTO v_webhook_source_id
            FROM public.webhook_inbox wi
            WHERE wi.id = v_webhook_id;
        END IF;
    END IF;

    IF v_webhook_source_id IS NOT NULL THEN
        SELECT ws.organization_id, ws.sender_id, s.client_id
        INTO v_scope_org_id, v_scope_sender_id, v_scope_client_id
        FROM public.webhook_sources ws
        LEFT JOIN public.senders s ON s.id = ws.sender_id
        WHERE ws.id = public.workflow_run_record_id_v1(p_run, 'public.webhook_sources', v_webhook_source_id::text);

        -- Enforce token-derived organization scope to prevent payload spoofing.
        IF v_scope_org_id IS NOT NULL THEN
            v_org_id := v_scope_org_id;
        END IF;
    END IF;

    IF v_scope_sender_id IS NULL THEN
        v_scope_sender_id := COALESCE(
            NULLIF(v_context->>'sender_id', '')::uuid,
            NULLIF(v_payload->>'sender_id', '')::uuid,
            NULLIF(v_started_context->>'sender_id', '')::uuid
        );
    END IF;

    IF v_scope_client_id IS NULL THEN
        v_scope_client_id := COALESCE(
            NULLIF(v_context->>'client_id', '')::uuid,
            NULLIF(v_payload->>'client_id', '')::uuid,
            NULLIF(v_started_context->>'client_id', '')::uuid
        );
    END IF;

    IF v_org_id IS NULL THEN
        v_org_id := COALESCE(
            NULLIF(v_started_context->>'organization_id', '')::uuid,
            NULLIF(v_started_context->'payload'->>'organization_id', '')::uuid,
            NULLIF(v_started_context->'workflow'->'context_patch'->>'organization_id', '')::uuid
        );
    END IF;

    IF (v_payload IS NULL OR jsonb_typeof(v_payload) <> 'object' OR v_payload = '{}'::jsonb) THEN
        v_payload := COALESCE(v_started_context->'payload', '{}'::jsonb);
    END IF;

    IF (v_bundle IS NULL OR jsonb_typeof(v_bundle) <> 'object' OR v_bundle = '{}'::jsonb) THEN
        v_bundle := COALESCE(
            v_payload->'bundle',
            v_started_context->'payload'->'bundle',
            '{}'::jsonb
        );
    END IF;

    IF (NOT v_has_shipments) THEN
        v_shipments := COALESCE(
            v_payload->'shipments',
            v_payload->'bundle_shipments',
            v_started_context->'payload'->'shipments',
            v_started_context->'payload'->'bundle_shipments',
            '[]'::jsonb
        );
        v_has_shipments := jsonb_typeof(v_shipments) = 'array' AND jsonb_array_length(v_shipments) > 0;
    END IF;

    IF (v_options IS NULL OR jsonb_typeof(v_options) <> 'object' OR v_options = '{}'::jsonb) THEN
        v_options := COALESCE(
            v_payload->'options',
            v_started_context->'payload'->'options',
            '{}'::jsonb
        );
    END IF;

    v_requested_by := COALESCE(
        NULLIF(v_context->>'requested_by', '')::uuid,
        NULLIF(v_payload->>'requested_by', '')::uuid,
        NULLIF(v_started_context->>'requested_by', '')::uuid,
        NULLIF(v_started_context->'payload'->>'requested_by', '')::uuid,
        NULLIF(p_run.metadata->>'requested_by', '')::uuid
    );

    IF v_org_id IS NULL THEN
        RAISE EXCEPTION 'execute_label_print_prepare_v1: organization_id not present in workflow context';
    END IF;

    v_policy := resolve_settings('label_print_policy', 'tenant', v_org_id);
    v_defaults := COALESCE(
        resolve_settings('label_print_defaults', 'tenant', v_org_id),
        resolve_settings('label_print_defaults', 'global', NULL),
        '{}'::jsonb
    );
    v_poll_seconds := LEAST(
        COALESCE(NULLIF(v_metadata->>'poll_interval_seconds', '')::INT, 60),
        COALESCE((v_policy->>'poll_interval_seconds')::INT, 60)
    );
    v_max_wait_seconds := LEAST(
        COALESCE(NULLIF(v_metadata->>'max_wait_seconds', '')::INT, 900),
        COALESCE((v_policy->>'max_wait_seconds')::INT, 900)
    );

    -- Try deriving shipments from bundle when not provided explicitly
    IF NOT v_has_shipments THEN
        IF jsonb_typeof(v_bundle->'shipments') = 'array' AND jsonb_array_length(v_bundle->'shipments') > 0 THEN
            v_shipments := v_bundle->'shipments';
            v_has_shipments := TRUE;
        ELSIF jsonb_typeof(v_payload->'bundle_shipments') = 'array' AND jsonb_array_length(v_payload->'bundle_shipments') > 0 THEN
            v_shipments := v_payload->'bundle_shipments';
            v_has_shipments := TRUE;
        END IF;
    END IF;

    -- Fallback: resolve ready labels directly from bundle.label_ids
    IF NOT v_has_shipments THEN
        SELECT array_agg(elem::uuid)
        INTO v_label_id_array
        FROM jsonb_array_elements_text(COALESCE(v_bundle->'label_ids', '[]'::jsonb)) elem;

        IF v_label_id_array IS NOT NULL AND array_length(v_label_id_array, 1) > 0 THEN
            WITH resolved AS (
                SELECT r.*
                FROM resolve_label_files_for_bundle(v_org_id, NULL::uuid[], v_label_id_array) r
                JOIN public.shipments sh ON sh.id = r.shipment_id
                WHERE (v_scope_client_id IS NULL OR sh.client_id = v_scope_client_id)
                  AND (v_scope_sender_id IS NULL OR sh.sender_id = v_scope_sender_id)
            ),
            shipments_agg AS (
                SELECT
                    jsonb_agg(
                        jsonb_strip_nulls(
                            jsonb_build_object(
                                'shipment_id', r.shipment_id
                            )
                        )
                    ) AS shipments
                FROM resolved r
            )
            SELECT
                COALESCE(
                    jsonb_agg(
                        jsonb_strip_nulls(
                            jsonb_build_object(
                                'shipment_id', r.shipment_id,
                                'shipment_box_id', r.shipment_box_id,
                                'box_number', r.box_number,
                                'label_id', r.label_id,
                                'file_url', r.file_url,
                                'label_type', r.label_type,
                                'generated_at', r.generated_at,
                                'status', 'ready'
                            )
                        )
                    ),
                    '[]'::jsonb
                ),
                COALESCE((SELECT shipments FROM shipments_agg), '[]'::jsonb)
            INTO v_ready, v_shipments
            FROM resolved r;

            v_has_shipments := jsonb_array_length(v_shipments) > 0;
            v_total_requested := jsonb_array_length(v_shipments);
            v_in_scope := v_total_requested;
            v_ready_count := jsonb_array_length(v_ready);
            v_pending := '[]'::jsonb;
            v_timed_out := '[]'::jsonb;
            v_out_of_scope := '[]'::jsonb;
            v_invalid_boxes := '[]'::jsonb;
            v_has_enqueued := FALSE;
        END IF;
    END IF;

    -- If shipments were supplied (or derived) we can attempt the standard shipment/box resolution
    IF v_has_shipments AND jsonb_array_length(v_ready) = 0 THEN
        WITH shipments_raw AS (
            SELECT
                (ship->>'shipment_id')::uuid AS shipment_id,
                ship->'box_ids' AS box_ids
            FROM jsonb_array_elements(v_shipments) AS ship
            WHERE ship ? 'shipment_id'
        ),
        explicit_boxes AS (
            SELECT
                sr.shipment_id,
                box_text::uuid AS shipment_box_id
            FROM shipments_raw sr
            CROSS JOIN LATERAL jsonb_array_elements_text(COALESCE(sr.box_ids, '[]'::jsonb)) boxs(box_text)
            WHERE box_text ~ '^[0-9a-fA-F-]{8}-[0-9a-fA-F-]{4}-[0-9a-fA-F-]{4}-[0-9a-fA-F-]{4}-[0-9a-fA-F-]{12}$'
        ),
        in_scope_shipments AS (
            SELECT s.id AS shipment_id, s.organization_id, s.client_id
            FROM shipments s
            JOIN shipments_raw sr ON sr.shipment_id = s.id
            WHERE s.organization_id = v_org_id
              AND (v_scope_client_id IS NULL OR s.client_id = v_scope_client_id)
              AND (v_scope_sender_id IS NULL OR s.sender_id = v_scope_sender_id)
        ),
        target_boxes AS (
            SELECT sb.id AS shipment_box_id, sb.shipment_id, sb.box_number, sb.barcode
            FROM in_scope_shipments iss
            JOIN shipment_boxes sb ON sb.shipment_id = iss.shipment_id
            WHERE NOT EXISTS (SELECT 1 FROM explicit_boxes eb WHERE eb.shipment_id = iss.shipment_id)
               OR EXISTS (SELECT 1 FROM explicit_boxes eb WHERE eb.shipment_id = iss.shipment_id AND eb.shipment_box_id = sb.id)
        ),
        latest_labels AS (
            SELECT DISTINCT ON (l.shipment_id, l.barcode)
                l.shipment_id,
                l.barcode,
                l.id,
                l.file_url,
                l.label_type,
                l.generated_at
            FROM labels l
            JOIN in_scope_shipments iss ON iss.shipment_id = l.shipment_id
            ORDER BY l.shipment_id, l.barcode, l.generated_at DESC
        ),
        targets AS (
            SELECT
                tb.shipment_id,
                tb.shipment_box_id,
                tb.box_number,
                ll.id AS label_id,
                ll.file_url,
                ll.label_type,
                ll.generated_at,
                CASE WHEN ll.id IS NULL THEN 'missing' ELSE 'ready' END AS status
            FROM target_boxes tb
            LEFT JOIN latest_labels ll ON ll.shipment_id = tb.shipment_id AND ll.barcode = tb.barcode
        ),
        out_of_scope AS (
            SELECT sr.shipment_id
            FROM shipments_raw sr
            LEFT JOIN in_scope_shipments iss ON iss.shipment_id = sr.shipment_id
            WHERE iss.shipment_id IS NULL
        ),
        invalid_box_requests AS (
            SELECT eb.shipment_id, eb.shipment_box_id
            FROM explicit_boxes eb
            LEFT JOIN shipment_boxes sb ON sb.id = eb.shipment_box_id
            WHERE sb.id IS NULL
        )
        SELECT
            COALESCE(jsonb_agg(jsonb_build_object(
                'shipment_id', t.shipment_id,
                'shipment_box_id', t.shipment_box_id,
                'box_number', t.box_number,
                'label_id', t.label_id,
                'file_url', t.file_url,
                'label_type', t.label_type,
                'generated_at', t.generated_at,
                'status', t.status
            ) ORDER BY t.shipment_id, t.box_number), '[]'::jsonb),
            COALESCE(
                jsonb_agg(
                    jsonb_build_object('shipment_id', o.shipment_id)
                    ORDER BY o.shipment_id
                ) FILTER (WHERE o.shipment_id IS NOT NULL),
                '[]'::jsonb
            ),
            COALESCE(
                jsonb_agg(
                    jsonb_build_object('shipment_id', i.shipment_id, 'shipment_box_id', i.shipment_box_id)
                    ORDER BY i.shipment_id, i.shipment_box_id
                ) FILTER (WHERE i.shipment_id IS NOT NULL),
                '[]'::jsonb
            ),
            COUNT(DISTINCT t.shipment_id),
            COUNT(DISTINCT sr.shipment_id),
            COUNT(DISTINCT o.shipment_id),
            COUNT(*) FILTER (WHERE i.shipment_id IS NOT NULL)
        INTO v_targets, v_out_of_scope, v_invalid_boxes, v_in_scope, v_total_requested, v_out_scope_count, v_invalid_box_count
        FROM shipments_raw sr
        LEFT JOIN targets t ON t.shipment_id = sr.shipment_id
        LEFT JOIN out_of_scope o ON o.shipment_id = sr.shipment_id
        LEFT JOIN invalid_box_requests i ON i.shipment_id = sr.shipment_id;

        v_ready := COALESCE(
            (SELECT jsonb_agg(elem) FROM jsonb_array_elements(v_targets) elem WHERE elem->>'status' = 'ready'),
            '[]'::jsonb
        );
        v_pending := COALESCE(
            (SELECT jsonb_agg(elem) FROM jsonb_array_elements(v_targets) elem WHERE elem->>'status' = 'missing'),
            '[]'::jsonb
        );
        v_ready_count := jsonb_array_length(v_ready);
        v_pending_count := jsonb_array_length(v_pending);
    END IF;

    -- Enqueue missing labels only when pending jobs exist (batched per shipment)
    IF jsonb_array_length(v_pending) > 0 THEN
        FOR v_row IN
            SELECT
                (elem->>'shipment_id')::uuid AS shipment_id,
                array_agg((elem->>'shipment_box_id')::uuid) FILTER (WHERE NULLIF(elem->>'shipment_box_id', '') IS NOT NULL) AS shipment_box_ids
            FROM jsonb_array_elements(v_pending) elem
            WHERE elem ? 'shipment_id'
            GROUP BY (elem->>'shipment_id')::uuid
        LOOP
            PERFORM request_label_generation_batch(
                v_row.shipment_id,
                'shipping',
                v_requested_by,
                v_generation_source,
                v_row.shipment_box_ids,
                'reprint'
            );
        END LOOP;
        v_has_enqueued := TRUE;
    END IF;

    IF jsonb_array_length(v_pending) > 0 AND v_elapsed < v_max_wait_seconds THEN
        v_response.status := 'pending';
        v_response.next_run_at := v_now + make_interval(secs => LEAST(GREATEST(v_poll_seconds, 10), 300));
        v_response.retry_attempt := LEAST(p_step.retry_attempt + 1, p_step.max_retries);
    ELSE
        IF jsonb_array_length(v_pending) > 0 THEN
            v_timed_out := v_pending;
            v_pending := '[]'::jsonb;
            v_has_enqueued := FALSE;
        END IF;
        v_response.status := 'completed';
    END IF;

    v_counts := jsonb_build_object(
        'requested', v_total_requested,
        'in_scope', v_in_scope,
        'ready', v_ready_count,
        'pending', v_pending_count,
        'timed_out', COALESCE(jsonb_array_length(v_timed_out), 0),
        'out_of_scope', v_out_scope_count,
        'invalid_box_requests', v_invalid_box_count
    );

    v_response.operation_result := jsonb_strip_nulls(jsonb_build_object(
        'status', v_response.status,
        'ready', v_ready,
        'pending', v_pending,
        'timed_out', v_timed_out,
        'out_of_scope', v_out_of_scope,
        'invalid_boxes', v_invalid_boxes,
        'counts', v_counts,
        'policy', v_policy
    ));

    v_response.context_patch := jsonb_strip_nulls(jsonb_build_object(
        'label_print', jsonb_build_object(
            'organization_id', v_org_id,
            'generation_enqueued', v_has_enqueued,
            'ready', v_ready,
            'pending', v_pending,
            'timed_out', v_timed_out,
            'out_of_scope', v_out_of_scope,
            'invalid_boxes', v_invalid_boxes,
            'counts', v_counts,
            'options', v_options,
            'policy', v_policy,
            'shipments', COALESCE(v_shipments, '[]'::jsonb)
        )
    ));

    RETURN v_response;
END;
$function$;

CREATE OR REPLACE FUNCTION workflow_handlers.dispatch_followup_workflow_v1(p_step workflow_run_steps, p_run workflow_runs, p_operation_result jsonb DEFAULT '{}'::jsonb)
 RETURNS workflow_handler_response
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'workflow_handlers', 'extensions', 'pg_temp'
AS $function$
DECLARE
    v_context JSONB := COALESCE(p_run.context, '{}'::jsonb);
    v_followup JSONB := COALESCE(v_context->'workflow', '{}'::jsonb);
    v_existing_followup UUID := COALESCE(
        NULLIF(v_context->>'followup_workflow_run_id', '')::UUID,
        NULLIF(v_followup#>>'{context_patch,followup_workflow_run_id}', '')::UUID
    );
    v_template_id UUID := NULLIF(v_followup#>>'{context_patch,followup_template_id}', '')::UUID;
    v_template_context JSONB := COALESCE(v_followup->'context_patch', '{}'::jsonb);
    v_webhook_id UUID := public.workflow_run_record_id_v1(p_run, 'public.webhook_inbox', v_context->>'webhook_id');
    v_organization_id UUID := NULLIF(v_context->>'organization_id', '')::UUID;
    v_correlation_id UUID := NULLIF(v_context->>'correlation_id', '')::UUID;
    v_followup_run_id UUID;
    v_response public.workflow_handler_response;
BEGIN
    PERFORM set_config('search_path', 'public, pg_temp', true);

    IF v_template_id IS NULL THEN
        v_template_id := NULLIF(v_followup->>'template_id', '')::UUID;
    END IF;

    IF v_template_id IS NOT NULL AND v_template_id = p_run.workflow_template_id THEN
        v_template_id := NULL;
    END IF;

    IF v_template_id IS NULL THEN
        v_response.status := 'completed';
        v_response.operation_result := jsonb_build_object('workflow_enqueued', FALSE);
        RETURN v_response;
    END IF;

    IF v_existing_followup IS NULL THEN
      SELECT wr.id
        INTO v_existing_followup
        FROM public.workflow_runs wr
       WHERE wr.workflow_template_id = v_template_id
         AND wr.id = public.workflow_run_record_id_v1(p_run, 'public.workflow_runs', wr.id::text)
         AND (
           wr.metadata->>'started_by_run_id' = p_run.id::text
           OR wr.context->>'started_by_run_id' = p_run.id::text
         )
       ORDER BY wr.created_at ASC, wr.id ASC
       LIMIT 1;
    END IF;

    IF v_existing_followup IS NOT NULL THEN
        UPDATE public.workflow_runs
           SET context = COALESCE(context, '{}'::jsonb) || jsonb_build_object(
                 'followup_workflow_run_id', v_existing_followup
               ),
               updated_at = now()
         WHERE id = p_run.id
           AND COALESCE(context, '{}'::jsonb)->>'followup_workflow_run_id' IS NULL;

        v_response.status := 'completed';
        v_response.operation_result := jsonb_build_object(
            'workflow_enqueued', FALSE,
            'skipped', 'followup_already_started',
            'followup_workflow_run_id', v_existing_followup
        );
        v_response.context_patch := jsonb_build_object(
            'followup_workflow_run_id', v_existing_followup
        );

        IF v_webhook_id IS NOT NULL THEN
            PERFORM public.log_decision(
                p_organization_id := v_organization_id,
                p_decision_category := 'webhook_processing',
                p_resource_type := 'webhook_inbox',
                p_resource_id := v_webhook_id,
                p_decision_point := 'workflow_start',
                p_decision_outcome := 'workflow_enqueued',
                p_performed_by_system := 'workflow_engine',
                p_correlation_id := v_correlation_id,
                p_decision_inputs := jsonb_build_object(
                    'workflow_run_id', v_existing_followup,
                    'followup_workflow_run_id', v_existing_followup,
                    'workflow_template_id', v_template_id,
                    'workflow_enqueued', FALSE,
                    'skipped', 'followup_already_started'
                ),
                p_decision_reason := 'followup_already_started'
            );
        END IF;

        RETURN v_response;
    END IF;

    v_followup_run_id := public.start_workflow_run(
        v_template_id,
        jsonb_strip_nulls(jsonb_build_object(
            'webhook_id', v_webhook_id,
            'correlation_id', v_correlation_id,
            'organization_id', v_organization_id,
            'payload', v_context->'payload',
            'transformed_payload', v_context->'transformed_payload',
            'headers', v_context->'headers',
            'policy', v_context->'policy',
            'validation', v_context->'validation',
            'workflow_run_id', p_run.id
        ) || (v_template_context - 'organization_id'))
    );

    UPDATE public.workflow_runs
    SET metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_strip_nulls(jsonb_build_object(
            'started_by_run_id', p_run.id,
            'started_by_step_id', p_step.workflow_template_step_id
        )),
        updated_at = now()
    WHERE id = v_followup_run_id;

    UPDATE public.workflow_runs
    SET context = COALESCE(context, '{}'::jsonb) || jsonb_build_object(
        'followup_workflow_run_id', v_followup_run_id
    ),
        updated_at = now()
    WHERE id = p_run.id;

    IF v_webhook_id IS NOT NULL THEN
        UPDATE public.decision_log
        SET decision_inputs = jsonb_set(
                COALESCE(decision_inputs, '{}'::jsonb),
                '{followup_workflow_run_id}',
                to_jsonb(v_followup_run_id::TEXT),
                TRUE
            )
        WHERE id = (
            SELECT id
            FROM public.decision_log
            WHERE resource_type = 'webhook_inbox'
              AND resource_id = v_webhook_id
              AND decision_category = 'http_response_emitted'
              AND organization_id = v_organization_id
            ORDER BY timestamp DESC
            LIMIT 1
        );
    END IF;

    IF v_webhook_id IS NOT NULL THEN
        PERFORM public.log_decision(
            p_organization_id := v_organization_id,
            p_decision_category := 'webhook_processing',
            p_resource_type := 'webhook_inbox',
            p_resource_id := v_webhook_id,
            p_decision_point := 'workflow_start',
            p_decision_outcome := 'workflow_enqueued',
            p_performed_by_system := 'workflow_engine',
            p_correlation_id := v_correlation_id,
            p_decision_inputs := jsonb_build_object(
                'workflow_run_id', v_followup_run_id,
                'workflow_template_id', v_template_id
            ),
            p_decision_reason := NULL
        );
    END IF;

    v_response.status := 'completed';
    v_response.operation_result := jsonb_build_object(
        'workflow_enqueued', TRUE,
        'followup_workflow_run_id', v_followup_run_id,
        'workflow_template_id', v_template_id
    );
    v_response.context_patch := jsonb_build_object(
        'followup_workflow_run_id', v_followup_run_id
    );

    RETURN v_response;
END;
$function$;

COMMIT;
