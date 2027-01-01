-- Use the same verified tenant at claim, audit, answer processing and retry.
-- CREATE OR REPLACE retains the existing service-only grants.
BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE OR REPLACE FUNCTION public.resolve_organization_id_strict(
    p_resource_type TEXT,
    p_resource_id UUID
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $$
DECLARE
    v_org UUID;
BEGIN
    CASE p_resource_type
        WHEN 'provider' THEN
            SELECT organization_id INTO v_org FROM public.providers WHERE id = p_resource_id;
        WHEN 'client' THEN
            SELECT organization_id INTO v_org FROM public.clients WHERE id = p_resource_id;
        WHEN 'sender' THEN
            SELECT c.organization_id INTO v_org
            FROM public.senders s
            JOIN public.clients c ON c.id = s.client_id
            WHERE s.id = p_resource_id;
        WHEN 'shipment' THEN
            SELECT COALESCE(s.organization_id, c.organization_id) INTO v_org
            FROM public.shipments s
            JOIN public.clients c ON c.id = s.client_id
            WHERE s.id = p_resource_id;
        WHEN 'webhook_inbox' THEN
            SELECT ws.organization_id INTO v_org
            FROM public.webhook_inbox wi
            JOIN public.webhook_sources ws ON ws.id = wi.webhook_source_id
            WHERE wi.id = p_resource_id;
        WHEN 'outbound_call' THEN
            -- The BEFORE trigger validates the owner before the AFTER URL check.
            -- A shared provider or a shipment UUID alone cannot identify the tenant.
            SELECT oc.organization_id INTO v_org
            FROM public.outbound_calls oc
            WHERE oc.id = p_resource_id;
        WHEN 'alert_rule' THEN
            SELECT organization_id INTO v_org FROM public.alert_rules WHERE id = p_resource_id;
        WHEN 'circuit_breaker_state' THEN
            SELECT p.organization_id INTO v_org
            FROM public.circuit_breaker_state cbs
            JOIN public.providers p ON p.id = cbs.provider_id
            WHERE cbs.id = p_resource_id;
        ELSE
            RAISE EXCEPTION 'resolve_organization_id_strict: unsupported resource_type=%', p_resource_type;
    END CASE;

    IF v_org IS NULL THEN
        RAISE EXCEPTION 'Unable to resolve organization_id for resource_type=% resource_id=%', p_resource_type, p_resource_id;
    END IF;

    RETURN v_org;
END;
$$;

COMMENT ON FUNCTION public.resolve_organization_id_strict(TEXT, UUID) IS
  'Resolve the organization of a known resource. Outbound calls require a materialized owner, including historical rows.';

-- The Edge role can read these settings only for the call being answered.
-- Missing ownership must not fall back to a workflow, shipment or context hint.
CREATE OR REPLACE FUNCTION public.provider_answer_setting_organization_v1(p_category TEXT)
RETURNS UUID LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public', 'pg_temp' AS $$
  SELECT o.organization_id
    FROM public.outbound_calls o
   WHERE p_category IN ('client_webhook_policy', 'label_design', 'geocoding_policy')
     AND o.id = public.mapping_studio_try_uuid_v1(current_setting('app.answered_call_id', TRUE));
$$;

CREATE OR REPLACE FUNCTION public.provider_answer_setting_allowed_v1(p_category TEXT, p_context JSONB, p_scope_path JSONB)
RETURNS BOOLEAN LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO 'public', 'pg_temp' AS $$
DECLARE
  v_organization UUID := public.provider_answer_setting_organization_v1(p_category);
BEGIN
  RETURN v_organization IS NOT NULL
    AND COALESCE(public.mapping_studio_try_uuid_v1(p_context->>'organization_id'),
          (SELECT c.organization_id FROM public.clients c WHERE c.id = public.mapping_studio_try_uuid_v1(p_context->>'client_id')),
          (SELECT public.resolve_organization_id_for_scope_v1(x->>'scope_type', public.mapping_studio_try_uuid_v1(x->>'scope_id')) FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p_scope_path) = 'array' THEN p_scope_path ELSE '[]' END) x WHERE x->>'scope_type' <> 'global' LIMIT 1)) = v_organization
    AND NOT EXISTS (SELECT 1 FROM public.clients c WHERE c.id = public.mapping_studio_try_uuid_v1(p_context->>'client_id') AND c.organization_id <> v_organization);
END;
$$;

