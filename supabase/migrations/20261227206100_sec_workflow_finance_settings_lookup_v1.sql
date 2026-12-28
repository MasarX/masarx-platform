-- The finance and settings steps of a workflow use only records of the organization of their run.
-- Continues 20261227206000 with its helper workflow_run_record_id_v1:
--
--   * settlement_batch, finance_transfer, variance_gate and bank_statement_match find a settlement batch, a task and a cash
--     session only in the organization of the run, and a new batch belongs to it. Any other id counts as missing. The person
--     named in the history of a batch belongs to it too, or to the platform;
--   * settings_apply finds the review and the settings version there. The review must be the approval of exactly that
--     settings version by a person who did not ask for the change. A setting that belongs to no organization, such as a
--     platform default, needs two active people of the platform. The order check of 20261227193500 stays.
--
-- Bodies start from the live definitions. No signature, data or grant changes, so the prior release keeps working.
BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE OR REPLACE FUNCTION workflow_handlers.execute_settlement_batch_v1(p_step workflow_run_steps, p_run workflow_runs, p_operation_result jsonb DEFAULT '{}'::jsonb)
 RETURNS workflow_handler_response
 LANGUAGE plpgsql
AS $function$
DECLARE
  v_meta JSONB := COALESCE(p_step.metadata, '{}'::jsonb);
  v_ctx JSONB := COALESCE(p_run.context, '{}'::jsonb);

  v_action TEXT := lower(NULLIF(btrim(COALESCE(v_meta->>'action', '')), ''));
  v_payload_path TEXT := NULLIF(btrim(COALESCE(v_meta->>'payload_path', '')), '');
  v_context_key TEXT := COALESCE(NULLIF(btrim(COALESCE(v_meta->>'context_key', '')), ''), 'settlement');
  v_actor_system TEXT := COALESCE(NULLIF(btrim(COALESCE(v_meta->>'actor_system', '')), ''), 'workflow_engine');
  v_default_idempotency TEXT := format('workflow_run:%s:step:%s', p_run.id, p_step.id);

  v_input JSONB := '{}'::jsonb;
  v_candidate JSONB := NULL;

  v_settlement_batch_id UUID := NULL;
  v_settlement_event_id UUID := NULL;
  v_created BOOLEAN := NULL;

  v_attached BOOLEAN := NULL;
  v_to_status TEXT := NULLIF(btrim(COALESCE(v_meta->>'to_status', '')), '');
  v_status_reason TEXT := NULLIF(btrim(COALESCE(v_meta->>'status_reason', '')), '');

  v_batch public.settlement_batches%ROWTYPE;
  v_cod_summary JSONB := NULL;
  v_summary_patch JSONB := '{}'::jsonb;
  v_resp workflow_handler_response;

  v_run_org UUID := public.resolve_workflow_context_org_id(v_ctx, p_run.workflow_template_id);
  v_session_id UUID;
BEGIN
  IF v_action IS NULL THEN
    RAISE EXCEPTION 'settlement_batch: missing metadata.action (expected create|transition|attach_finance_event) (workflow_run_id=% step_id=%)', p_run.id, p_step.id;
  END IF;

  IF v_payload_path IS NOT NULL THEN
    v_candidate := public.safe_jsonpath_query_first(
      jsonb_build_object('context', v_ctx, 'operation_result', COALESCE(p_operation_result, '{}'::jsonb)),
      v_payload_path
    );
    IF v_candidate IS NOT NULL AND jsonb_typeof(v_candidate) = 'object' THEN
      v_input := v_candidate;
    ELSE
      v_input := '{}'::jsonb;
    END IF;
  ELSIF jsonb_typeof(v_meta->'payload') = 'object' THEN
    v_input := COALESCE(v_meta->'payload', '{}'::jsonb);
  ELSE
    v_input := v_ctx;
  END IF;

  IF jsonb_typeof(v_input->'payload') = 'object' THEN
    v_input := v_input || (v_input->'payload');
  END IF;

  IF jsonb_typeof(v_input) <> 'object' THEN
    RAISE EXCEPTION 'settlement_batch: input must be a JSON object (workflow_run_id=% step_id=%)', p_run.id, p_step.id;
  END IF;

  IF NULLIF(btrim(COALESCE(v_input->>'actor_system', '')), '') IS NULL THEN
    v_input := jsonb_set(v_input, '{actor_system}', to_jsonb(v_actor_system), TRUE);
  END IF;

  IF NULLIF(btrim(COALESCE(v_input->>'idempotency_key', '')), '') IS NULL THEN
    v_input := jsonb_set(v_input, '{idempotency_key}', to_jsonb(v_default_idempotency), TRUE);
  END IF;

  IF NULLIF(btrim(COALESCE(v_input->>'settlement_batch_id', '')), '') IS NULL
     AND NULLIF(btrim(COALESCE(v_ctx->>'settlement_batch_id', '')), '') IS NOT NULL THEN
    v_input := jsonb_set(v_input, '{settlement_batch_id}', to_jsonb(v_ctx->>'settlement_batch_id'), TRUE);
  END IF;

  -- The batch, the organization of a new one, the cash session and the acting person are those of the run. A run of the
  -- platform may serve an organization. A session of another organization counts as missing.
  v_session_id := public.mapping_studio_try_uuid_v1(COALESCE(v_input->>'ops_session_id', v_input->>'session_id'));
  v_input := (v_input - ARRAY['settlement_batch_id', 'ops_session_id', 'session_id', 'actor_user_id']) || jsonb_strip_nulls(jsonb_build_object(
    'settlement_batch_id', public.workflow_run_record_id_v1(p_run, 'public.settlement_batches', v_input->>'settlement_batch_id'),
    'organization_id', COALESCE(CASE WHEN v_run_org = '00000000-0000-0000-0000-000000000000' THEN public.mapping_studio_try_uuid_v1(v_input->>'organization_id') END, v_run_org),
    'actor_user_id', public.workflow_run_record_id_v1(p_run, 'public.users', v_input->>'actor_user_id'),
    'ops_session_id', CASE WHEN v_session_id IS NOT NULL THEN COALESCE(public.workflow_run_record_id_v1(p_run, 'public.ops_sessions', v_session_id::text), '00000000-0000-0000-0000-000000000000') END));

  IF v_action = 'create' THEN
    SELECT settlement_batch_id, settlement_event_id, created
      INTO v_settlement_batch_id, v_settlement_event_id, v_created
      FROM public.create_settlement_batch_v1(v_input)
      LIMIT 1;

    SELECT *
      INTO v_batch
      FROM public.settlement_batches sb
     WHERE sb.id = v_settlement_batch_id
     LIMIT 1;

    IF FOUND AND lower(COALESCE(v_batch.kind, '')) = 'cod' THEN
      v_cod_summary := public.compute_cod_payment_collection_summary_v1(
        v_batch.organization_id,
        v_batch.branch_id,
        v_batch.subject_type,
        v_batch.subject_id,
        v_batch.window_start_at,
        v_batch.window_end_at
      );

      v_summary_patch := jsonb_strip_nulls(jsonb_build_object(
        'payment_collection_summary', v_cod_summary,
        'expected_amount', v_cod_summary->'expected_amount',
        'collected_amount', v_cod_summary->'collected_amount',
        'variance_amount', v_cod_summary->'variance_amount',
        'currency', NULLIF(btrim(COALESCE(v_cod_summary->>'currency', '')), '')
      ));

      UPDATE public.settlement_batches sb
         SET metadata = COALESCE(sb.metadata, '{}'::jsonb) || v_summary_patch,
             updated_at = now()
       WHERE sb.id = v_settlement_batch_id
       RETURNING * INTO v_batch;
    END IF;

    v_resp.status := 'completed';
    v_resp.workflow_status := NULL;
    v_resp.operation_result := jsonb_strip_nulls(
      jsonb_build_object(
        'action', v_action,
        'settlement_batch_id', v_settlement_batch_id,
        'settlement_event_id', v_settlement_event_id,
        'created', v_created
      ) || v_summary_patch
    );
    v_resp.context_patch := jsonb_strip_nulls(jsonb_build_object(
      'settlement_batch_id', v_settlement_batch_id,
      v_context_key,
      jsonb_strip_nulls(
        jsonb_build_object(
          'settlement_batch_id', v_settlement_batch_id,
          'settlement_event_id', v_settlement_event_id,
          'created', v_created
        ) || v_summary_patch
      )
    ));
    RETURN v_resp;
  ELSIF v_action = 'transition' THEN
    IF NULLIF(btrim(COALESCE(v_input->>'to_status', '')), '') IS NULL THEN
      IF v_to_status IS NULL THEN
        RAISE EXCEPTION 'settlement_batch: transition requires to_status (workflow_run_id=% step_id=%)', p_run.id, p_step.id;
      END IF;
      v_input := jsonb_set(v_input, '{to_status}', to_jsonb(lower(btrim(v_to_status))), TRUE);
    END IF;
    IF NULLIF(btrim(COALESCE(v_input->>'status_reason', '')), '') IS NULL AND v_status_reason IS NOT NULL THEN
      v_input := jsonb_set(v_input, '{status_reason}', to_jsonb(v_status_reason), TRUE);
    END IF;

    SELECT settlement_batch_id, settlement_event_id
      INTO v_settlement_batch_id, v_settlement_event_id
      FROM public.transition_settlement_batch_v1(v_input)
      LIMIT 1;

    v_resp.status := 'completed';
    v_resp.workflow_status := NULL;
    v_resp.operation_result := jsonb_strip_nulls(jsonb_build_object(
      'action', v_action,
      'settlement_batch_id', v_settlement_batch_id,
      'settlement_event_id', v_settlement_event_id,
      'to_status', NULLIF(btrim(COALESCE(v_input->>'to_status', '')), '')
    ));
    v_resp.context_patch := jsonb_strip_nulls(jsonb_build_object(
      v_context_key, jsonb_strip_nulls(jsonb_build_object(
        'settlement_batch_id', v_settlement_batch_id,
        'settlement_event_id', v_settlement_event_id,
        'to_status', NULLIF(btrim(COALESCE(v_input->>'to_status', '')), '')
      ))
    ));
    RETURN v_resp;
  ELSIF v_action = 'attach_finance_event' THEN
    SELECT settlement_batch_id, settlement_event_id, attached
      INTO v_settlement_batch_id, v_settlement_event_id, v_attached
      FROM public.attach_finance_event_to_settlement_v1(v_input)
      LIMIT 1;

    v_resp.status := CASE WHEN v_attached IS TRUE THEN 'completed' ELSE 'failed' END;
    v_resp.workflow_status := NULL;
    v_resp.operation_result := jsonb_strip_nulls(jsonb_build_object(
      'action', v_action,
      'settlement_batch_id', v_settlement_batch_id,
      'settlement_event_id', v_settlement_event_id,
      'attached', v_attached
    ));
    v_resp.context_patch := jsonb_strip_nulls(jsonb_build_object(
      v_context_key, jsonb_strip_nulls(jsonb_build_object(
        'settlement_batch_id', v_settlement_batch_id,
        'settlement_event_id', v_settlement_event_id,
        'attached', v_attached
      ))
    ));
    RETURN v_resp;
  ELSE
    RAISE EXCEPTION 'settlement_batch: unsupported action % (expected create|transition|attach_finance_event)', v_action
      USING ERRCODE = '23514';
  END IF;
