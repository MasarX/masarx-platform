-- A client or sender account sees only its own workflow runs. Until now the row policy checked the organization
-- alone, so a client admin could read every run of the organization, with the recipients and results in its context.
--
-- Whose run it is comes from the context the server writes when it starts the run: client_id and sender_id, or the
-- event payload for a run started by a domain event. A run that names no client stays with the organization.
-- A run started by another run copies that run's context, which can belong to another client, and its own client_id
-- can come from the trigger's settings, so client and sender accounts do not see it.
--
-- Organization and platform accounts keep the access they have. Steps, views and the list and detail reads follow
-- this policy. No data, column, signature or grant changes, so the prior release keeps working.
BEGIN;
SET LOCAL lock_timeout = '10s';

ALTER POLICY workflow_runs_isolation_policy ON public.workflow_runs
USING (
  COALESCE((context->>'organization_id')::uuid, (SELECT public.current_user_org_id()))
    = (SELECT public.current_user_org_id())
  AND (
    (SELECT public.current_user_scope_type()) IN ('tenant', 'platform')
    OR (
      context->>'trigger_source' IS DISTINCT FROM 'workflow_run_trigger'
      AND (
        (
          (SELECT public.current_user_scope_type()) = 'client'
          AND CASE
            WHEN COALESCE(context->>'client_id',
                CASE WHEN context->>'trigger_source' = 'domain_event' THEN context#>>'{payload,client_id}' END) IS NOT NULL
              THEN COALESCE(context->>'client_id', context#>>'{payload,client_id}')
                = (SELECT public.current_user_scope_id())::text
            ELSE COALESCE(context->>'sender_id',
                CASE WHEN context->>'trigger_source' = 'domain_event' THEN context#>>'{payload,sender_id}' END)
              IN (SELECT s.id::text FROM public.senders s WHERE s.client_id = (SELECT public.current_user_scope_id()))
          END
        )
        OR (
          (SELECT public.current_user_scope_type()) = 'sender'
          AND COALESCE(context->>'sender_id',
              CASE WHEN context->>'trigger_source' = 'domain_event' THEN context#>>'{payload,sender_id}' END)
            = (SELECT public.current_user_scope_id())::text
        )
      )
    )
  )
);

-- This read runs with the owner's rights, so the policy above does not reach it. The api function is the only way in
-- for a signed-in user; it now asks the policy first.
CREATE OR REPLACE FUNCTION api.ui_get_workflow_run_output_status_v1(
  p_workflow_run_id uuid,
  p_output_url_paths text[] DEFAULT NULL::text[]
)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
BEGIN
  IF public.current_user_scope_type() IN ('client', 'sender')
     AND NOT EXISTS (SELECT 1 FROM public.workflow_runs wr WHERE wr.id = p_workflow_run_id) THEN
    RAISE EXCEPTION 'ui_get_workflow_run_output_status_v1 access denied for workflow_run %', p_workflow_run_id
      USING ERRCODE = '42501';
  END IF;

  RETURN public.ui_get_workflow_run_output_status_v1(p_workflow_run_id, p_output_url_paths);
END;
$function$;

COMMIT;
