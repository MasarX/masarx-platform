-- A workflow step finds a record by its id only in the organization of its run.
-- 20261227200000 settled the organization of a run and filtered the steps that share one shipment lookup. These steps have
-- their own lookups: geocoding, zone, basket and promise, which share a helper, the message about a new shipment, the label
-- job, the manual review steps, and the wait for another run.
--
-- workflow_run_record_id_v1 returns the id when the record belongs to the organization of the run, and nothing otherwise. A
-- record of another organization therefore gets the answer of a missing one. An id in a received document that names no
-- record of the organization counts as absent, so a run goes on after a document that carries the ids of its sender.
--
-- Bodies start from the live definitions. No signature, data or existing grant changes, so the prior release keeps
-- working. Effective grants: EXECUTE on the new function to its owner and service_role.
BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE FUNCTION public.workflow_run_record_id_v1(p_run public.workflow_runs, p_table regclass, p_id text)
RETURNS uuid
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_run_org uuid;
  v_record_org uuid;
BEGIN
  IF NULLIF(p_id, '') IS NULL OR NOT pg_input_is_valid(p_id, 'uuid') THEN
    RETURN NULL;
  END IF;
  v_run_org := public.resolve_workflow_context_org_id(p_run.context, p_run.workflow_template_id);
  IF p_table = 'public.workflow_runs'::regclass THEN
    SELECT public.resolve_workflow_context_org_id(r.context, r.workflow_template_id) INTO v_record_org FROM public.workflow_runs r WHERE r.id = p_id::uuid;
  ELSE
    EXECUTE format('SELECT t.organization_id FROM %s t WHERE t.id = $1', p_table) INTO v_record_org USING p_id::uuid;
  END IF;
  -- Only the platform starts a run of the platform organization, and such a run may serve any organization.
  IF v_record_org = v_run_org OR v_record_org IS NOT NULL AND v_run_org = '00000000-0000-0000-0000-000000000000' THEN
    RETURN p_id::uuid;
  END IF;
  RETURN NULL;