END;
$function$;

CREATE OR REPLACE FUNCTION workflow_handlers.execute_finance_transfer_v1(p_step workflow_run_steps, p_run workflow_runs, p_operation_result jsonb DEFAULT '{}'::jsonb)
 RETURNS workflow_handler_response
 LANGUAGE plpgsql
AS $function$
DECLARE
  v_meta JSONB := COALESCE(p_step.metadata, '{}'::jsonb);
  v_ctx JSONB := COALESCE(p_run.context, '{}'::jsonb);

  v_context_key TEXT := COALESCE(NULLIF(btrim(COALESCE(v_meta->>'context_key', '')), ''), 'finance_transfer');
  v_actor_system TEXT := COALESCE(NULLIF(btrim(COALESCE(v_meta->>'actor_system', '')), ''), 'workflow_engine');

  v_event_type TEXT := lower(NULLIF(btrim(COALESCE(v_meta->>'event_type', '')), ''));
  v_attach_to_settlement BOOLEAN := COALESCE((v_meta->>'attach_to_settlement')::boolean, TRUE);

  v_idempotency_base TEXT := COALESCE(
    NULLIF(btrim(COALESCE(v_meta->>'idempotency_key', '')), ''),
    format('workflow_run:%s:step:%s', p_run.id, p_step.id)
  );

  v_settlement_batch_id UUID := NULL;
  v_settlement_batch_id_path TEXT := COALESCE(NULLIF(btrim(COALESCE(v_meta->>'settlement_batch_id_path', '')), ''), '$.context.settlement_batch_id');

  v_amount_path TEXT := NULLIF(btrim(COALESCE(v_meta->>'amount_path', '')), '');
  v_amount_task_context_key TEXT := NULLIF(btrim(COALESCE(v_meta->>'amount_task_context_key', '')), '');
  v_amount_task_payload_path TEXT := COALESCE(NULLIF(btrim(COALESCE(v_meta->>'amount_task_payload_path', '')), ''), '$.payload.amount');

  v_currency TEXT := NULLIF(btrim(COALESCE(v_meta->>'currency', '')), '');
  v_currency_path TEXT := NULLIF(btrim(COALESCE(v_meta->>'currency_path', '')), '');

  v_from_account_type TEXT := lower(NULLIF(btrim(COALESCE(v_meta->>'from_account_type', '')), ''));
  v_to_account_type TEXT := lower(NULLIF(btrim(COALESCE(v_meta->>'to_account_type', '')), ''));
  v_from_account_id_path TEXT := NULLIF(btrim(COALESCE(v_meta->>'from_account_id_path', '')), '');
  v_to_account_id_path TEXT := NULLIF(btrim(COALESCE(v_meta->>'to_account_id_path', '')), '');

  v_org_id UUID := NULL;
  v_amount NUMERIC := NULL;
  v_occurred_at TIMESTAMPTZ := now();

  v_from_account_id UUID := NULL;
  v_to_account_id UUID := NULL;

  v_batch public.settlement_batches%ROWTYPE;
  v_task public.tasks%ROWTYPE;
  v_last_event public.task_events%ROWTYPE;
  v_task_id UUID := NULL;

  v_candidate JSONB := NULL;
  v_amount_json JSONB := NULL;
  v_currency_json JSONB := NULL;
  v_transfer_id UUID := gen_random_uuid();

  v_policy_ctx JSONB := NULL;
  v_cod_policy_row RECORD;
  v_cod_policy_resolution_id UUID := NULL;
  v_decision_id UUID := NULL;

  v_from_event_id UUID := NULL;
  v_to_event_id UUID := NULL;
  v_from_created BOOLEAN := NULL;
  v_to_created BOOLEAN := NULL;

  v_from_attach_event_id UUID := NULL;
  v_to_attach_event_id UUID := NULL;
  v_attached BOOLEAN := NULL;

  v_resp workflow_handler_response;
