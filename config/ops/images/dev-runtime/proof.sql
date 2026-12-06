GRANT USAGE ON SCHEMA public TO masarx_dev_proof;
GRANT EXECUTE ON FUNCTION public.workflow_template_scope_contract_valid_v1(text, uuid) TO masarx_dev_proof;
GRANT SELECT (id, organization_id, status, created_at) ON public.clients TO masarx_dev_proof;
GRANT SELECT, INSERT, DELETE ON public.workflow_templates, public.workflow_template_steps, public.outbound_calls
  TO masarx_dev_proof;
GRANT SELECT, DELETE ON public.workflow_runs TO masarx_dev_proof;
GRANT SELECT ON public.workflow_run_steps TO masarx_dev_proof;

CREATE POLICY dev_proof_clients ON public.clients FOR SELECT TO masarx_dev_proof
  USING (status = 'active');
CREATE POLICY dev_proof_templates ON public.workflow_templates FOR ALL TO masarx_dev_proof
  USING (scope_type = 'tenant' AND name LIKE 'workflow-template-%')
  WITH CHECK (scope_type = 'tenant' AND name LIKE 'workflow-template-%');
CREATE POLICY dev_proof_template_steps ON public.workflow_template_steps FOR ALL TO masarx_dev_proof
  USING (EXISTS (SELECT FROM public.workflow_templates t WHERE t.id = workflow_template_id))
  WITH CHECK (operation_name = 'workflow_control'
    AND EXISTS (SELECT FROM public.workflow_templates t WHERE t.id = workflow_template_id));
CREATE POLICY dev_proof_runs_read ON public.workflow_runs FOR SELECT TO masarx_dev_proof
  USING (context->>'proof' = 'masarx.deployed-api-caller-guarded-egress.v3' AND context ? 'proof_run_id');
CREATE POLICY dev_proof_runs_delete ON public.workflow_runs FOR DELETE TO masarx_dev_proof
  USING (context->>'proof' = 'masarx.deployed-api-caller-guarded-egress.v3' AND context ? 'proof_run_id');
CREATE POLICY dev_proof_run_steps ON public.workflow_run_steps FOR SELECT TO masarx_dev_proof
  USING (EXISTS (SELECT FROM public.workflow_runs r WHERE r.id = workflow_run_id));
CREATE POLICY dev_proof_outbound ON public.outbound_calls FOR ALL TO masarx_dev_proof
  USING (context->>'proof' = 'masarx.deployed-api-caller-guarded-egress.v3' AND context ? 'proof_run_id')
  WITH CHECK (context->>'proof' = 'masarx.deployed-api-caller-guarded-egress.v3' AND context ? 'proof_run_id'
    AND call_type = 'client_webhook'
    AND EXISTS (SELECT FROM public.workflow_run_steps s WHERE s.id = workflow_run_step_id));

CREATE FUNCTION masarx_dev_slot.start_workflow_run(template uuid, context jsonb)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, extensions
AS $$
BEGIN
  IF context->>'proof' IS DISTINCT FROM 'masarx.deployed-api-caller-guarded-egress.v3'
    OR context->>'managed_by' IS DISTINCT FROM 'integration_plugin'
    OR (context->>'proof_run_id')::uuid IS NULL
    OR NOT EXISTS (
      SELECT FROM public.workflow_templates t
        JOIN public.clients c ON c.organization_id = t.scope_id
      WHERE t.id = template AND t.scope_type = 'tenant' AND t.name LIKE 'workflow-template-%'
        AND c.id = (context->>'client_id')::uuid AND c.status = 'active'
        AND c.organization_id = (context->>'organization_id')::uuid
    )
  THEN
    RAISE EXCEPTION 'Invalid synthetic proof workflow' USING ERRCODE = '42501';
  END IF;
  RETURN public.start_workflow_run(template, context);
END;
$$;
REVOKE ALL ON FUNCTION masarx_dev_slot.start_workflow_run(uuid, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION masarx_dev_slot.start_workflow_run(uuid, jsonb) TO masarx_dev_proof;