END;
$function$;
REVOKE ALL ON FUNCTION public.workflow_run_record_id_v1(public.workflow_runs, regclass, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.workflow_run_record_id_v1(public.workflow_runs, regclass, text) TO service_role;
COMMENT ON FUNCTION public.workflow_run_record_id_v1(public.workflow_runs, regclass, text) IS
  'The id, when it names a record of this table in the organization of the workflow run. Otherwise nothing.';

CREATE OR REPLACE FUNCTION public.geocoding_extract_context(p_run workflow_runs)
 RETURNS TABLE(organization_id uuid, client_id uuid, sender_id uuid, shipment_id uuid, address_id uuid)
 LANGUAGE plpgsql
AS $function$
DECLARE
    v_context JSONB := COALESCE(p_run.context, '{}'::jsonb);
    v_shipment_id UUID;
    v_address_id UUID;
    v_org UUID;
    v_client UUID;
    v_sender UUID;
    v_addr UUID;
    v_context_org UUID;
    v_context_client UUID;
    v_context_sender UUID;
BEGIN
    v_shipment_id := COALESCE(
        public.workflow_run_record_id_v1(p_run, 'public.shipments', v_context->>'shipment_id'),
        public.workflow_run_record_id_v1(p_run, 'public.shipments', v_context->'shipment'->>'id'),
        public.workflow_run_record_id_v1(p_run, 'public.shipments', v_context->'transformed_payload'->>'shipment_id'),
        public.workflow_run_record_id_v1(p_run, 'public.shipments', v_context->'transformed_payload'->'shipment'->>'id')
    );

    v_address_id := COALESCE(
        public.workflow_run_record_id_v1(p_run, 'public.addresses', v_context->>'address_id'),
        public.workflow_run_record_id_v1(p_run, 'public.addresses', v_context->'shipment'->>'destination_address_id'),
        public.workflow_run_record_id_v1(p_run, 'public.addresses', v_context->'shipment'->>'address_id'),
        public.workflow_run_record_id_v1(p_run, 'public.addresses', v_context->'transformed_payload'->'shipment'->>'destination_address_id'),
        public.workflow_run_record_id_v1(p_run, 'public.addresses', v_context->'transformed_payload'->'shipment'->>'address_id')
    );

    v_context_org := NULLIF(v_context->>'organization_id', '')::UUID;
    v_context_client := NULLIF(v_context->>'client_id', '')::UUID;
    v_context_sender := NULLIF(v_context->>'sender_id', '')::UUID;

    IF v_shipment_id IS NOT NULL THEN
        SELECT
            s.organization_id,
            s.client_id,
            s.sender_id,
            s.destination_address_id
        INTO v_org, v_client, v_sender, v_addr
        FROM public.shipments s
        WHERE s.id = v_shipment_id;
    ELSIF v_address_id IS NOT NULL THEN
        SELECT
            s.id,
            s.organization_id,
            s.client_id,
            s.sender_id,
            s.destination_address_id
        INTO v_shipment_id, v_org, v_client, v_sender, v_addr
        FROM public.shipments s
        WHERE s.destination_address_id = v_address_id
          AND (v_context_client IS NULL OR s.client_id = v_context_client)
        ORDER BY s.created_at DESC NULLS LAST
        LIMIT 1;
    END IF;

    v_org := COALESCE(v_org, v_context_org);
    v_client := COALESCE(v_client, v_context_client);
    v_sender := COALESCE(v_sender, v_context_sender);
    v_addr := COALESCE(v_addr, v_address_id);

    RETURN QUERY
    SELECT
        v_org,
        v_client,
        v_sender,
        v_shipment_id,
        v_addr;
END;
$function$;

CREATE OR REPLACE FUNCTION public.geocoding_extract_policy_context_v1(p_run workflow_runs)
 RETURNS TABLE(organization_id uuid, client_id uuid, sender_id uuid, shipment_id uuid, address_id uuid, webhook_source_id uuid)
 LANGUAGE plpgsql
AS $function$
DECLARE
    v_context JSONB := COALESCE(p_run.context, '{}'::jsonb);
    v_shipment_id UUID;
    v_address_id UUID;
    v_source_id UUID;
    v_org UUID;
    v_client UUID;
    v_sender UUID;
    v_addr UUID;
    v_context_org UUID;
    v_context_client UUID;
    v_context_sender UUID;
    v_source_org UUID;
    v_source_client UUID;
    v_source_sender UUID;
BEGIN
    v_shipment_id := COALESCE(
        public.workflow_run_record_id_v1(p_run, 'public.shipments', v_context->>'shipment_id'),
        public.workflow_run_record_id_v1(p_run, 'public.shipments', v_context->'shipment'->>'id'),
        public.workflow_run_record_id_v1(p_run, 'public.shipments', v_context->'transformed_payload'->>'shipment_id'),
        public.workflow_run_record_id_v1(p_run, 'public.shipments', v_context->'transformed_payload'->'shipment'->>'id')
    );

    v_address_id := COALESCE(
        public.workflow_run_record_id_v1(p_run, 'public.addresses', v_context->>'address_id'),
        public.workflow_run_record_id_v1(p_run, 'public.addresses', v_context->'shipment'->>'destination_address_id'),
        public.workflow_run_record_id_v1(p_run, 'public.addresses', v_context->'shipment'->>'address_id'),
        public.workflow_run_record_id_v1(p_run, 'public.addresses', v_context->'transformed_payload'->'shipment'->>'destination_address_id'),
        public.workflow_run_record_id_v1(p_run, 'public.addresses', v_context->'transformed_payload'->'shipment'->>'address_id')
    );

    v_source_id := COALESCE(
        NULLIF(v_context->>'webhook_source_id', '')::UUID,
        NULLIF(v_context->>'source_id', '')::UUID,
        NULLIF(v_context->'webhook'->>'source_id', '')::UUID,
        public.workflow_run_record_id_v1(p_run, 'public.webhook_sources', v_context->'transformed_payload'->>'webhook_source_id'),
        public.workflow_run_record_id_v1(p_run, 'public.webhook_sources', v_context->'transformed_payload'->>'source_id')
    );

    v_context_org := NULLIF(v_context->>'organization_id', '')::UUID;
    v_context_client := NULLIF(v_context->>'client_id', '')::UUID;
    v_context_sender := NULLIF(v_context->>'sender_id', '')::UUID;

    IF v_shipment_id IS NOT NULL THEN
        SELECT
            s.organization_id,
            s.client_id,
            s.sender_id,
            s.destination_address_id
        INTO v_org, v_client, v_sender, v_addr
        FROM public.shipments s
        WHERE s.id = v_shipment_id;
    ELSIF v_address_id IS NOT NULL THEN
        SELECT
            s.id,
            s.organization_id,
            s.client_id,
            s.sender_id,
            s.destination_address_id
        INTO v_shipment_id, v_org, v_client, v_sender, v_addr
        FROM public.shipments s
        WHERE s.destination_address_id = v_address_id
          AND (v_context_client IS NULL OR s.client_id = v_context_client)
        ORDER BY s.created_at DESC NULLS LAST
        LIMIT 1;
    END IF;

    IF v_source_id IS NOT NULL THEN
        SELECT
            ws.organization_id,
            s.client_id,
            ws.sender_id
        INTO v_source_org, v_source_client, v_source_sender
        FROM public.webhook_sources ws
        LEFT JOIN public.senders s ON s.id = ws.sender_id
        WHERE ws.id = public.workflow_run_record_id_v1(p_run, 'public.webhook_sources', v_source_id::text);

        IF v_source_org IS NULL THEN
            RAISE EXCEPTION 'geocoding_extract_context: webhook_source_id % not found', v_source_id
                USING ERRCODE = '23503';
        END IF;

        IF v_org IS NOT NULL AND v_source_org <> v_org THEN
            RAISE EXCEPTION 'geocoding_extract_context: source organization does not match workflow context'
                USING ERRCODE = '23514';
        END IF;
        IF v_sender IS NOT NULL AND v_source_sender IS NOT NULL AND v_source_sender <> v_sender THEN
            RAISE EXCEPTION 'geocoding_extract_context: source sender does not match shipment sender'
                USING ERRCODE = '23514';
        END IF;
        IF v_client IS NOT NULL AND v_source_client IS NOT NULL AND v_source_client <> v_client THEN
            RAISE EXCEPTION 'geocoding_extract_context: source client does not match shipment client'
                USING ERRCODE = '23514';
        END IF;
    END IF;

    v_org := COALESCE(v_org, v_context_org, v_source_org);
    v_client := COALESCE(v_client, v_context_client, v_source_client);
    v_sender := COALESCE(v_sender, v_context_sender, v_source_sender);
    v_addr := COALESCE(v_addr, v_address_id);

    RETURN QUERY
    SELECT
        v_org,
        v_client,
        v_sender,
        v_shipment_id,
        v_addr,
        v_source_id;
END;
$function$;

CREATE OR REPLACE FUNCTION workflow_handlers.execute_shipment_created_notification_v1(p_step workflow_run_steps, p_run workflow_runs, p_operation_result jsonb DEFAULT '{}'::jsonb)
 RETURNS workflow_handler_response
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'workflow_handlers', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_ctx JSONB := COALESCE(p_run.context, '{}'::jsonb);
  v_meta JSONB := COALESCE(v_ctx->'payload'->'resource'->'metadata', '{}'::jsonb);
  v_shipment_id UUID := COALESCE(
    NULLIF(v_ctx#>>'{shipment,id}', '')::UUID,
    NULLIF(v_ctx->>'shipment_id', '')::UUID,
    NULLIF(v_ctx->>'planned_shipment_id', '')::UUID,
    NULLIF(v_ctx#>>'{workflow,context_patch,shipment,id}', '')::UUID
  );
  v_org_id UUID := NULL;
  v_client_id UUID := NULL;
  v_sender_id UUID := NULL;
  v_recipient_id UUID := NULL;
  v_settings RECORD;
  v_settings_resolution_id UUID := NULL;
  v_scope_path JSONB := '[]'::jsonb;
  v_shipment RECORD;
  v_recipient RECORD;
  v_policy JSONB := '{}'::jsonb;
  v_render_context JSONB := '{}'::jsonb;
  v_tracking_link_base TEXT := 'https://nzxmhryhtqlzoshjkyozkpup.example.invalid';
  v_tracking_link_path TEXT := '/track/';
  v_tracking_link TEXT := NULL;
  v_message_template TEXT := 'Your shipment {{tracking_number}} is ready. Track it here: {{tracking_link}}';
  v_message TEXT := NULL;
  v_priority INT := 80;
  v_max_retries INT := 3;
  v_enabled BOOLEAN := TRUE;
  v_channel TEXT := 'sms';
  v_outbound_id UUID := NULL;
  v_decision_outcome TEXT := 'skipped';
  v_decision_reason TEXT := NULL;
  v_corr UUID := NULL;
  v_response public.workflow_handler_response;
BEGIN
  BEGIN
    v_corr := NULLIF(v_ctx->>'correlation_id', '')::UUID;
  EXCEPTION
    WHEN others THEN
      v_corr := NULL;
  END;

  IF v_shipment_id IS NULL THEN
    v_response.status := 'completed';
    v_response.operation_result := jsonb_build_object('queued', FALSE, 'reason', 'shipment_missing');
    RETURN v_response;
  END IF;

  SELECT s.id, s.organization_id, s.client_id, s.sender_id, s.tracking_number, s.recipient_id, s.metadata
    INTO v_shipment
    FROM public.shipments s
   WHERE s.id = public.workflow_run_record_id_v1(p_run, 'public.shipments', v_shipment_id::text)
   LIMIT 1;

  IF v_shipment.id IS NULL THEN
    v_response.status := 'completed';
    v_response.operation_result := jsonb_build_object('queued', FALSE, 'reason', 'shipment_not_found');
    RETURN v_response;
  END IF;

  v_org_id := v_shipment.organization_id;
  v_client_id := v_shipment.client_id;
  v_sender_id := v_shipment.sender_id;
  v_recipient_id := COALESCE(
    v_shipment.recipient_id,
    public.workflow_run_record_id_v1(p_run, 'public.recipients', v_meta->>'recipient_id'),
    public.workflow_run_record_id_v1(p_run, 'public.recipients', v_ctx->>'recipient_id'),
    public.workflow_run_record_id_v1(p_run, 'public.recipients', v_ctx#>>'{workflow,context_patch,shipment,recipient_id}')
  );

  IF v_shipment.recipient_id IS NULL AND v_recipient_id IS NOT NULL THEN
    UPDATE public.shipments
       SET recipient_id = v_recipient_id,
           updated_at = now()
     WHERE id = v_shipment_id
       AND recipient_id IS NULL;
  END IF;

  SELECT r.id, NULLIF(btrim(r.name), '') AS name, NULLIF(btrim(r.email), '') AS email, NULLIF(btrim(r.phone_number), '') AS phone_number
    INTO v_recipient
    FROM public.recipients r
   WHERE r.id = v_recipient_id
   LIMIT 1;

  v_render_context := jsonb_strip_nulls(jsonb_build_object(
    'shipment_id', v_shipment_id,
    'tracking_number', v_shipment.tracking_number,
    'tracking_link', NULL,
    'recipient_id', v_recipient_id,
    'recipient_name', v_recipient.name,
    'organization_id', v_org_id,
    'client_id', v_client_id,
    'sender_id', v_sender_id
  ));

  SELECT *
    INTO v_settings
    FROM public.resolve_settings_row_from_context(
      'shipment_created_notification_policy',
      jsonb_strip_nulls(jsonb_build_object(
        'organization_id', v_org_id,
        'client_id', v_client_id,
        'sender_id', v_sender_id
      ))
    )
   LIMIT 1;

  IF v_settings.settings_id IS NOT NULL THEN
    v_scope_path := COALESCE(v_settings.scope_path, '[]'::jsonb);
    v_settings_resolution_id := public.log_settings_resolution(
      p_organization_id := v_org_id,
      p_category := 'shipment_created_notification_policy',
      p_winning_scope_type := v_settings.scope_type,
      p_winning_scope_id := v_settings.scope_id,
      p_winning_settings_id := v_settings.settings_id,
      p_winning_settings_version_id := v_settings.settings_version_id,
      p_winning_version := v_settings.version,
      p_scope_path := v_scope_path,
      p_inputs := jsonb_strip_nulls(jsonb_build_object(
        'organization_id', v_org_id,
        'client_id', v_client_id,
        'sender_id', v_sender_id,
        'shipment_id', v_shipment_id
      )),
      p_merge_notes := NULL
    );

    v_policy := COALESCE(v_settings.value, '{}'::jsonb);
    BEGIN
      v_enabled := COALESCE(NULLIF(v_policy->>'enabled', '')::BOOLEAN, TRUE);
    EXCEPTION
      WHEN others THEN
        v_enabled := TRUE;
    END;
    BEGIN
      v_priority := COALESCE(NULLIF(v_policy->>'priority', '')::INT, v_priority);
    EXCEPTION
      WHEN others THEN
        v_priority := 80;
    END;
    BEGIN
      v_max_retries := COALESCE(NULLIF(v_policy->>'max_retries', '')::INT, v_max_retries);
    EXCEPTION
      WHEN others THEN
        v_max_retries := 3;
    END;

    v_channel := lower(COALESCE(NULLIF(btrim(v_policy->>'channel'), ''), 'sms'));
    v_tracking_link_base := COALESCE(NULLIF(btrim(v_policy->>'tracking_link_base_url'), ''), v_tracking_link_base);
    v_tracking_link_path := COALESCE(NULLIF(btrim(v_policy->>'tracking_link_path'), ''), v_tracking_link_path);
    v_message_template := COALESCE(NULLIF(v_policy->>'message_template', ''), v_message_template);
  END IF;

  IF NOT v_enabled THEN
    v_decision_outcome := 'skipped';
    v_decision_reason := 'policy_disabled';
  ELSIF v_channel <> 'sms' THEN
    v_decision_outcome := 'skipped';
    v_decision_reason := 'unsupported_channel';
  ELSIF v_recipient_id IS NULL THEN
    v_decision_outcome := 'skipped';
    v_decision_reason := 'recipient_missing';
  ELSIF v_recipient.id IS NULL THEN
    v_decision_outcome := 'skipped';
    v_decision_reason := 'recipient_not_found';
  ELSIF v_recipient.phone_number IS NULL THEN
    v_decision_outcome := 'skipped';
    v_decision_reason := 'recipient_phone_missing';
  ELSE
    v_tracking_link := rtrim(v_tracking_link_base, '/') || '/' || ltrim(v_tracking_link_path, '/');
    v_render_context := jsonb_strip_nulls(v_render_context || jsonb_build_object('tracking_link', v_tracking_link));
    v_message := trim(both '"' FROM public.render_template(to_jsonb(v_message_template), v_render_context)::text);
    IF v_message IS NULL OR btrim(v_message) = '' THEN
      v_decision_outcome := 'skipped';
      v_decision_reason := 'message_template_empty';
    ELSE
      BEGIN
        INSERT INTO public.outbound_calls (
          call_type,
          target_type,
          target_id,
          method,
          url,
          headers,
          body,
          priority,
          max_retries,
          context,
          correlation_id,
          shipment_id
        )
        VALUES (
          'comms_sms',
          'recipient',
          v_recipient_id,
          'POST',
          'comms://sms',
          '{}'::jsonb,
          jsonb_strip_nulls(jsonb_build_object(
            'stage', 'shipment_created',
            'message', v_message,
            'tracking_number', v_shipment.tracking_number,
            'tracking_link', v_tracking_link,
            'shipment_id', v_shipment_id,
            'recipient_id', v_recipient_id,
            'payload', jsonb_strip_nulls(jsonb_build_object(
              'shipment_id', v_shipment_id,
              'tracking_number', v_shipment.tracking_number,
              'tracking_link', v_tracking_link
            ))
          )),
          GREATEST(COALESCE(v_priority, 80), 0),
          GREATEST(COALESCE(v_max_retries, 3), 0),
          jsonb_strip_nulls(jsonb_build_object(
            'source', 'shipment_created_notification',
            'workflow_run_id', p_run.id,
            'workflow_run_step_id', p_step.id,
            'settings_resolution_id', v_settings_resolution_id
          )),
          v_corr,
          v_shipment_id
        )
        RETURNING id INTO v_outbound_id;

        v_decision_outcome := 'queued';
        v_decision_reason := 'shipment_created_notification_enqueued';
      EXCEPTION
        WHEN others THEN
          v_decision_outcome := 'failed';
          v_decision_reason := SQLERRM;
      END;
    END IF;
  END IF;

  BEGIN
    PERFORM public.log_decision(
      p_organization_id := v_org_id,
      p_decision_category := 'outbound_call',
      p_resource_type := 'shipment',
      p_resource_id := v_shipment_id,
      p_decision_point := 'shipment_created_notification',
      p_decision_outcome := v_decision_outcome,
      p_performed_by_system := 'workflow_handlers.execute_shipment_created_notification_v1',
      p_correlation_id := v_corr,
      p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
        'shipment_id', v_shipment_id,
        'tracking_number', v_shipment.tracking_number,
        'tracking_link', v_tracking_link,
        'recipient_id', v_recipient_id,
        'channel', 'sms',
        'outbound_call_id', v_outbound_id,
        'settings_resolution_id', v_settings_resolution_id
      )),
      p_decision_reason := v_decision_reason,
      p_settings_resolution_id := v_settings_resolution_id
    );
  EXCEPTION
    WHEN others THEN
      NULL;
  END;

  v_response.status := 'completed';
  v_response.operation_result := jsonb_strip_nulls(jsonb_build_object(
    'queued', v_decision_outcome = 'queued',
    'channel', 'sms',
    'outbound_call_id', v_outbound_id,
    'tracking_number', v_shipment.tracking_number,
    'tracking_link', v_tracking_link,
    'recipient_id', v_recipient_id,
    'reason', CASE WHEN v_decision_outcome = 'queued' THEN NULL ELSE v_decision_reason END
  ));
  v_response.context_patch := jsonb_build_object('shipment_created_notification', v_response.operation_result);
  RETURN v_response;
END;
$function$;

CREATE OR REPLACE FUNCTION workflow_handlers.execute_label_job_v1(p_step workflow_run_steps, p_run workflow_runs, p_operation_result jsonb DEFAULT '{}'::jsonb)
 RETURNS workflow_handler_response
 LANGUAGE plpgsql
AS $function$
DECLARE
    v_metadata JSONB := COALESCE(p_step.metadata, '{}'::jsonb);
    v_action TEXT := COALESCE(NULLIF(v_metadata->>'action', ''), CASE
        WHEN p_step.operation_name = 'wait_for_label_job' THEN 'wait'
        ELSE 'enqueue'
    END);
    v_label_type TEXT;
    v_shipment_id UUID;
    v_shipment_box_id UUID;
    v_label_job_id UUID;
    v_label_record label_jobs%ROWTYPE;
    v_poll_seconds INT;
    v_max_wait_seconds INT;
    v_total_wait INT;
    v_now TIMESTAMPTZ := now();
    v_context JSONB;
    v_response public.workflow_handler_response;
    v_label_jobs JSONB;
    v_defaults JSONB;
    v_policy_ctx JSONB;
    v_default_poll INT;
    v_default_max_wait INT;
BEGIN
    IF v_action = 'enqueue' THEN
        v_label_type := COALESCE(NULLIF(v_metadata->>'label_type', ''), 'shipping');

        v_shipment_id := COALESCE(
            public.workflow_run_record_id_v1(p_run, 'public.shipments', p_run.context->>'shipment_id'),
            public.workflow_run_record_id_v1(p_run, 'public.shipments', p_run.context->'transformed_payload'->>'shipment_id'),
            public.workflow_run_record_id_v1(p_run, 'public.shipments', p_run.context->'transformed_payload'->'shipment'->>'id'),
            public.workflow_run_record_id_v1(p_run, 'public.shipments', p_run.context->'shipment'->>'id')
        );

        v_shipment_box_id := COALESCE(
            public.workflow_run_record_id_v1(p_run, 'public.shipment_boxes', p_run.context->>'shipment_box_id'),
            public.workflow_run_record_id_v1(p_run, 'public.shipment_boxes', p_run.context->'transformed_payload'->>'shipment_box_id'),
            public.workflow_run_record_id_v1(p_run, 'public.shipment_boxes', p_run.context->'transformed_payload'->'box'->>'id'),
            public.workflow_run_record_id_v1(p_run, 'public.shipment_boxes', p_run.context->'shipment_box'->>'id')
        );

        IF v_shipment_id IS NULL THEN
            RAISE EXCEPTION 'execute_label_job_v1: shipment_id not available in workflow context for run %', p_step.workflow_run_id;
        END IF;

        v_label_job_id := request_label_generation(
            v_shipment_id,
            v_label_type,
            NULL,
            COALESCE(NULLIF(v_metadata->>'requested_source', ''), 'workflow'),
            v_shipment_box_id,
            COALESCE(NULLIF(v_metadata->>'job_purpose', ''), 'primary')
        );

        v_label_jobs := COALESCE(p_run.context->'label_jobs', '[]'::jsonb)
            || jsonb_build_object(
                'label_job_id', v_label_job_id,
                'label_type', v_label_type,
                'workflow_step_id', p_step.workflow_template_step_id,
                'created_at', v_now
            );

        v_context := jsonb_set(
            COALESCE(p_run.context, '{}'::jsonb),
            '{label_jobs}',
            v_label_jobs,
            TRUE
        );

        v_response.status := 'completed';
        v_response.operation_result := jsonb_build_object(
            'status', 'queued',
            'label_job_id', v_label_job_id,
            'label_type', v_label_type,
            'shipment_id', v_shipment_id,
            'shipment_box_id', v_shipment_box_id
        );
        v_response.context_patch := v_context;

        RETURN v_response;
    END IF;

    IF v_action <> 'wait' THEN
        RAISE EXCEPTION 'execute_label_job_v1: unsupported action %', v_action;
    END IF;

    SELECT (operation_result->>'label_job_id')::UUID
    INTO v_label_job_id
    FROM workflow_run_steps
    WHERE workflow_run_id = p_step.workflow_run_id
      AND sequence_order < p_step.sequence_order
      AND operation_name = 'generate_label_job'
    ORDER BY sequence_order DESC
    LIMIT 1;

    IF v_label_job_id IS NULL THEN
        v_label_job_id := NULLIF(v_metadata->>'label_job_id', '')::UUID;
    END IF;

    IF v_label_job_id IS NULL THEN
        RAISE EXCEPTION 'execute_label_job_v1: label_job_id not found for run %', p_step.workflow_run_id;
    END IF;

    SELECT *
    INTO v_label_record
    FROM label_jobs
    WHERE id = public.workflow_run_record_id_v1(p_run, 'public.label_jobs', v_label_job_id::text);

    IF NOT FOUND THEN
        RAISE EXCEPTION 'execute_label_job_v1: label job % missing for workflow run %', v_label_job_id, p_step.workflow_run_id;
    END IF;

    v_policy_ctx := jsonb_strip_nulls(jsonb_build_object(
        'organization_id', v_label_record.organization_id,
        'client_id', v_label_record.client_id,
        'sender_id', COALESCE(p_run.context->>'sender_id', NULL),
        'webhook_source_id', COALESCE(p_run.context->>'webhook_source_id', NULL)
    ));

    SELECT value
      INTO v_defaults
      FROM public.resolve_settings_row_from_context('workflow_defaults', v_policy_ctx)
     LIMIT 1;

    IF v_defaults IS NULL THEN
        v_defaults := public.resolve_settings('workflow_defaults', 'global', NULL);
    END IF;

    BEGIN
      v_default_poll := NULLIF(v_defaults->>'poll_seconds', '')::INT;
    EXCEPTION
      WHEN others THEN
        v_default_poll := NULL;
    END;

    BEGIN
      v_default_max_wait := NULLIF(v_defaults->>'max_wait_seconds', '')::INT;
    EXCEPTION
      WHEN others THEN
        v_default_max_wait := NULL;
    END;

    IF v_default_poll IS NULL OR v_default_max_wait IS NULL THEN
        RAISE EXCEPTION 'execute_label_job_v1: workflow_defaults poll/max_wait missing';
    END IF;

    v_poll_seconds := COALESCE(NULLIF(v_metadata->>'poll_interval_seconds', '')::INT, v_default_poll);
    v_max_wait_seconds := COALESCE(NULLIF(v_metadata->>'max_wait_seconds', '')::INT, v_default_max_wait);
    v_total_wait := GREATEST(0, (extract(epoch FROM (v_now - p_step.enqueued_at)))::INT);

    IF v_label_record.status = 'succeeded' THEN
        v_response.status := 'completed';
        v_response.operation_result := jsonb_build_object(
            'status', v_label_record.status,
            'label_job_id', v_label_record.id,
            'file_url', v_label_record.output_file_url,
            'renderer_metadata', v_label_record.renderer_metadata
        );
        RETURN v_response;
    ELSIF v_label_record.status = 'failed' THEN
        v_response.status := 'failed';
        v_response.workflow_status := 'failed';
        v_response.last_error := COALESCE(v_label_record.error_reason, 'label_generation_failed');
        v_response.operation_result := jsonb_build_object(
            'status', v_label_record.status,
            'label_job_id', v_label_record.id,
            'error_reason', v_label_record.error_reason
        );
        RETURN v_response;
    ELSIF v_total_wait >= v_max_wait_seconds THEN
        v_response.status := 'failed';
        v_response.workflow_status := 'failed';
        v_response.last_error := 'label_generation_timeout';
        v_response.operation_result := jsonb_build_object(
            'status', v_label_record.status,
            'label_job_id', v_label_record.id,
            'error_reason', 'timeout'
        );
        RETURN v_response;
    ELSE
        v_response.status := 'pending';
        v_response.next_run_at := v_now + make_interval(secs => GREATEST(v_poll_seconds, 15));
        v_response.retry_attempt := LEAST(p_step.retry_attempt + 1, p_step.max_retries);
        v_response.operation_result := jsonb_build_object(
            'status', v_label_record.status,
            'label_job_id', v_label_record.id,
            'next_poll_seconds', GREATEST(v_poll_seconds, 15)
        );
        RETURN v_response;
    END IF;
END;
$function$;

CREATE OR REPLACE FUNCTION workflow_handlers.execute_manual_review_assign_v1(p_step workflow_run_steps, p_run workflow_runs, p_operation_result jsonb DEFAULT '{}'::jsonb)
 RETURNS workflow_handler_response
 LANGUAGE plpgsql
 SET search_path TO 'public', 'workflow_handlers', 'pg_temp'
AS $function$
DECLARE
    v_ctx JSONB := COALESCE(p_run.context, '{}'::jsonb);
    v_org UUID := COALESCE(NULLIF(v_ctx->>'organization_id', '')::UUID, current_user_org_id());
    v_task_id UUID;
    v_task_id_text TEXT := COALESCE(
        p_operation_result->>'manual_review_task_id',
        p_step.operation_result->>'manual_review_task_id',
        v_ctx->>'manual_review_task_id'
    );
    v_assigned_to UUID;
    v_assigned_to_text TEXT := COALESCE(p_operation_result->>'assigned_to', p_step.metadata->>'assigned_to');
    v_policy_row RECORD;
    v_defaults JSONB;
    v_poll_seconds INT := NULL;
    v_poll_min INT := NULL;
    v_poll_max INT := NULL;
    v_resp workflow_handler_response;
BEGIN
    PERFORM set_config('search_path', 'public, workflow_handlers, pg_temp', true);

    IF v_task_id_text IS NOT NULL AND btrim(v_task_id_text) <> '' THEN
        v_task_id := v_task_id_text::UUID;
    END IF;
    IF v_task_id IS NULL THEN
        RAISE EXCEPTION 'manual_review_assign: manual_review_task_id missing';
    END IF;

    IF v_assigned_to_text IS NOT NULL AND btrim(v_assigned_to_text) <> '' THEN
        v_assigned_to := v_assigned_to_text::UUID;
    ELSE
        v_assigned_to := NULL;
    END IF;

    IF v_assigned_to IS NULL THEN
        SELECT *
          INTO v_policy_row
          FROM public.resolve_settings_row_from_context('workflow_defaults', v_ctx)
         LIMIT 1;
        v_defaults := v_policy_row.value;
        IF v_defaults IS NULL THEN
          v_defaults := public.resolve_settings('workflow_defaults', 'global', NULL);
        END IF;
        IF v_defaults IS NULL THEN
          RAISE EXCEPTION 'workflow_defaults_missing';
        END IF;

        BEGIN
          v_poll_seconds := NULLIF(v_defaults->>'poll_seconds', '')::INT;
        EXCEPTION
          WHEN others THEN
            v_poll_seconds := NULL;
        END;
        IF v_poll_seconds IS NULL THEN
          RAISE EXCEPTION 'workflow_defaults.poll_seconds missing';
        END IF;

        BEGIN
          v_poll_min := NULLIF(v_defaults->>'poll_seconds_min', '')::INT;
        EXCEPTION
          WHEN others THEN
            v_poll_min := NULL;
        END;
        BEGIN
          v_poll_max := NULLIF(v_defaults->>'poll_seconds_max', '')::INT;
        EXCEPTION
          WHEN others THEN
            v_poll_max := NULL;
        END;

        v_poll_min := COALESCE(v_poll_min, v_poll_seconds);
        v_poll_max := COALESCE(v_poll_max, v_poll_seconds);
        v_poll_seconds := LEAST(GREATEST(v_poll_seconds, v_poll_min), v_poll_max);

        v_resp.status := 'pending';
        v_resp.retry_attempt := LEAST(p_step.retry_attempt + 1, p_step.max_retries);
        v_resp.next_run_at := now() + make_interval(secs => v_poll_seconds);
        v_resp.operation_result := jsonb_strip_nulls(jsonb_build_object(
          'assigned', FALSE,
          'reason', 'assigned_to_missing',
          'next_poll_seconds', v_poll_seconds
        ));
        RETURN v_resp;
    END IF;

    UPDATE manual_review_tasks
    SET status = 'assigned',
        assigned_to = v_assigned_to,
        updated_at = now()
    WHERE id = public.workflow_run_record_id_v1(p_run, 'public.manual_review_tasks', v_task_id::text);

    PERFORM log_decision(
        p_organization_id := v_org,
        p_decision_category := 'manual_review',
        p_resource_type := 'manual_review_task',
        p_resource_id := v_task_id,
        p_decision_point := 'assign_task',
        p_decision_outcome := 'assigned',
        p_performed_by_system := 'workflow_engine',
        p_correlation_id := NULL,
        p_decision_inputs := jsonb_build_object('assigned_to', v_assigned_to),
        p_decision_reason := NULL
    );

    v_resp.status := 'completed';
    v_resp.operation_result := jsonb_build_object('manual_review_task_id', v_task_id, 'assigned_to', v_assigned_to);
    RETURN v_resp;
END;
$function$;

CREATE OR REPLACE FUNCTION workflow_handlers.execute_manual_review_resolve_v1(p_step workflow_run_steps, p_run workflow_runs, p_operation_result jsonb DEFAULT '{}'::jsonb)
 RETURNS workflow_handler_response
 LANGUAGE plpgsql
 SET search_path TO 'public', 'workflow_handlers', 'pg_temp'
AS $function$
DECLARE
    v_ctx JSONB := COALESCE(p_run.context, '{}'::jsonb);
    v_org UUID := COALESCE(NULLIF(v_ctx->>'organization_id', '')::UUID, current_user_org_id());
    v_task_id UUID;
    v_task_id_text TEXT := COALESCE(
        p_operation_result->>'manual_review_task_id',
        p_step.operation_result->>'manual_review_task_id',
        v_ctx->>'manual_review_task_id'
    );
    v_resolution TEXT := COALESCE(NULLIF(p_operation_result->>'resolution_notes', ''), p_step.metadata->>'resolution_notes');
    v_assigned_to UUID;
    v_policy_row RECORD;
    v_defaults JSONB;
    v_poll_seconds INT := NULL;
    v_poll_min INT := NULL;
    v_poll_max INT := NULL;
    v_resp workflow_handler_response;
BEGIN
    PERFORM set_config('search_path', 'public, workflow_handlers, pg_temp', true);

    IF v_task_id_text IS NOT NULL AND btrim(v_task_id_text) <> '' THEN
        v_task_id := v_task_id_text::UUID;
    END IF;
    IF v_task_id IS NULL THEN
        RAISE EXCEPTION 'manual_review_resolve: manual_review_task_id missing';
    END IF;

    SELECT assigned_to
    INTO v_assigned_to
    FROM manual_review_tasks
    WHERE id = public.workflow_run_record_id_v1(p_run, 'public.manual_review_tasks', v_task_id::text);

    IF v_assigned_to IS NULL THEN
        SELECT *
          INTO v_policy_row
          FROM public.resolve_settings_row_from_context('workflow_defaults', v_ctx)
         LIMIT 1;
        v_defaults := v_policy_row.value;
        IF v_defaults IS NULL THEN
          v_defaults := public.resolve_settings('workflow_defaults', 'global', NULL);
        END IF;
        IF v_defaults IS NULL THEN
          RAISE EXCEPTION 'workflow_defaults_missing';
        END IF;

        BEGIN
          v_poll_seconds := NULLIF(v_defaults->>'poll_seconds', '')::INT;
        EXCEPTION
          WHEN others THEN
            v_poll_seconds := NULL;
        END;
        IF v_poll_seconds IS NULL THEN
          RAISE EXCEPTION 'workflow_defaults.poll_seconds missing';
        END IF;

        BEGIN
          v_poll_min := NULLIF(v_defaults->>'poll_seconds_min', '')::INT;
        EXCEPTION
          WHEN others THEN
            v_poll_min := NULL;
        END;
        BEGIN
          v_poll_max := NULLIF(v_defaults->>'poll_seconds_max', '')::INT;
        EXCEPTION
          WHEN others THEN
            v_poll_max := NULL;
        END;

        v_poll_min := COALESCE(v_poll_min, v_poll_seconds);
        v_poll_max := COALESCE(v_poll_max, v_poll_seconds);
        v_poll_seconds := LEAST(GREATEST(v_poll_seconds, v_poll_min), v_poll_max);

        v_resp.status := 'pending';
        v_resp.retry_attempt := LEAST(p_step.retry_attempt + 1, p_step.max_retries);
        v_resp.next_run_at := now() + make_interval(secs => v_poll_seconds);
        v_resp.operation_result := jsonb_strip_nulls(jsonb_build_object(
          'resolved', FALSE,
          'reason', 'assigned_to_missing',
          'next_poll_seconds', v_poll_seconds
        ));
        RETURN v_resp;
    END IF;

    UPDATE manual_review_tasks
    SET status = 'resolved',
        resolution_notes = COALESCE(v_resolution, resolution_notes),
        resolved_at = now(),
        updated_at = now()
    WHERE id = public.workflow_run_record_id_v1(p_run, 'public.manual_review_tasks', v_task_id::text);

    PERFORM log_decision(
        p_organization_id := v_org,
        p_decision_category := 'manual_review',
        p_resource_type := 'manual_review_task',
        p_resource_id := v_task_id,
        p_decision_point := 'resolve_task',
        p_decision_outcome := 'resolved',
        p_performed_by_system := 'workflow_engine',
        p_correlation_id := NULL,
        p_decision_inputs := jsonb_build_object('resolution_notes', v_resolution),
        p_decision_reason := NULL
    );

    v_resp.status := 'completed';
    v_resp.operation_result := jsonb_build_object('manual_review_task_id', v_task_id, 'resolution_notes', v_resolution);
    RETURN v_resp;
END;
$function$;

CREATE OR REPLACE FUNCTION workflow_handlers.execute_manual_review_wait_v1(p_step workflow_run_steps, p_run workflow_runs, p_operation_result jsonb DEFAULT '{}'::jsonb)
 RETURNS workflow_handler_response
 LANGUAGE plpgsql
AS $function$
DECLARE
    v_ctx JSONB := COALESCE(p_run.context, '{}'::jsonb);
    v_task_id_text TEXT := COALESCE(
      p_operation_result->>'manual_review_task_id',
      p_step.operation_result->>'manual_review_task_id',
      v_ctx->>'manual_review_task_id'
    );
    v_task_id UUID;
    v_poll_seconds INT := COALESCE(NULLIF(p_step.metadata->>'poll_interval_seconds', '')::INT, 60);
    v_task public.manual_review_tasks%ROWTYPE;
    v_resp workflow_handler_response;
BEGIN
    IF v_task_id_text IS NOT NULL AND btrim(v_task_id_text) <> '' THEN
        v_task_id := v_task_id_text::UUID;
    END IF;
    IF v_task_id IS NULL THEN
        RAISE EXCEPTION 'manual_review_wait: manual_review_task_id missing (workflow_run_id=% step_id=%)', p_run.id, p_step.id;
    END IF;

    SELECT * INTO v_task FROM public.manual_review_tasks mrt WHERE mrt.id = public.workflow_run_record_id_v1(p_run, 'public.manual_review_tasks', v_task_id::text);
    IF NOT FOUND THEN
        RAISE EXCEPTION 'manual_review_wait: manual_review_task_id % not found', v_task_id;
    END IF;

    IF v_task.metadata ? 'workflow_run_id'
       AND NULLIF(v_task.metadata->>'workflow_run_id', '')::UUID IS DISTINCT FROM p_run.id THEN
        RAISE EXCEPTION 'manual_review_wait: task % does not belong to workflow_run_id=%', v_task_id, p_run.id;
    END IF;

    IF v_poll_seconds < 0 THEN
      v_poll_seconds := 60;
    END IF;

    IF v_task.status <> 'resolved' THEN
        v_resp.status := 'pending';
        v_resp.next_run_at := now() + make_interval(secs => v_poll_seconds);
        v_resp.operation_result := jsonb_build_object('manual_review_task_id', v_task_id);
        RETURN v_resp;
    END IF;

    IF v_task.resolution_outcome IS NULL OR v_task.resolution_outcome NOT IN ('approved', 'rejected') THEN
        v_resp.status := 'failed';
        v_resp.last_error := 'manual_review_wait: resolved without supported resolution_outcome';
        v_resp.operation_result := jsonb_strip_nulls(jsonb_build_object(
          'manual_review_task_id', v_task_id,
          'resolution_outcome', v_task.resolution_outcome,
          'resolution_notes', v_task.resolution_notes
        ));
        RETURN v_resp;
    END IF;

    IF v_task.resolution_outcome = 'rejected'
       AND NOT COALESCE(p_step.metadata @> '{"complete_on_rejected":true}'::jsonb, false) THEN
        v_resp.status := 'failed';
        v_resp.last_error := COALESCE(v_task.resolution_notes, 'manual_review rejected');
        v_resp.operation_result := jsonb_strip_nulls(jsonb_build_object(
          'manual_review_task_id', v_task_id,
          'resolution_outcome', v_task.resolution_outcome,
          'resolution_notes', v_task.resolution_notes,
          'resolved_by', v_task.resolved_by,
          'resolved_at', v_task.resolved_at
        ));
        RETURN v_resp;
    END IF;

    v_resp.status := 'completed';
    v_resp.operation_result := jsonb_strip_nulls(jsonb_build_object(
      'manual_review_task_id', v_task_id,
      'resolution_outcome', v_task.resolution_outcome,
      'resolution_notes', v_task.resolution_notes,
      'resolved_by', v_task.resolved_by,
      'resolved_at', v_task.resolved_at
    ));
    v_resp.context_patch := jsonb_strip_nulls(jsonb_build_object(
      'manual_review', jsonb_build_object(
        'task_id', v_task_id,
        'outcome', v_task.resolution_outcome,
        'resolved_by', v_task.resolved_by,
        'resolved_at', v_task.resolved_at,
        'resolution_notes', v_task.resolution_notes
      )
    ));
    RETURN v_resp;
END;
$function$;

CREATE OR REPLACE FUNCTION workflow_handlers.execute_wait_for_workflow_v1(p_step workflow_run_steps, p_run workflow_runs, p_operation_result jsonb DEFAULT '{}'::jsonb)
 RETURNS workflow_handler_response
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'workflow_handlers', 'extensions', 'pg_temp'
AS $function$
DECLARE
    v_metadata JSONB := COALESCE(p_step.metadata, '{}'::jsonb);
    v_child_run_id UUID;
    v_child_run_id_metadata UUID;
    v_child_run workflow_runs%ROWTYPE;
    v_poll_seconds INT := NULL;
    v_poll_default INT := NULL;
    v_poll_min INT := NULL;
    v_poll_max INT := NULL;
    v_max_wait_seconds INT := COALESCE(NULLIF(v_metadata->>'max_wait_seconds', '')::INT, 900);
    v_elapsed_seconds INT := 0;
    v_policy_row RECORD;
    v_defaults JSONB;
    v_response workflow_handler_response;
    v_now TIMESTAMPTZ := now();
BEGIN
    PERFORM set_config('search_path', 'public, pg_temp', true);

    SELECT *
      INTO v_policy_row
      FROM public.resolve_settings_row_from_context('workflow_defaults', COALESCE(p_run.context, '{}'::jsonb))
     LIMIT 1;
    v_defaults := v_policy_row.value;
    IF v_defaults IS NULL THEN
      v_defaults := public.resolve_settings('workflow_defaults', 'global', NULL);
    END IF;

    BEGIN
      v_poll_seconds := NULLIF(v_metadata->>'poll_interval_seconds', '')::INT;
    EXCEPTION
      WHEN others THEN
        v_poll_seconds := NULL;
    END;
    BEGIN
      v_poll_default := NULLIF(v_defaults->>'poll_seconds', '')::INT;
    EXCEPTION
      WHEN others THEN
        v_poll_default := NULL;
    END;
    BEGIN
      v_poll_min := NULLIF(v_defaults->>'poll_seconds_min', '')::INT;
    EXCEPTION
      WHEN others THEN
        v_poll_min := NULL;
    END;
    BEGIN
      v_poll_max := NULLIF(v_defaults->>'poll_seconds_max', '')::INT;
    EXCEPTION
      WHEN others THEN
        v_poll_max := NULL;
    END;

    IF v_poll_seconds IS NULL THEN
      v_poll_seconds := COALESCE(v_poll_min, v_poll_default, 30);
    END IF;
    v_poll_min := COALESCE(v_poll_min, v_poll_seconds);
    v_poll_max := COALESCE(v_poll_max, v_poll_seconds);
    v_poll_seconds := LEAST(GREATEST(v_poll_seconds, v_poll_min), v_poll_max);

    SELECT
        (operation_result->>'child_workflow_run_id')::UUID,
        (metadata->>'child_workflow_run_id')::UUID
    INTO v_child_run_id, v_child_run_id_metadata
    FROM workflow_run_steps
    WHERE workflow_run_id = p_step.workflow_run_id
      AND sequence_order < p_step.sequence_order
      AND handler_key = 'start_workflow'
    ORDER BY sequence_order DESC
    LIMIT 1;

    IF v_child_run_id IS NULL THEN
        v_child_run_id := COALESCE(
            NULLIF(v_metadata->>'child_workflow_run_id', '')::UUID,
            NULLIF(p_operation_result->>'child_workflow_run_id', '')::UUID,
            NULLIF(p_run.context->>'latest_child_workflow_run_id', '')::UUID
        );
    END IF;

    IF v_child_run_id IS NULL THEN
        v_child_run_id := v_child_run_id_metadata;
    END IF;

    IF v_child_run_id IS NULL THEN
        SELECT id
        INTO v_child_run_id
        FROM workflow_runs
        WHERE metadata->>'started_by_run_id' = p_step.workflow_run_id::TEXT
          AND metadata->>'started_by_step_id' = p_step.workflow_template_step_id::TEXT
        ORDER BY created_at DESC
        LIMIT 1;
    END IF;

    IF v_child_run_id IS NULL THEN
        RAISE EXCEPTION 'execute_wait_for_workflow_v1: child workflow run id missing for step %', p_step.id;
    END IF;

    SELECT * INTO v_child_run FROM workflow_runs WHERE id = public.workflow_run_record_id_v1(p_run, 'public.workflow_runs', v_child_run_id::text);

    IF NOT FOUND THEN
        RAISE EXCEPTION 'execute_wait_for_workflow_v1: child workflow run % not found', v_child_run_id;
    END IF;

    IF p_step.operation_started_at IS NOT NULL THEN
        v_elapsed_seconds := GREATEST(0, (extract(epoch FROM (v_now - p_step.operation_started_at)))::INT);
    END IF;

    IF v_child_run.workflow_status = 'completed' THEN
        v_response.status := 'completed';
        v_response.operation_result := jsonb_build_object(
            'child_workflow_run_id', v_child_run_id,
            'status', v_child_run.workflow_status,
            'completed_at', v_child_run.completed_at
        );
        v_response.context_patch := jsonb_build_object(
            'latest_child_workflow_status', jsonb_build_object(
                'workflow_run_id', v_child_run_id,
                'status', v_child_run.workflow_status,
                'completed_at', v_child_run.completed_at
            )
        );
        RETURN v_response;
    ELSIF v_child_run.workflow_status IN ('failed', 'cancelled') THEN
        v_response.status := 'failed';
        v_response.workflow_status := 'failed';
        v_response.last_error := COALESCE(v_child_run.failure_reason, 'child_workflow_failed');
        v_response.operation_result := jsonb_build_object(
            'child_workflow_run_id', v_child_run_id,
            'status', v_child_run.workflow_status,
            'failure_reason', v_child_run.failure_reason
        );
        RETURN v_response;
    ELSIF v_elapsed_seconds >= v_max_wait_seconds THEN
        v_response.status := 'failed';
        v_response.workflow_status := 'failed';
        v_response.last_error := 'child_workflow_timeout';
        v_response.operation_result := jsonb_build_object(
            'child_workflow_run_id', v_child_run_id,
            'status', v_child_run.workflow_status,
            'timeout_seconds', v_max_wait_seconds
        );
        RETURN v_response;
    ELSE
        v_response.status := 'pending';
        v_response.retry_attempt := LEAST(p_step.retry_attempt + 1, p_step.max_retries);
        v_response.next_run_at := v_now + make_interval(secs => v_poll_seconds);
        v_response.operation_result := jsonb_build_object(
            'child_workflow_run_id', v_child_run_id,
            'status', v_child_run.workflow_status,
            'next_poll_seconds', v_poll_seconds
        );
        RETURN v_response;
    END IF;
END;
$function$;

COMMIT;