BEGIN
  IF v_event_type IS NULL THEN
    RAISE EXCEPTION 'finance_transfer: missing metadata.event_type (workflow_run_id=% step_id=%)', p_run.id, p_step.id;
  END IF;
  IF v_from_account_type IS NULL OR v_to_account_type IS NULL THEN
    RAISE EXCEPTION 'finance_transfer: missing from_account_type/to_account_type (workflow_run_id=% step_id=%)', p_run.id, p_step.id;
  END IF;

  v_candidate := public.safe_jsonpath_query_first(
    jsonb_build_object('context', v_ctx, 'operation_result', COALESCE(p_operation_result, '{}'::jsonb)),
    v_settlement_batch_id_path
  );
  BEGIN v_settlement_batch_id := NULLIF(btrim(COALESCE(v_candidate #>> '{}', '')), '')::uuid; EXCEPTION WHEN others THEN v_settlement_batch_id := NULL; END;

  IF v_settlement_batch_id IS NOT NULL THEN
    SELECT * INTO v_batch
    FROM public.settlement_batches b
    WHERE b.id = public.workflow_run_record_id_v1(p_run, 'public.settlement_batches', v_settlement_batch_id::text)
    LIMIT 1;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'finance_transfer: settlement_batch_id % not found', v_settlement_batch_id;
    END IF;
    v_org_id := v_batch.organization_id;

    v_policy_ctx := jsonb_strip_nulls(jsonb_build_object(
      'organization_id', v_batch.organization_id,
      'client_id', v_batch.client_id,
      'sender_id', v_batch.sender_id,
      'resource_id', v_batch.branch_id
    ));
  END IF;

  -- Resolve org_id from context if not using settlement batch.
  IF v_org_id IS NULL THEN
    BEGIN v_org_id := NULLIF(v_ctx->>'organization_id', '')::uuid; EXCEPTION WHEN others THEN v_org_id := NULL; END;
  END IF;
  IF v_org_id IS NULL THEN
    RAISE EXCEPTION 'finance_transfer: organization_id missing (workflow_run_id=% step_id=%)', p_run.id, p_step.id;
  END IF;

  -- Amount: try amount_path first, then fall back to last task_event payload.
  IF v_amount_path IS NOT NULL THEN
    v_amount_json := public.safe_jsonpath_query_first(
      jsonb_build_object('context', v_ctx, 'operation_result', COALESCE(p_operation_result, '{}'::jsonb)),
      v_amount_path
    );
    BEGIN v_amount := NULLIF(btrim(COALESCE(v_amount_json #>> '{}', '')), '')::numeric; EXCEPTION WHEN others THEN v_amount := NULL; END;
  END IF;

  IF v_amount IS NULL AND v_amount_task_context_key IS NOT NULL THEN
    BEGIN v_task_id := NULLIF((v_ctx->v_amount_task_context_key)->>'task_id', '')::uuid; EXCEPTION WHEN others THEN v_task_id := NULL; END;

    IF v_task_id IS NULL THEN
      RAISE EXCEPTION 'finance_transfer: amount_task_context_key=% missing task_id in workflow context', v_amount_task_context_key
        USING ERRCODE = '23514';
    END IF;

    SELECT * INTO v_task
    FROM public.tasks t
    WHERE t.id = public.workflow_run_record_id_v1(p_run, 'public.tasks', v_task_id::text)
    LIMIT 1;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'finance_transfer: task_id % not found (amount source)', v_task_id;
    END IF;

    SELECT *
      INTO v_last_event
      FROM public.task_events te
     WHERE te.task_id = v_task_id
     ORDER BY te.task_version DESC
     LIMIT 1;

    v_amount_json := public.safe_jsonpath_query_first(
      jsonb_build_object('task', to_jsonb(v_task), 'event', to_jsonb(v_last_event), 'payload', COALESCE(v_last_event.payload, '{}'::jsonb)),
      v_amount_task_payload_path
    );
    BEGIN v_amount := NULLIF(btrim(COALESCE(v_amount_json #>> '{}', '')), '')::numeric; EXCEPTION WHEN others THEN v_amount := NULL; END;

    v_currency_json := public.safe_jsonpath_query_first(
      jsonb_build_object('task', to_jsonb(v_task), 'event', to_jsonb(v_last_event), 'payload', COALESCE(v_last_event.payload, '{}'::jsonb)),
      COALESCE(v_currency_path, '$.payload.currency')
    );
    IF v_currency IS NULL THEN
      v_currency := NULLIF(btrim(COALESCE(v_currency_json #>> '{}', '')), '');
    END IF;

    IF v_last_event.created_at IS NOT NULL THEN
      v_occurred_at := v_last_event.created_at;
    END IF;
  END IF;

  IF v_amount IS NULL OR v_amount < 0 THEN
    RAISE EXCEPTION 'finance_transfer: invalid amount (must be >= 0)' USING ERRCODE = '23514';
  END IF;

  -- Resolve COD policy currency when not explicitly provided.
  IF (v_currency IS NULL OR btrim(v_currency) = '') AND v_policy_ctx IS NOT NULL THEN
    SELECT * INTO v_cod_policy_row
    FROM public.resolve_cod_policy(v_policy_ctx)
    LIMIT 1;

    IF FOUND AND v_cod_policy_row.value IS NOT NULL THEN
      v_currency := NULLIF(btrim(COALESCE(v_cod_policy_row.value->>'currency', '')), '');

      v_cod_policy_resolution_id := public.log_settings_resolution(
        p_organization_id := v_org_id,
        p_category := 'cod_policy',
        p_winning_scope_type := v_cod_policy_row.scope_type,
        p_winning_scope_id := v_cod_policy_row.scope_id,
        p_winning_settings_id := v_cod_policy_row.settings_id,
        p_winning_settings_version_id := v_cod_policy_row.settings_version_id,
        p_winning_version := v_cod_policy_row.version,
        p_scope_path := v_cod_policy_row.scope_path,
        p_inputs := jsonb_strip_nulls(jsonb_build_object(
          'event_type', v_event_type,
          'amount', v_amount,
          'currency', v_currency
        )),
        p_merge_notes := NULL
      );
    END IF;
  END IF;

  IF v_currency IS NULL OR btrim(v_currency) = '' THEN
    RAISE EXCEPTION 'finance_transfer: currency missing (provide metadata.currency/currency_path or cod_policy.currency)' USING ERRCODE = '23514';
  END IF;

  -- Resolve account ids.
  IF v_from_account_id_path IS NOT NULL THEN
    v_candidate := public.safe_jsonpath_query_first(
      jsonb_build_object('context', v_ctx, 'operation_result', COALESCE(p_operation_result, '{}'::jsonb)),
      v_from_account_id_path
    );
    BEGIN v_from_account_id := NULLIF(btrim(COALESCE(v_candidate #>> '{}', '')), '')::uuid; EXCEPTION WHEN others THEN v_from_account_id := NULL; END;
  END IF;

  IF v_to_account_id_path IS NOT NULL THEN
    v_candidate := public.safe_jsonpath_query_first(
      jsonb_build_object('context', v_ctx, 'operation_result', COALESCE(p_operation_result, '{}'::jsonb)),
      v_to_account_id_path
    );
    BEGIN v_to_account_id := NULLIF(btrim(COALESCE(v_candidate #>> '{}', '')), '')::uuid; EXCEPTION WHEN others THEN v_to_account_id := NULL; END;
  END IF;

  -- Reasonable defaults when settlement_batch anchors exist.
  IF v_settlement_batch_id IS NOT NULL THEN
    IF v_from_account_id IS NULL THEN
      IF v_from_account_type = 'driver' AND v_batch.subject_id IS NOT NULL THEN
        v_from_account_id := v_batch.subject_id;
      ELSIF v_from_account_type = 'branch' AND v_batch.branch_id IS NOT NULL THEN
        v_from_account_id := v_batch.branch_id;
      ELSIF v_from_account_type = 'company' THEN
        v_from_account_id := v_batch.organization_id;
      END IF;
    END IF;
    IF v_to_account_id IS NULL THEN
      IF v_to_account_type = 'branch' AND v_batch.branch_id IS NOT NULL THEN
        v_to_account_id := v_batch.branch_id;
      ELSIF v_to_account_type = 'driver' AND v_batch.subject_id IS NOT NULL THEN
        v_to_account_id := v_batch.subject_id;
      ELSIF v_to_account_type = 'company' THEN
        v_to_account_id := v_batch.organization_id;
      END IF;
    END IF;
  END IF;

  IF v_from_account_id IS NULL OR v_to_account_id IS NULL THEN
    RAISE EXCEPTION 'finance_transfer: could not resolve from/to account_id (provide *_account_id_path or settlement batch anchors)' USING ERRCODE = '23514';
  END IF;

  v_decision_id := public.log_decision(
    p_organization_id := v_org_id,
    p_decision_category := 'finance',
    p_resource_type := 'settlement_batch',
    p_resource_id := v_settlement_batch_id,
    p_decision_point := 'transfer',
    p_decision_outcome := 'recorded',
    p_performed_by_system := 'workflow_handlers.execute_finance_transfer_v1',
    p_correlation_id := public.current_correlation_id(),
    p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
      'transfer_id', v_transfer_id,
      'event_type', v_event_type,
      'amount', v_amount,
      'currency', v_currency,
      'from_account_type', v_from_account_type,
      'from_account_id', v_from_account_id,
      'to_account_type', v_to_account_type,
      'to_account_id', v_to_account_id,
      'occurred_at', v_occurred_at,
      'task_id', v_task_id,
      'actor_system', v_actor_system
    )),
    p_decision_reason := NULL,
    p_settings_resolution_id := v_cod_policy_resolution_id
  );

  SELECT finance_event_id, created
    INTO v_from_event_id, v_from_created
    FROM public.record_finance_event_v1(
      jsonb_strip_nulls(jsonb_build_object(
        'organization_id', v_org_id,
        'event_type', v_event_type,
        'direction', 'out',
        'amount', v_amount,
        'currency', v_currency,
        'account_type', v_from_account_type,
        'account_id', v_from_account_id,
        'subject_type', CASE WHEN v_settlement_batch_id IS NOT NULL THEN 'settlement_batch' ELSE NULL END,
        'subject_id', v_settlement_batch_id,
        'decision_log_id', v_decision_id,
        'settings_resolution_id', v_cod_policy_resolution_id,
        'idempotency_key', v_idempotency_base || ':from',
        'metadata', jsonb_strip_nulls(jsonb_build_object(
          'transfer_id', v_transfer_id,
          'side', 'from',
          'actor_system', v_actor_system
        )),
        'occurred_at', v_occurred_at
      ))
    )
    LIMIT 1;

  SELECT finance_event_id, created
    INTO v_to_event_id, v_to_created
    FROM public.record_finance_event_v1(
      jsonb_strip_nulls(jsonb_build_object(
        'organization_id', v_org_id,
        'event_type', v_event_type,
        'direction', 'in',
        'amount', v_amount,
        'currency', v_currency,
        'account_type', v_to_account_type,
        'account_id', v_to_account_id,
        'subject_type', CASE WHEN v_settlement_batch_id IS NOT NULL THEN 'settlement_batch' ELSE NULL END,
        'subject_id', v_settlement_batch_id,
        'decision_log_id', v_decision_id,
        'settings_resolution_id', v_cod_policy_resolution_id,
        'idempotency_key', v_idempotency_base || ':to',
        'metadata', jsonb_strip_nulls(jsonb_build_object(
          'transfer_id', v_transfer_id,
          'side', 'to',
          'actor_system', v_actor_system
        )),
        'occurred_at', v_occurred_at
      ))
    )
    LIMIT 1;

  IF v_attach_to_settlement IS TRUE AND v_settlement_batch_id IS NOT NULL THEN
    SELECT settlement_event_id, attached
      INTO v_from_attach_event_id, v_attached
      FROM public.attach_finance_event_to_settlement_v1(
        jsonb_strip_nulls(jsonb_build_object(
          'settlement_batch_id', v_settlement_batch_id,
          'finance_event_id', v_from_event_id,
          'finance_occurred_at', v_occurred_at,
          'idempotency_key', v_idempotency_base || ':attach:from',
          'actor_system', v_actor_system,
          'payload', jsonb_strip_nulls(jsonb_build_object(
            'transfer_id', v_transfer_id,
            'side', 'from'
          ))
        ))
      )
      LIMIT 1;

    SELECT settlement_event_id, attached
      INTO v_to_attach_event_id, v_attached
      FROM public.attach_finance_event_to_settlement_v1(
        jsonb_strip_nulls(jsonb_build_object(
          'settlement_batch_id', v_settlement_batch_id,
          'finance_event_id', v_to_event_id,
          'finance_occurred_at', v_occurred_at,
          'idempotency_key', v_idempotency_base || ':attach:to',
          'actor_system', v_actor_system,
          'payload', jsonb_strip_nulls(jsonb_build_object(
            'transfer_id', v_transfer_id,
            'side', 'to'
          ))
        ))
      )
      LIMIT 1;
  END IF;

  v_resp.status := 'completed';
  v_resp.workflow_status := NULL;
  v_resp.operation_result := jsonb_strip_nulls(jsonb_build_object(
    'transfer_id', v_transfer_id,
    'event_type', v_event_type,
    'amount', v_amount,
    'currency', v_currency,
    'occurred_at', v_occurred_at,
    'from_finance_event_id', v_from_event_id,
    'to_finance_event_id', v_to_event_id,
    'from_created', v_from_created,
    'to_created', v_to_created,
    'from_settlement_event_id', v_from_attach_event_id,
    'to_settlement_event_id', v_to_attach_event_id,
    'decision_log_id', v_decision_id,
    'settings_resolution_id', v_cod_policy_resolution_id
  ));
  v_resp.context_patch := jsonb_build_object(
    v_context_key,
    jsonb_strip_nulls(jsonb_build_object(
      'transfer_id', v_transfer_id,
      'event_type', v_event_type,
      'amount', v_amount,
      'currency', v_currency,
      'occurred_at', v_occurred_at,
      'from_finance_event_id', v_from_event_id,
      'to_finance_event_id', v_to_event_id,
      'decision_log_id', v_decision_id,
      'settings_resolution_id', v_cod_policy_resolution_id
    ))
  );
  RETURN v_resp;
END;
$function$;

CREATE OR REPLACE FUNCTION workflow_handlers.execute_variance_gate_v3(p_step workflow_run_steps, p_run workflow_runs, p_operation_result jsonb DEFAULT '{}'::jsonb)
 RETURNS workflow_handler_response
 LANGUAGE plpgsql
AS $function$
DECLARE
  v_meta JSONB := COALESCE(p_step.metadata, '{}'::jsonb);
  v_ctx JSONB := COALESCE(p_run.context, '{}'::jsonb);

  v_context_key TEXT := COALESCE(NULLIF(btrim(COALESCE(v_meta->>'context_key', '')), ''), 'variance');
  v_actor_system TEXT := COALESCE(NULLIF(btrim(COALESCE(v_meta->>'actor_system', '')), ''), 'workflow_engine');

  v_settlement_batch_id UUID := NULL;
  v_settlement_batch_id_path TEXT := COALESCE(NULLIF(btrim(COALESCE(v_meta->>'settlement_batch_id_path', '')), ''), '$.context.settlement_batch_id');

  v_expected_task_key TEXT := NULLIF(btrim(COALESCE(v_meta->>'expected_task_context_key', '')), '');
  v_actual_task_key TEXT := NULLIF(btrim(COALESCE(v_meta->>'actual_task_context_key', '')), '');
  v_expected_amount_path TEXT := COALESCE(NULLIF(btrim(COALESCE(v_meta->>'expected_amount_path', '')), ''), '$.payload.amount');
  v_actual_amount_path TEXT := COALESCE(NULLIF(btrim(COALESCE(v_meta->>'actual_amount_path', '')), ''), '$.payload.amount');
  v_expected_amount_context_path TEXT := NULLIF(btrim(COALESCE(v_meta->>'expected_amount_context_path', '')), '');
  v_actual_amount_context_path TEXT := NULLIF(btrim(COALESCE(v_meta->>'actual_amount_context_path', '')), '');

  v_currency TEXT := NULLIF(btrim(COALESCE(v_meta->>'currency', '')), '');
  v_currency_path TEXT := NULLIF(btrim(COALESCE(v_meta->>'currency_path', '')), '');

  v_use_cod_policy BOOLEAN := COALESCE((v_meta->>'use_cod_policy')::boolean, TRUE);
  v_prefer_settlement_policy BOOLEAN := COALESCE((v_meta->>'prefer_settlement_policy')::boolean, FALSE);

  v_expected_task_id UUID := NULL;
  v_actual_task_id UUID := NULL;
  v_expected_event public.task_events%ROWTYPE;
  v_actual_event public.task_events%ROWTYPE;

  v_expected_amount NUMERIC := NULL;
  v_actual_amount NUMERIC := NULL;
  v_variance_amount NUMERIC := NULL;
  v_abs_variance_amount NUMERIC := NULL;

  v_batch public.settlement_batches%ROWTYPE;
  v_policy_ctx JSONB := NULL;
  v_cod_policy_row RECORD;
  v_settlement_policy_row RECORD;
  v_cod_policy_resolution_id UUID := NULL;
  v_settlement_policy_resolution_id UUID := NULL;

  v_tolerance_cod NUMERIC := NULL;
  v_tolerance_settlement NUMERIC := NULL;
  v_tolerance_amount NUMERIC := NULL;
  v_require_manager BOOLEAN := FALSE;
  v_requires_approval BOOLEAN := FALSE;

  v_decision_id UUID := NULL;
  v_candidate JSONB := NULL;
  v_amount_json JSONB := NULL;
  v_currency_json JSONB := NULL;
  v_resp workflow_handler_response;
BEGIN
  v_candidate := public.safe_jsonpath_query_first(
    jsonb_build_object('context', v_ctx, 'operation_result', COALESCE(p_operation_result, '{}'::jsonb)),
    v_settlement_batch_id_path
  );
  BEGIN
    v_settlement_batch_id := NULLIF(btrim(COALESCE(v_candidate #>> '{}', '')), '')::uuid;
  EXCEPTION
    WHEN others THEN
      v_settlement_batch_id := NULL;
  END;

  IF v_settlement_batch_id IS NULL THEN
    RAISE EXCEPTION 'variance_gate: settlement_batch_id missing from context' USING ERRCODE = '23514';
  END IF;

  SELECT *
    INTO v_batch
    FROM public.settlement_batches b
   WHERE b.id = public.workflow_run_record_id_v1(p_run, 'public.settlement_batches', v_settlement_batch_id::text)
   LIMIT 1;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'variance_gate: settlement_batch_id % not found', v_settlement_batch_id;
  END IF;

  v_policy_ctx := jsonb_strip_nulls(jsonb_build_object(
    'organization_id', v_batch.organization_id,
    'client_id', v_batch.client_id,
    'sender_id', v_batch.sender_id,
    'resource_id', v_batch.branch_id
  ));

  IF v_expected_amount_context_path IS NOT NULL THEN
    v_amount_json := public.safe_jsonpath_query_first(
      jsonb_build_object('context', v_ctx, 'operation_result', COALESCE(p_operation_result, '{}'::jsonb)),
      v_expected_amount_context_path
    );
    BEGIN
      v_expected_amount := NULLIF(btrim(COALESCE(v_amount_json #>> '{}', '')), '')::numeric;
    EXCEPTION
      WHEN others THEN
        v_expected_amount := NULL;
    END;
  END IF;

  IF (v_expected_amount IS NULL OR (v_expected_amount = 0 AND lower(COALESCE(v_batch.kind, '')) = 'cod'))
     AND v_expected_task_key IS NOT NULL THEN
    BEGIN
      v_expected_task_id := NULLIF((v_ctx->v_expected_task_key)->>'task_id', '')::uuid;
    EXCEPTION
      WHEN others THEN
        v_expected_task_id := NULL;
    END;
    IF v_expected_task_id IS NULL THEN
      RAISE EXCEPTION 'variance_gate: expected task_id missing from workflow context';
    END IF;

    SELECT *
      INTO v_expected_event
      FROM public.task_events te
     WHERE te.task_id = public.workflow_run_record_id_v1(p_run, 'public.tasks', v_expected_task_id::text)
     ORDER BY te.task_version DESC
     LIMIT 1;

    v_amount_json := public.safe_jsonpath_query_first(
      jsonb_build_object('event', to_jsonb(v_expected_event), 'payload', COALESCE(v_expected_event.payload, '{}'::jsonb)),
      v_expected_amount_path
    );
    BEGIN
      v_expected_amount := NULLIF(btrim(COALESCE(v_amount_json #>> '{}', '')), '')::numeric;
    EXCEPTION
      WHEN others THEN
        v_expected_amount := NULL;
    END;
  ELSIF v_expected_amount_context_path IS NULL THEN
    RAISE EXCEPTION 'variance_gate: expected source missing (provide expected_amount_context_path or expected_task_context_key)';
  END IF;

  IF v_actual_amount_context_path IS NOT NULL THEN
    v_amount_json := public.safe_jsonpath_query_first(
      jsonb_build_object('context', v_ctx, 'operation_result', COALESCE(p_operation_result, '{}'::jsonb)),
      v_actual_amount_context_path
    );
    BEGIN
      v_actual_amount := NULLIF(btrim(COALESCE(v_amount_json #>> '{}', '')), '')::numeric;
    EXCEPTION
      WHEN others THEN
        v_actual_amount := NULL;
    END;
  ELSE
    IF v_actual_task_key IS NULL THEN
      RAISE EXCEPTION 'variance_gate: actual source missing (provide actual_amount_context_path or actual_task_context_key)';
    END IF;

    BEGIN
      v_actual_task_id := NULLIF((v_ctx->v_actual_task_key)->>'task_id', '')::uuid;
    EXCEPTION
      WHEN others THEN
        v_actual_task_id := NULL;
    END;
    IF v_actual_task_id IS NULL THEN
      RAISE EXCEPTION 'variance_gate: actual task_id missing from workflow context';
    END IF;

    SELECT *
      INTO v_actual_event
      FROM public.task_events te
     WHERE te.task_id = public.workflow_run_record_id_v1(p_run, 'public.tasks', v_actual_task_id::text)
     ORDER BY te.task_version DESC
     LIMIT 1;

    v_amount_json := public.safe_jsonpath_query_first(
      jsonb_build_object('event', to_jsonb(v_actual_event), 'payload', COALESCE(v_actual_event.payload, '{}'::jsonb)),
      v_actual_amount_path
    );
    BEGIN
      v_actual_amount := NULLIF(btrim(COALESCE(v_amount_json #>> '{}', '')), '')::numeric;
    EXCEPTION
      WHEN others THEN
        v_actual_amount := NULL;
    END;
  END IF;

  IF v_expected_amount IS NULL OR v_expected_amount < 0 OR v_actual_amount IS NULL OR v_actual_amount < 0 THEN
    RAISE EXCEPTION 'variance_gate: invalid expected/actual amount (must be >= 0)' USING ERRCODE = '23514';
  END IF;

  IF v_currency IS NULL AND v_currency_path IS NOT NULL THEN
    v_currency_json := public.safe_jsonpath_query_first(
      jsonb_build_object('context', v_ctx, 'operation_result', COALESCE(p_operation_result, '{}'::jsonb)),
      v_currency_path
    );
    v_currency := NULLIF(btrim(COALESCE(v_currency_json #>> '{}', '')), '');
  END IF;

  IF v_use_cod_policy IS TRUE THEN
    SELECT * INTO v_cod_policy_row
    FROM public.resolve_cod_policy(v_policy_ctx)
    LIMIT 1;

    IF FOUND AND v_cod_policy_row.value IS NOT NULL THEN
      BEGIN
        v_tolerance_cod := NULLIF(btrim(COALESCE(v_cod_policy_row.value #>> '{handover,variance_tolerance_amount}', '')), '')::numeric;
      EXCEPTION
        WHEN others THEN
          v_tolerance_cod := NULL;
      END;
      IF v_currency IS NULL THEN
        v_currency := NULLIF(btrim(COALESCE(v_cod_policy_row.value->>'currency', '')), '');
      END IF;
      v_cod_policy_resolution_id := public.log_settings_resolution(
        p_organization_id := v_batch.organization_id,
        p_category := 'cod_policy',
        p_winning_scope_type := v_cod_policy_row.scope_type,
        p_winning_scope_id := v_cod_policy_row.scope_id,
        p_winning_settings_id := v_cod_policy_row.settings_id,
        p_winning_settings_version_id := v_cod_policy_row.settings_version_id,
        p_winning_version := v_cod_policy_row.version,
        p_scope_path := v_cod_policy_row.scope_path,
        p_inputs := jsonb_strip_nulls(jsonb_build_object(
          'expected_amount', v_expected_amount,
          'actual_amount', v_actual_amount
        )),
        p_merge_notes := NULL
      );
    END IF;
  END IF;

  SELECT * INTO v_settlement_policy_row
  FROM public.resolve_settlement_policy(v_policy_ctx)
  LIMIT 1;

  IF FOUND AND v_settlement_policy_row.value IS NOT NULL THEN
    BEGIN
      v_tolerance_settlement := NULLIF(btrim(COALESCE(v_settlement_policy_row.value #>> '{locking,max_variance_amount}', '')), '')::numeric;
    EXCEPTION
      WHEN others THEN
        v_tolerance_settlement := NULL;
    END;
    BEGIN
      v_require_manager := COALESCE((v_settlement_policy_row.value #>> '{locking,require_manager_approval}')::boolean, FALSE);
    EXCEPTION
      WHEN others THEN
        v_require_manager := FALSE;
    END;

    v_settlement_policy_resolution_id := public.log_settings_resolution(
      p_organization_id := v_batch.organization_id,
      p_category := 'settlement_policy',
      p_winning_scope_type := v_settlement_policy_row.scope_type,
      p_winning_scope_id := v_settlement_policy_row.scope_id,
      p_winning_settings_id := v_settlement_policy_row.settings_id,
      p_winning_settings_version_id := v_settlement_policy_row.settings_version_id,
      p_winning_version := v_settlement_policy_row.version,
      p_scope_path := v_settlement_policy_row.scope_path,
      p_inputs := jsonb_strip_nulls(jsonb_build_object(
        'expected_amount', v_expected_amount,
        'actual_amount', v_actual_amount
      )),
      p_merge_notes := NULL
    );
  END IF;

  IF v_prefer_settlement_policy IS TRUE THEN
    v_tolerance_amount := COALESCE(v_tolerance_settlement, v_tolerance_cod);
  ELSE
    v_tolerance_amount := COALESCE(v_tolerance_cod, v_tolerance_settlement);
  END IF;

  IF v_tolerance_amount IS NULL OR v_tolerance_amount < 0 THEN
    v_tolerance_amount := 0;
  END IF;

  v_variance_amount := v_expected_amount - v_actual_amount;
  v_abs_variance_amount := abs(v_variance_amount);
  v_requires_approval := (v_require_manager IS TRUE) AND (v_abs_variance_amount > v_tolerance_amount);

  v_decision_id := public.log_decision(
    p_organization_id := v_batch.organization_id,
    p_decision_category := 'settlement',
    p_resource_type := 'settlement_batch',
    p_resource_id := v_settlement_batch_id,
    p_decision_point := 'variance_gate',
    p_decision_outcome := CASE WHEN v_requires_approval THEN 'approval_required' ELSE 'within_tolerance' END,
    p_performed_by_system := 'workflow_handlers.execute_variance_gate_v3',
    p_correlation_id := public.current_correlation_id(),
    p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
      'expected_task_id', v_expected_task_id,
      'actual_task_id', v_actual_task_id,
      'expected_amount', v_expected_amount,
      'actual_amount', v_actual_amount,
      'variance_amount', v_variance_amount,
      'abs_variance_amount', v_abs_variance_amount,
      'tolerance_amount', v_tolerance_amount,
      'currency', v_currency,
      'require_manager_approval', v_require_manager,
      'use_cod_policy', v_use_cod_policy,
      'prefer_settlement_policy', v_prefer_settlement_policy,
      'actor_system', v_actor_system
    )),
    p_decision_reason := NULL,
    p_settings_resolution_id := COALESCE(v_settlement_policy_resolution_id, v_cod_policy_resolution_id)
  );

  v_resp.status := 'completed';
  v_resp.workflow_status := NULL;
  v_resp.operation_result := jsonb_strip_nulls(jsonb_build_object(
    'expected_task_id', v_expected_task_id,
    'actual_task_id', v_actual_task_id,
    'expected_amount', v_expected_amount,
    'actual_amount', v_actual_amount,
    'variance_amount', v_variance_amount,
    'abs_variance_amount', v_abs_variance_amount,
    'tolerance_amount', v_tolerance_amount,
    'currency', v_currency,
    'requires_manager_approval', v_requires_approval,
    'decision_log_id', v_decision_id,
    'cod_policy_settings_resolution_id', v_cod_policy_resolution_id,
    'settlement_policy_settings_resolution_id', v_settlement_policy_resolution_id
  ));
  v_resp.context_patch := jsonb_build_object(
    v_context_key,
    jsonb_strip_nulls(jsonb_build_object(
      'expected_task_id', v_expected_task_id,
      'actual_task_id', v_actual_task_id,
      'expected_amount', v_expected_amount,
      'actual_amount', v_actual_amount,
      'variance_amount', v_variance_amount,
      'abs_variance_amount', v_abs_variance_amount,
      'tolerance_amount', v_tolerance_amount,
      'currency', v_currency,
      'requires_manager_approval', v_requires_approval,
      'decision_log_id', v_decision_id,
      'cod_policy_settings_resolution_id', v_cod_policy_resolution_id,
      'settlement_policy_settings_resolution_id', v_settlement_policy_resolution_id
    ))
  );
  RETURN v_resp;
END;
$function$;

CREATE OR REPLACE FUNCTION workflow_handlers.execute_bank_statement_match_v1(p_step workflow_run_steps, p_run workflow_runs, p_operation_result jsonb DEFAULT '{}'::jsonb)
 RETURNS workflow_handler_response
 LANGUAGE plpgsql
AS $function$
DECLARE
  v_meta JSONB := COALESCE(p_step.metadata, '{}'::jsonb);
  v_ctx JSONB := COALESCE(p_run.context, '{}'::jsonb);

  v_context_key TEXT := COALESCE(NULLIF(btrim(COALESCE(v_meta->>'context_key', '')), ''), 'bank_statement_match');
  v_actor_system TEXT := COALESCE(NULLIF(btrim(COALESCE(v_meta->>'actor_system', '')), ''), 'workflow_engine');

  v_settlement_batch_id UUID := NULL;
  v_settlement_batch_id_path TEXT := COALESCE(NULLIF(btrim(COALESCE(v_meta->>'settlement_batch_id_path', '')), ''), '$.context.settlement_batch_id');

  v_require_enabled BOOLEAN := COALESCE((v_meta->>'require_enabled')::boolean, FALSE);
  v_poll_seconds INT := COALESCE(NULLIF(btrim(COALESCE(v_meta->>'poll_interval_seconds', '')), '')::int, 300);

  -- Expected amount sources:
  v_expected_task_context_key TEXT := NULLIF(btrim(COALESCE(v_meta->>'expected_task_context_key', '')), '');
  v_expected_amount_task_payload_path TEXT := COALESCE(NULLIF(btrim(COALESCE(v_meta->>'expected_amount_task_payload_path', '')), ''), '$.payload.amount');
  v_expected_currency_task_payload_path TEXT := COALESCE(NULLIF(btrim(COALESCE(v_meta->>'expected_currency_task_payload_path', '')), ''), '$.payload.currency');

  -- Optional bank account sources:
  v_bank_account_id_path TEXT := NULLIF(btrim(COALESCE(v_meta->>'bank_account_id_path', '')), '');
  v_bank_account_key_path TEXT := NULLIF(btrim(COALESCE(v_meta->>'bank_account_key_path', '')), '');
  v_bank_account_key_task_payload_path TEXT := COALESCE(NULLIF(btrim(COALESCE(v_meta->>'bank_account_key_task_payload_path', '')), ''), '$.payload.bank_account_key');

  -- Statement direction (deposit = in; withdrawals/fees = out).
  v_direction TEXT := lower(COALESCE(NULLIF(btrim(COALESCE(v_meta->>'direction', '')), ''), 'in'));

  v_batch public.settlement_batches%ROWTYPE;

  v_expected_task_id UUID := NULL;
  v_expected_task public.tasks%ROWTYPE;
  v_expected_event public.task_events%ROWTYPE;

  v_expected_amount NUMERIC := NULL;
  v_expected_currency TEXT := NULL;
  v_anchor_at TIMESTAMPTZ := NULL;

  v_policy_ctx JSONB := NULL;
  v_policy_row RECORD;
  v_policy JSONB := '{}'::jsonb;

  v_policy_enabled BOOLEAN := FALSE;
  v_bank_statement_event_type TEXT := NULL;
  v_default_bank_account_key TEXT := NULL;

  v_window_days_before INT := NULL;
  v_window_days_after INT := NULL;
  v_amount_tolerance NUMERIC := NULL;
  v_require_unique BOOLEAN := TRUE;

  v_bank_account_id UUID := NULL;
  v_bank_account_key TEXT := NULL;

  v_window_start TIMESTAMPTZ := NULL;
  v_window_end TIMESTAMPTZ := NULL;

  v_match RECORD;
  v_match_count INT := 0;
  v_attach RECORD;

  v_policy_resolution_id UUID := NULL;
  v_decision_id UUID := NULL;

  v_candidate JSONB := NULL;
  v_amount_json JSONB := NULL;
  v_currency_json JSONB := NULL;
  v_resp workflow_handler_response;
BEGIN
  IF v_poll_seconds < 0 THEN
    v_poll_seconds := 300;
  END IF;

  -- Resolve settlement_batch_id from context.
  v_candidate := public.safe_jsonpath_query_first(
    jsonb_build_object('context', v_ctx, 'operation_result', COALESCE(p_operation_result, '{}'::jsonb)),
    v_settlement_batch_id_path
  );
  BEGIN v_settlement_batch_id := NULLIF(btrim(COALESCE(v_candidate #>> '{}', '')), '')::uuid; EXCEPTION WHEN others THEN v_settlement_batch_id := NULL; END;
  IF v_settlement_batch_id IS NULL THEN
    RAISE EXCEPTION 'bank_statement_match: settlement_batch_id missing from context' USING ERRCODE = '23514';
  END IF;

  SELECT * INTO v_batch
  FROM public.settlement_batches b
  WHERE b.id = public.workflow_run_record_id_v1(p_run, 'public.settlement_batches', v_settlement_batch_id::text)
  LIMIT 1;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'bank_statement_match: settlement_batch_id % not found', v_settlement_batch_id;
  END IF;

  -- Expected amount from a task context key (recommended).
  IF v_expected_task_context_key IS NOT NULL THEN
    BEGIN v_expected_task_id := NULLIF((v_ctx->v_expected_task_context_key)->>'task_id', '')::uuid; EXCEPTION WHEN others THEN v_expected_task_id := NULL; END;
    IF v_expected_task_id IS NULL THEN
      RAISE EXCEPTION 'bank_statement_match: expected_task_context_key=% missing task_id in workflow context', v_expected_task_context_key
        USING ERRCODE = '23514';
    END IF;

    SELECT * INTO v_expected_task
    FROM public.tasks t
    WHERE t.id = public.workflow_run_record_id_v1(p_run, 'public.tasks', v_expected_task_id::text)
    LIMIT 1;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'bank_statement_match: expected task_id % not found', v_expected_task_id;
    END IF;

    SELECT * INTO v_expected_event
    FROM public.task_events te
    WHERE te.task_id = v_expected_task_id
    ORDER BY te.task_version DESC
    LIMIT 1;

    v_amount_json := public.safe_jsonpath_query_first(
      jsonb_build_object('task', to_jsonb(v_expected_task), 'event', to_jsonb(v_expected_event), 'payload', COALESCE(v_expected_event.payload, '{}'::jsonb)),
      v_expected_amount_task_payload_path
    );
    BEGIN v_expected_amount := NULLIF(btrim(COALESCE(v_amount_json #>> '{}', '')), '')::numeric; EXCEPTION WHEN others THEN v_expected_amount := NULL; END;

    v_currency_json := public.safe_jsonpath_query_first(
      jsonb_build_object('task', to_jsonb(v_expected_task), 'event', to_jsonb(v_expected_event), 'payload', COALESCE(v_expected_event.payload, '{}'::jsonb)),
      v_expected_currency_task_payload_path
    );
    v_expected_currency := NULLIF(btrim(COALESCE(v_currency_json #>> '{}', '')), '');

    v_anchor_at := COALESCE(v_expected_event.created_at, now());

    v_candidate := public.safe_jsonpath_query_first(
      jsonb_build_object('task', to_jsonb(v_expected_task), 'event', to_jsonb(v_expected_event), 'payload', COALESCE(v_expected_event.payload, '{}'::jsonb)),
      v_bank_account_key_task_payload_path
    );
    v_bank_account_key := lower(NULLIF(btrim(COALESCE(v_candidate #>> '{}', '')), ''));
  END IF;

  IF v_expected_amount IS NULL OR v_expected_amount < 0 THEN
    RAISE EXCEPTION 'bank_statement_match: invalid expected amount (must be >= 0)' USING ERRCODE = '23514';
  END IF;

  IF v_anchor_at IS NULL THEN
    v_anchor_at := COALESCE(v_batch.window_end_at, now());
  END IF;

  -- Resolve bank_account_id, preferring explicit paths when present.
  IF v_bank_account_id_path IS NOT NULL THEN
    v_candidate := public.safe_jsonpath_query_first(
      jsonb_build_object('context', v_ctx, 'operation_result', COALESCE(p_operation_result, '{}'::jsonb)),
      v_bank_account_id_path
    );
    BEGIN v_bank_account_id := NULLIF(btrim(COALESCE(v_candidate #>> '{}', '')), '')::uuid; EXCEPTION WHEN others THEN v_bank_account_id := NULL; END;
  END IF;

  IF v_bank_account_id IS NULL AND v_bank_account_key_path IS NOT NULL THEN
    v_candidate := public.safe_jsonpath_query_first(
      jsonb_build_object('context', v_ctx, 'operation_result', COALESCE(p_operation_result, '{}'::jsonb)),
      v_bank_account_key_path
    );
    v_bank_account_key := lower(NULLIF(btrim(COALESCE(v_candidate #>> '{}', '')), ''));
  END IF;

  -- Resolve policy (ladder-compliant).
  v_policy_ctx := jsonb_strip_nulls(jsonb_build_object(
    'organization_id', v_batch.organization_id,
    'client_id', v_batch.client_id,
    'sender_id', v_batch.sender_id,
    'resource_id', v_batch.branch_id
  ));

  SELECT * INTO v_policy_row
  FROM public.resolve_bank_reconciliation_policy(v_policy_ctx)
  LIMIT 1;

  IF FOUND AND v_policy_row.value IS NOT NULL THEN
    v_policy := v_policy_row.value;
  END IF;

  BEGIN v_policy_enabled := COALESCE((v_policy->>'enabled')::boolean, FALSE); EXCEPTION WHEN others THEN v_policy_enabled := FALSE; END;

  v_bank_statement_event_type := lower(NULLIF(btrim(COALESCE(v_policy->>'bank_statement_event_type', 'bank_statement')), ''));
  IF v_bank_statement_event_type IS NULL THEN
    v_bank_statement_event_type := 'bank_statement';
  END IF;

  v_default_bank_account_key := lower(NULLIF(btrim(COALESCE(v_policy->>'default_bank_account_key', '')), ''));

  BEGIN v_window_days_before := NULLIF(btrim(COALESCE(v_policy #>> '{match,window_days_before}', '')), '')::int; EXCEPTION WHEN others THEN v_window_days_before := NULL; END;
  BEGIN v_window_days_after := NULLIF(btrim(COALESCE(v_policy #>> '{match,window_days_after}', '')), '')::int; EXCEPTION WHEN others THEN v_window_days_after := NULL; END;
  BEGIN v_amount_tolerance := NULLIF(btrim(COALESCE(v_policy #>> '{match,amount_tolerance}', '')), '')::numeric; EXCEPTION WHEN others THEN v_amount_tolerance := NULL; END;
  BEGIN v_require_unique := COALESCE((v_policy #>> '{match,require_unique}')::boolean, TRUE); EXCEPTION WHEN others THEN v_require_unique := TRUE; END;

  v_window_days_before := COALESCE(v_window_days_before, 2);
  v_window_days_after := COALESCE(v_window_days_after, 2);
  IF v_window_days_before < 0 THEN v_window_days_before := 0; END IF;
  IF v_window_days_after < 0 THEN v_window_days_after := 0; END IF;

  v_amount_tolerance := COALESCE(v_amount_tolerance, 0);
  IF v_amount_tolerance < 0 THEN v_amount_tolerance := 0; END IF;

  IF v_policy_enabled IS NOT TRUE THEN
    IF v_require_enabled IS TRUE THEN
      v_policy_resolution_id := public.log_settings_resolution(
        p_organization_id := v_batch.organization_id,
        p_category := 'bank_reconciliation_policy',
        p_winning_scope_type := v_policy_row.scope_type,
        p_winning_scope_id := v_policy_row.scope_id,
        p_winning_settings_id := v_policy_row.settings_id,
        p_winning_settings_version_id := v_policy_row.settings_version_id,
        p_winning_version := v_policy_row.version,
        p_scope_path := v_policy_row.scope_path,
        p_inputs := jsonb_strip_nulls(jsonb_build_object(
          'expected_amount', v_expected_amount,
          'direction', v_direction
        )),
        p_merge_notes := NULL
      );

      v_resp.status := 'failed';
      v_resp.workflow_status := NULL;
      v_resp.last_error := 'bank_statement_match: bank_reconciliation_policy is disabled';
      v_resp.operation_result := jsonb_strip_nulls(jsonb_build_object(
        'status', 'failed',
        'reason', 'policy_disabled',
        'bank_reconciliation_policy_settings_resolution_id', v_policy_resolution_id
      ));
      RETURN v_resp;
    END IF;

    v_resp.status := 'completed';
    v_resp.workflow_status := NULL;
    v_resp.operation_result := jsonb_strip_nulls(jsonb_build_object(
      'status', 'skipped',
      'skipped', TRUE,
      'reason', 'policy_disabled'
    ));
    v_resp.context_patch := jsonb_build_object(
      v_context_key,
      jsonb_strip_nulls(jsonb_build_object(
        'status', 'skipped',
        'skipped', TRUE,
        'reason', 'policy_disabled'
      ))
    );
    RETURN v_resp;
  END IF;

  -- bank_account_key fallback from policy when missing.
  IF v_bank_account_id IS NULL AND (v_bank_account_key IS NULL OR btrim(v_bank_account_key) = '') THEN
    v_bank_account_key := v_default_bank_account_key;
  END IF;

  IF v_bank_account_id IS NULL THEN
    IF v_bank_account_key IS NULL OR btrim(v_bank_account_key) = '' THEN
      RAISE EXCEPTION 'bank_statement_match: missing bank_account_id/bank_account_key (policy.default_bank_account_key also missing)'
        USING ERRCODE = '23514';
    END IF;

    SELECT ba.id
      INTO v_bank_account_id
      FROM public.bank_accounts ba
     WHERE ba.organization_id = v_batch.organization_id
       AND ba.key = v_bank_account_key
       AND ba.is_active IS TRUE
     LIMIT 1;

    IF v_bank_account_id IS NULL THEN
      RAISE EXCEPTION 'bank_statement_match: bank_account_key % not found for organization_id %', v_bank_account_key, v_batch.organization_id
        USING ERRCODE = '23514';
    END IF;
  END IF;

  v_window_start := v_anchor_at - make_interval(days => v_window_days_before);
  v_window_end := v_anchor_at + make_interval(days => v_window_days_after);

  SELECT COUNT(*)::int
    INTO v_match_count
    FROM public.finance_events fe
    LEFT JOIN public.settlement_batch_finance_events sbfe
      ON sbfe.organization_id = fe.organization_id
     AND sbfe.finance_event_id = fe.id
     AND sbfe.finance_occurred_at = fe.occurred_at
     AND sbfe.settlement_batch_id <> v_batch.id
   WHERE fe.organization_id = v_batch.organization_id
     AND fe.event_type = v_bank_statement_event_type
     AND fe.account_type = 'bank_account'
     AND fe.account_id = v_bank_account_id
     AND fe.direction = v_direction
     AND fe.occurred_at >= v_window_start
     AND fe.occurred_at <= v_window_end
     AND fe.amount >= (v_expected_amount - v_amount_tolerance)
     AND fe.amount <= (v_expected_amount + v_amount_tolerance)
     AND (v_expected_currency IS NULL OR fe.currency = v_expected_currency)
     AND sbfe.settlement_batch_id IS NULL;

  IF v_match_count = 0 THEN
    v_resp.status := 'pending';
    v_resp.workflow_status := NULL;
    v_resp.next_run_at := now() + make_interval(secs => v_poll_seconds);
    v_resp.operation_result := jsonb_strip_nulls(jsonb_build_object(
      'status', 'pending',
      'reason', 'no_match',
      'expected_amount', v_expected_amount,
      'expected_currency', v_expected_currency,
      'direction', v_direction,
      'bank_account_id', v_bank_account_id,
      'bank_account_key', v_bank_account_key,
      'match_window_days_before', v_window_days_before,
      'match_window_days_after', v_window_days_after,
      'amount_tolerance', v_amount_tolerance,
      'next_poll_seconds', v_poll_seconds
    ));
    RETURN v_resp;
  END IF;

  IF v_require_unique IS TRUE AND v_match_count > 1 THEN
    v_policy_resolution_id := public.log_settings_resolution(
      p_organization_id := v_batch.organization_id,
      p_category := 'bank_reconciliation_policy',
      p_winning_scope_type := v_policy_row.scope_type,
      p_winning_scope_id := v_policy_row.scope_id,
      p_winning_settings_id := v_policy_row.settings_id,
      p_winning_settings_version_id := v_policy_row.settings_version_id,
      p_winning_version := v_policy_row.version,
      p_scope_path := v_policy_row.scope_path,
      p_inputs := jsonb_strip_nulls(jsonb_build_object(
        'expected_amount', v_expected_amount,
        'direction', v_direction,
        'match_count', v_match_count
      )),
      p_merge_notes := NULL
    );

    v_decision_id := public.log_decision(
      p_organization_id := v_batch.organization_id,
      p_decision_category := 'finance',
      p_resource_type := 'settlement_batch',
      p_resource_id := v_batch.id,
      p_decision_point := 'bank_statement_match',
      p_decision_outcome := 'ambiguous',
      p_performed_by_system := 'workflow_handlers.execute_bank_statement_match_v1',
      p_correlation_id := public.current_correlation_id(),
      p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
        'expected_amount', v_expected_amount,
        'expected_currency', v_expected_currency,
        'direction', v_direction,
        'bank_account_id', v_bank_account_id,
        'bank_account_key', v_bank_account_key,
        'match_count', v_match_count,
        'match_window_start', v_window_start,
        'match_window_end', v_window_end,
        'amount_tolerance', v_amount_tolerance
      )),
      p_decision_reason := NULL,
      p_settings_resolution_id := v_policy_resolution_id
    );

    v_resp.status := 'failed';
    v_resp.workflow_status := NULL;
    v_resp.last_error := format('bank_statement_match: ambiguous matches (%s)', v_match_count);
    v_resp.operation_result := jsonb_strip_nulls(jsonb_build_object(
      'status', 'failed',
      'reason', 'ambiguous',
      'match_count', v_match_count,
      'decision_log_id', v_decision_id,
      'bank_reconciliation_policy_settings_resolution_id', v_policy_resolution_id
    ));
    RETURN v_resp;
  END IF;

  SELECT fe.id, fe.occurred_at, fe.amount, fe.currency
    INTO v_match
    FROM public.finance_events fe
    LEFT JOIN public.settlement_batch_finance_events sbfe
      ON sbfe.organization_id = fe.organization_id
     AND sbfe.finance_event_id = fe.id
     AND sbfe.finance_occurred_at = fe.occurred_at
     AND sbfe.settlement_batch_id <> v_batch.id
   WHERE fe.organization_id = v_batch.organization_id
     AND fe.event_type = v_bank_statement_event_type
     AND fe.account_type = 'bank_account'
     AND fe.account_id = v_bank_account_id
     AND fe.direction = v_direction
     AND fe.occurred_at >= v_window_start
     AND fe.occurred_at <= v_window_end
     AND fe.amount >= (v_expected_amount - v_amount_tolerance)
     AND fe.amount <= (v_expected_amount + v_amount_tolerance)
     AND (v_expected_currency IS NULL OR fe.currency = v_expected_currency)
     AND sbfe.settlement_batch_id IS NULL
   ORDER BY abs(extract(epoch FROM (fe.occurred_at - v_anchor_at))) ASC, fe.occurred_at ASC
   LIMIT 1;

  IF v_match.id IS NULL THEN
    v_resp.status := 'pending';
    v_resp.workflow_status := NULL;
    v_resp.next_run_at := now() + make_interval(secs => v_poll_seconds);
    v_resp.operation_result := jsonb_strip_nulls(jsonb_build_object(
      'status', 'pending',
      'reason', 'no_match_selected',
      'expected_amount', v_expected_amount,
      'expected_currency', v_expected_currency
    ));
    RETURN v_resp;
  END IF;

  v_policy_resolution_id := public.log_settings_resolution(
    p_organization_id := v_batch.organization_id,
    p_category := 'bank_reconciliation_policy',
    p_winning_scope_type := v_policy_row.scope_type,
    p_winning_scope_id := v_policy_row.scope_id,
    p_winning_settings_id := v_policy_row.settings_id,
    p_winning_settings_version_id := v_policy_row.settings_version_id,
    p_winning_version := v_policy_row.version,
    p_scope_path := v_policy_row.scope_path,
    p_inputs := jsonb_strip_nulls(jsonb_build_object(
      'expected_amount', v_expected_amount,
      'matched_amount', v_match.amount,
      'matched_currency', v_match.currency,
      'direction', v_direction,
      'bank_account_id', v_bank_account_id
    )),
    p_merge_notes := NULL
  );

  SELECT settlement_event_id, attached
    INTO v_attach
    FROM public.attach_finance_event_to_settlement_v1(
      jsonb_strip_nulls(jsonb_build_object(
        'settlement_batch_id', v_batch.id,
        'finance_event_id', v_match.id,
        'finance_occurred_at', v_match.occurred_at,
        'idempotency_key', format('workflow_run:%s:step:%s:bank_statement_attach', p_run.id, p_step.id),
        'actor_system', v_actor_system,
        'payload', jsonb_strip_nulls(jsonb_build_object(
          'bank_account_id', v_bank_account_id,
          'bank_account_key', v_bank_account_key,
          'event_type', v_bank_statement_event_type
        ))
      ))
    )
    LIMIT 1;

  v_decision_id := public.log_decision(
    p_organization_id := v_batch.organization_id,
    p_decision_category := 'finance',
    p_resource_type := 'settlement_batch',
    p_resource_id := v_batch.id,
    p_decision_point := 'bank_statement_match',
    p_decision_outcome := 'matched',
    p_performed_by_system := 'workflow_handlers.execute_bank_statement_match_v1',
    p_correlation_id := public.current_correlation_id(),
    p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
      'expected_task_id', v_expected_task_id,
      'expected_amount', v_expected_amount,
      'expected_currency', v_expected_currency,
      'matched_finance_event_id', v_match.id,
      'matched_finance_occurred_at', v_match.occurred_at,
      'matched_amount', v_match.amount,
      'matched_currency', v_match.currency,
      'direction', v_direction,
      'bank_account_id', v_bank_account_id,
      'bank_account_key', v_bank_account_key,
      'match_window_start', v_window_start,
      'match_window_end', v_window_end,
      'amount_tolerance', v_amount_tolerance,
      'settlement_event_id', v_attach.settlement_event_id,
      'actor_system', v_actor_system
    )),
    p_decision_reason := NULL,
    p_settings_resolution_id := v_policy_resolution_id
  );

  v_resp.status := 'completed';
  v_resp.workflow_status := NULL;
  v_resp.operation_result := jsonb_strip_nulls(jsonb_build_object(
    'status', 'matched',
    'expected_task_id', v_expected_task_id,
    'expected_amount', v_expected_amount,
    'expected_currency', v_expected_currency,
    'bank_account_id', v_bank_account_id,
    'bank_account_key', v_bank_account_key,
    'bank_statement_event_type', v_bank_statement_event_type,
    'matched_finance_event_id', v_match.id,
    'matched_finance_occurred_at', v_match.occurred_at,
    'matched_amount', v_match.amount,
    'matched_currency', v_match.currency,
    'settlement_event_id', v_attach.settlement_event_id,
    'decision_log_id', v_decision_id,
    'bank_reconciliation_policy_settings_resolution_id', v_policy_resolution_id
  ));
  v_resp.context_patch := jsonb_build_object(
    v_context_key,
    jsonb_strip_nulls(jsonb_build_object(
      'status', 'matched',
      'expected_task_id', v_expected_task_id,
      'expected_amount', v_expected_amount,
      'currency', COALESCE(v_match.currency, v_expected_currency),
      'bank_account_id', v_bank_account_id,
      'bank_account_key', v_bank_account_key,
      'bank_statement_event_type', v_bank_statement_event_type,
      'matched_finance_event_id', v_match.id,
      'matched_finance_occurred_at', v_match.occurred_at,
      'matched_amount', v_match.amount,
      'settlement_event_id', v_attach.settlement_event_id,
      'decision_log_id', v_decision_id,
      'bank_reconciliation_policy_settings_resolution_id', v_policy_resolution_id
    ))
  );
  RETURN v_resp;
END;
$function$;

CREATE OR REPLACE FUNCTION workflow_handlers.execute_settings_apply_v1(p_step workflow_run_steps, p_run workflow_runs, p_operation_result jsonb DEFAULT '{}'::jsonb)
 RETURNS workflow_handler_response
 LANGUAGE plpgsql
AS $function$
DECLARE
    v_ctx JSONB := COALESCE(p_run.context, '{}'::jsonb);
    v_task_id UUID := COALESCE(
      NULLIF(v_ctx->>'manual_review_task_id', ''),
      NULLIF(p_step.operation_result->>'manual_review_task_id', ''),
      NULLIF(v_ctx#>>'{manual_review,task_id}', ''),
      NULLIF(p_operation_result->>'manual_review_task_id', '')
    )::UUID;

    v_task public.manual_review_tasks%ROWTYPE;
    v_settings_version_id UUID;
    v_sv public.settings_versions%ROWTYPE;
    v_run_org UUID := public.resolve_workflow_context_org_id(v_ctx, p_run.workflow_template_id);

    v_org UUID;
    v_now TIMESTAMPTZ := public.workflow_now();
    v_resp workflow_handler_response;
BEGIN
    IF v_task_id IS NULL THEN
        RAISE EXCEPTION 'settings_apply: manual_review_task_id missing from workflow context (workflow_run_id=%)', p_run.id;
    END IF;

    SELECT * INTO v_task FROM public.manual_review_tasks mrt WHERE mrt.id = public.workflow_run_record_id_v1(p_run, 'public.manual_review_tasks', v_task_id::text);
    IF NOT FOUND THEN
        RAISE EXCEPTION 'settings_apply: manual_review_task_id % not found', v_task_id;
    END IF;

    -- Older runs linked the task directly in context before tasks recorded the run ID.
    IF (v_task.metadata ? 'workflow_run_id' OR NULLIF(v_ctx->>'manual_review_task_id', '') IS NULL)
       AND v_task.metadata->>'workflow_run_id' IS DISTINCT FROM p_run.id::text THEN
        RAISE EXCEPTION 'settings_apply: manual review does not belong to this workflow run'
          USING ERRCODE = '42501';
    END IF;

    IF v_task.status <> 'resolved' OR v_task.resolution_outcome IS DISTINCT FROM 'approved' THEN
        v_resp.status := 'failed';
        v_resp.last_error := 'settings_apply: approval missing or rejected';
        v_resp.operation_result := jsonb_strip_nulls(jsonb_build_object(
          'manual_review_task_id', v_task_id,
          'resolution_outcome', v_task.resolution_outcome,
          'resolution_notes', v_task.resolution_notes
        ));
        RETURN v_resp;
    END IF;

    -- Only the approval of a settings change counts, and only for the change that the reviewer saw.
    IF v_task.task_type IS DISTINCT FROM 'settings_approval' OR v_task.resource_type IS DISTINCT FROM 'settings_version' OR v_task.resource_id IS NULL THEN
      RAISE EXCEPTION 'settings_apply: manual review is not about a settings version' USING ERRCODE = '42501';
    END IF;
    v_settings_version_id := v_task.resource_id;

    SELECT *
      INTO v_sv
      FROM public.settings_versions sv
     WHERE sv.id = v_settings_version_id
       AND (v_run_org = '00000000-0000-0000-0000-000000000000'
         OR public.resolve_organization_id_for_scope_v1(sv.scope_type, sv.scope_id) = v_run_org
         -- A setting without an organization, such as a platform default, is between two people of the platform.
         OR public.resolve_organization_id_for_scope_v1(sv.scope_type, sv.scope_id) IS NULL
           AND (SELECT count(*) FROM public.users u WHERE u.id IN (sv.requested_by, v_task.resolved_by)
                 AND u.access_scope_type = 'platform' AND lower(COALESCE(NULLIF(btrim(u.status), ''), 'active')) = 'active') = 2)
     LIMIT 1;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'settings_apply: settings_versions row not found for id=%', v_settings_version_id;
    END IF;

    IF v_task.resolved_by IS NULL OR v_sv.requested_by = v_task.resolved_by THEN
      RAISE EXCEPTION 'settings_apply: a settings change needs the approval of a second person' USING ERRCODE = '42501';
    END IF;

    v_org := COALESCE(v_task.organization_id, NULLIF(v_ctx->'payload'->>'organization_id', '')::UUID, public.current_user_org_id());
    IF v_org IS NULL THEN
      RAISE EXCEPTION 'settings_apply: organization_id missing for decision log (settings_version_id=%)', v_settings_version_id;
    END IF;

    -- An approved removal ends the value kept at this level, so the level above applies again.
    IF v_sv.removes_override THEN
        PERFORM public.settings_override_end_v1(v_settings_version_id, v_task.resolved_by);

        PERFORM public.log_decision(
            p_organization_id := v_org,
            p_decision_category := 'settings',
            p_resource_type := 'settings_version',
            p_resource_id := v_settings_version_id,
            p_decision_point := 'remove_override',
            p_decision_outcome := 'removed',
            p_performed_by_system := 'workflow_engine',
            p_correlation_id := NULL,
            p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
              'category', v_sv.category,
              'scope_type', v_sv.scope_type,
              'scope_id', v_sv.scope_id,
              'manual_review_task_id', v_task_id,
              'approved_by', v_task.resolved_by
            )),
            p_decision_reason := v_sv.change_reason
        );

        v_resp.status := 'completed';
        v_resp.operation_result := jsonb_strip_nulls(jsonb_build_object(
          'settings_version_id', v_settings_version_id,
          'category', v_sv.category,
          'scope_type', v_sv.scope_type,
          'scope_id', v_sv.scope_id,
          'override_removed', TRUE
        ));
        v_resp.context_patch := jsonb_build_object('settings_applied', v_resp.operation_result || jsonb_build_object('applied_at', v_now));
        RETURN v_resp;
    END IF;

    -- Two approved requests can be applied out of order. The older one must not undo the newer one.
    IF public.settings_change_superseded_v1(v_sv) THEN
        v_resp.status := 'failed';
        v_resp.last_error := 'settings_apply: settings_change_superseded';
        v_resp.operation_result := jsonb_build_object(
          'manual_review_task_id', v_task_id,
          'settings_version_id', v_settings_version_id,
          'reason', 'settings_change_superseded'
        );
        RETURN v_resp;
    END IF;

    -- Keep append-only history monotonic even when the previous row was future-dated.
    UPDATE public.settings_versions
       SET effective_until = GREATEST(
             v_now,
             effective_from + INTERVAL '1 microsecond'
           )
     WHERE category = v_sv.category
       AND scope_type = v_sv.scope_type
       AND scope_hash = v_sv.scope_hash
       AND approved_at IS NOT NULL
       AND effective_until IS NULL
       AND id <> v_settings_version_id;

    UPDATE public.settings_versions
       SET approved_at = COALESCE(approved_at, v_task.resolved_at, v_now),
           approved_by = COALESCE(approved_by, v_task.resolved_by),
           effective_from = CASE WHEN approved_at IS NULL THEN v_now ELSE effective_from END
     WHERE id = v_settings_version_id
       AND scope_hash = v_sv.scope_hash;

    INSERT INTO public.settings (
      id,
      category,
      scope_type,
      scope_id,
      scope_hash,
      settings_version_id,
      cached_value,
      last_updated
    ) VALUES (
      gen_random_uuid(),
      v_sv.category,
      v_sv.scope_type,
      v_sv.scope_id,
      v_sv.scope_hash,
      v_settings_version_id,
      v_sv.value,
      v_now
    )
    ON CONFLICT (category, scope_type, scope_hash) DO UPDATE
    SET scope_id = EXCLUDED.scope_id,
        settings_version_id = EXCLUDED.settings_version_id,
        cached_value = EXCLUDED.cached_value,
        last_updated = EXCLUDED.last_updated;

    PERFORM public.log_decision(
        p_organization_id := v_org,
        p_decision_category := 'settings',
        p_resource_type := 'settings_version',
        p_resource_id := v_settings_version_id,
        p_decision_point := 'apply',
        p_decision_outcome := 'applied',
        p_performed_by_system := 'workflow_engine',
        p_correlation_id := NULL,
        p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
          'category', v_sv.category,
          'scope_type', v_sv.scope_type,
          'scope_id', v_sv.scope_id,
          'manual_review_task_id', v_task_id,
          'approved_by', v_task.resolved_by
        )),
        p_decision_reason := NULL
    );

    v_resp.status := 'completed';
    v_resp.operation_result := jsonb_strip_nulls(jsonb_build_object(
      'settings_version_id', v_settings_version_id,
      'category', v_sv.category,
      'scope_type', v_sv.scope_type,
      'scope_id', v_sv.scope_id
    ));
    v_resp.context_patch := jsonb_strip_nulls(jsonb_build_object(
      'settings_applied', jsonb_build_object(
        'settings_version_id', v_settings_version_id,
        'category', v_sv.category,
        'scope_type', v_sv.scope_type,
        'scope_id', v_sv.scope_id,
        'applied_at', v_now
      )
    ));
    RETURN v_resp;
END;
$function$;

COMMIT;
