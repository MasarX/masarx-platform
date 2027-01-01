-- Applied atomically on bootstrap and every forward release, including unchanged migration ledgers.
-- Only the release runner writes these values, using the same fixture keys as the journey seed.
ALTER TABLE masarx_dev_slot.identity
  ADD COLUMN IF NOT EXISTS proof_organization_id uuid,
  ADD COLUMN IF NOT EXISTS proof_client_id uuid;

-- No tenant argument: the proof role can learn only whether its own fixture is eligible.
CREATE OR REPLACE FUNCTION masarx_dev_slot.proof_target()
RETURNS TABLE (id uuid, organization_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT c.id, c.organization_id
    FROM masarx_dev_slot.identity i
    JOIN public.clients c ON c.id = i.proof_client_id AND c.organization_id = i.proof_organization_id
    JOIN public.organizations o ON o.id = c.organization_id
   WHERE c.status = 'active' AND o.billing_status = 'active'
     AND public.organization_access_open_v1(o.id) IS TRUE;
$$;
REVOKE ALL ON FUNCTION masarx_dev_slot.proof_target() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION masarx_dev_slot.proof_target() TO masarx_dev_proof;

-- Recheck writes without preventing cleanup if access closes after the proof starts.
ALTER POLICY dev_proof_clients ON public.clients
  USING (id = (SELECT id FROM masarx_dev_slot.proof_target()));
ALTER POLICY dev_proof_templates ON public.workflow_templates
  WITH CHECK (scope_type = 'tenant' AND name LIKE 'workflow-template-%'
    AND scope_id = (SELECT organization_id FROM masarx_dev_slot.proof_target()));
ALTER POLICY dev_proof_outbound ON public.outbound_calls
  WITH CHECK (context->>'proof' = 'masarx.deployed-api-caller-guarded-egress.v3' AND context ? 'proof_run_id'
    AND call_type = 'client_webhook' AND target_type = 'client'
    AND EXISTS (SELECT FROM masarx_dev_slot.proof_target() c
      WHERE c.id = target_id AND c.organization_id::text = context->>'organization_id')
    AND EXISTS (SELECT FROM public.workflow_run_steps s WHERE s.id = workflow_run_step_id));

CREATE OR REPLACE FUNCTION masarx_dev_slot.start_workflow_run(template uuid, context jsonb)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, extensions, pg_temp
AS $$
BEGIN
  IF context->>'proof' IS DISTINCT FROM 'masarx.deployed-api-caller-guarded-egress.v3'
    OR context->>'managed_by' IS DISTINCT FROM 'integration_plugin'
    OR (context->>'proof_run_id')::uuid IS NULL
    OR NOT EXISTS (
      SELECT FROM public.workflow_templates t
        JOIN masarx_dev_slot.proof_target() c ON c.organization_id = t.scope_id
      WHERE t.id = template AND t.scope_type = 'tenant' AND t.name LIKE 'workflow-template-%'
        AND c.id = (context->>'client_id')::uuid
        AND c.organization_id = (context->>'organization_id')::uuid
    )
  THEN
    RAISE EXCEPTION 'Invalid synthetic proof workflow' USING ERRCODE = '42501';
  END IF;
  RETURN public.start_workflow_run(template, context);
END;
$$;
REVOKE ALL ON FUNCTION masarx_dev_slot.start_workflow_run(uuid, jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION masarx_dev_slot.start_workflow_run(uuid, jsonb) TO masarx_dev_proof;