CREATE OR REPLACE FUNCTION public.apply_outbound_call_failover_v1(p_job_id uuid, p_candidate jsonb, p_performed_by_system text DEFAULT 'system'::text, p_correlation_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_job public.outbound_calls%ROWTYPE;
  v_run public.workflow_runs%ROWTYPE;
  v_step public.workflow_run_steps%ROWTYPE;
  v_dispatch JSONB;
  v_payload JSONB := '{}'::jsonb;
  v_context JSONB := '{}'::jsonb;
  v_step_metadata JSONB := '{}'::jsonb;
BEGIN
  IF COALESCE((p_candidate->>'applied')::BOOLEAN, FALSE) IS DISTINCT FROM TRUE THEN
    RETURN jsonb_build_object('applied', FALSE, 'reason', COALESCE(p_candidate->>'reason', 'candidate_not_applied'));
  END IF;

  SELECT *
  INTO v_job
  FROM public.outbound_calls
  WHERE id = p_job_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('applied', FALSE, 'reason', 'job_not_found');
  END IF;

  IF v_job.workflow_run_step_id IS NOT NULL THEN
    SELECT *
    INTO v_step
    FROM public.workflow_run_steps
    WHERE id = v_job.workflow_run_step_id;

    IF FOUND THEN
      SELECT *
      INTO v_run
      FROM public.workflow_runs
      WHERE id = v_step.workflow_run_id;

      v_context := COALESCE(v_run.context, '{}'::jsonb);
      v_step_metadata := COALESCE(v_step.metadata, '{}'::jsonb);
      v_payload := public.safe_jsonpath_query_first(
        jsonb_build_object(
          'context', COALESCE(v_run.context, '{}'::jsonb),
          'transformed_payload', COALESCE(v_run.context->'transformed_payload', '{}'::jsonb)
        ),
        COALESCE(v_step.metadata->>'payload_path', '$.transformed_payload')
      );
      IF v_payload IS NULL THEN
        v_payload := COALESCE(v_run.context->'transformed_payload', '{}'::jsonb);
      END IF;
    END IF;
  END IF;

  IF v_context = '{}'::jsonb THEN
    v_context := COALESCE(v_job.context, '{}'::jsonb);
  END IF;

  IF v_payload IS NULL OR v_payload = 'null'::jsonb THEN
    v_payload := COALESCE(v_job.context->'payload', v_job.body, '{}'::jsonb);
  END IF;

  -- A full URL in the step belongs to the provider that failed. The next provider keeps it only for its own origin.
  IF NOT EXISTS (
    SELECT 1 FROM public.operation_templates ot
     WHERE ot.id = (p_candidate->>'to_operation_template_id')::UUID
       AND public.outbound_url_origin_v1(ot.url_template)
           = public.outbound_url_origin_v1(v_step_metadata->>'override_url')
  ) THEN
    v_step_metadata := v_step_metadata - 'override_url';
  END IF;

  v_dispatch := public.build_outbound_call_dispatch_from_operation_template_v1(
    (p_candidate->>'to_operation_template_id')::UUID,
    v_context,
    v_payload,
    v_step_metadata,
    NULL
  );

  UPDATE public.outbound_calls
  SET
    target_id = (v_dispatch->>'provider_id')::UUID,
    method = v_dispatch->>'method',
    url = v_dispatch->>'url',
    headers = COALESCE(v_dispatch->'headers', '{}'::jsonb),
    body = COALESCE(v_dispatch->'body', '{}'::jsonb),
    context = jsonb_strip_nulls(
      (COALESCE(public.outbound_calls.context, '{}'::jsonb) - 'edge_dispatch')
      || jsonb_build_object(
        'operation_template_id', v_dispatch->>'operation_template_id',
        'operation_name', v_dispatch->>'operation_name',
        'payload', v_payload,
        'failover', jsonb_build_object(
          'active_provider_id', p_candidate->>'to_provider_id',
          'active_provider_name', p_candidate->>'to_provider_name',
          'last_trigger', p_candidate->>'trigger',
          'history', COALESCE(COALESCE(public.outbound_calls.context#>'{failover,history}', '[]'::jsonb), '[]'::jsonb)
            || jsonb_build_array(jsonb_strip_nulls(jsonb_build_object(
              'at', now(),
              'from_provider_id', p_candidate->>'from_provider_id',
              'from_provider_name', p_candidate->>'from_provider_name',
              'to_provider_id', p_candidate->>'to_provider_id',
              'to_provider_name', p_candidate->>'to_provider_name',
              'from_operation_template_id', p_candidate->>'from_operation_template_id',
              'to_operation_template_id', p_candidate->>'to_operation_template_id',
              'trigger', p_candidate->>'trigger',
              'status_code', p_candidate->'status_code',
              'error', p_candidate->>'error'
            )))
        )
      )
    ),
    updated_at = now()
  WHERE id = p_job_id;

  -- Validate the previous provider as before. The locked job owns the decision.
  PERFORM public.resolve_organization_id_strict('provider', (p_candidate->>'from_provider_id')::UUID);

  PERFORM public.log_decision(
    p_organization_id := v_job.organization_id,
    p_decision_category := 'provider_selection',
    p_resource_type := 'outbound_call',
    p_resource_id := p_job_id,
    p_decision_point := 'failover_resolution',
    p_decision_outcome := 'failed_over',
    p_performed_by_system := COALESCE(NULLIF(btrim(p_performed_by_system), ''), 'system'),
    p_correlation_id := p_correlation_id,
    p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
      'trigger', p_candidate->>'trigger',
      'status_code', p_candidate->'status_code',
      'error', p_candidate->>'error',
      'from_provider_id', p_candidate->>'from_provider_id',
      'to_provider_id', p_candidate->>'to_provider_id',
      'operation_name', p_candidate->>'operation_name'
    )),
    p_decision_reason := format(
      'Outbound call failover applied from provider %s to provider %s.',
      COALESCE(p_candidate->>'from_provider_name', p_candidate->>'from_provider_id'),
      COALESCE(p_candidate->>'to_provider_name', p_candidate->>'to_provider_id')
    )
  );

  RETURN jsonb_build_object(
    'applied', TRUE,
    'provider_id', v_dispatch->>'provider_id',
    'operation_template_id', v_dispatch->>'operation_template_id',
    'url', v_dispatch->>'url'
  );
END;
$function$;

COMMIT;
