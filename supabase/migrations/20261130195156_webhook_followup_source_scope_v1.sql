BEGIN;
SET LOCAL lock_timeout = '10s';

DO $patch$
DECLARE
  v_definition TEXT := pg_get_functiondef('public.workflow_intake_webhook_core_v1(text,jsonb,text,jsonb)'::regprocedure);
  v_old CONSTANT TEXT := $old$  v_template_id := public.resolve_webhook_followup_template_id_v1(v_policy_body, v_canonical_intent);$old$;
  v_new CONSTANT TEXT := $new$  IF v_policy_scope_type = 'source' THEN
    v_template_id := public.resolve_webhook_followup_template_id_v1(v_policy_body, v_canonical_intent);
  END IF;$new$;
BEGIN
  IF (length(v_definition) - length(replace(v_definition, v_old, ''))) IS DISTINCT FROM length(v_old) THEN
    RAISE EXCEPTION 'Unexpected webhook intake follow-up template selector';
  END IF;

  EXECUTE replace(v_definition, v_old, v_new);
END;
$patch$;

REVOKE EXECUTE ON FUNCTION public.workflow_intake_webhook_core_v1(TEXT, JSONB, TEXT, JSONB) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.workflow_intake_webhook_core_v1(TEXT, JSONB, TEXT, JSONB)
  TO anon, authenticated, edge_webhook_role, service_role;

COMMIT;
