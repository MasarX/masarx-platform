BEGIN;
SET LOCAL lock_timeout = '30s';

-- Keep the installed envelope implementation and require a role for named API calls.
DO $migration$
DECLARE
  v_envelope REGPROCEDURE := 'api.resolve_mobile_shell_policy(text,jsonb)'::regprocedure;
  v_definition TEXT := pg_get_functiondef(v_envelope);
  v_comment TEXT := obj_description(v_envelope, 'pg_proc');
  v_old_header CONSTANT TEXT :=
    'CREATE OR REPLACE FUNCTION api.resolve_mobile_shell_policy(p_active_role text DEFAULT ''driver''::text, p_context jsonb DEFAULT ''{}''::jsonb)';
  v_new_header CONSTANT TEXT :=
    'CREATE OR REPLACE FUNCTION api.resolve_mobile_shell_policy(p_active_role text, p_context jsonb DEFAULT ''{}''::jsonb)';
BEGIN
  IF split_part(v_definition, chr(10), 1) IS DISTINCT FROM v_old_header
     OR NOT EXISTS (
       SELECT 1 FROM pg_proc
       WHERE oid = v_envelope AND proowner = current_user::regrole AND NOT prosecdef
     ) THEN
    RAISE EXCEPTION 'Unexpected installed API mobile shell policy envelope';
  END IF;

  DROP FUNCTION api.resolve_mobile_shell_policy(TEXT, JSONB) RESTRICT;
  EXECUTE overlay(v_definition PLACING v_new_header FROM 1 FOR length(v_old_header));

  IF v_comment IS NOT NULL THEN
    EXECUTE 'COMMENT ON FUNCTION api.resolve_mobile_shell_policy(TEXT, JSONB) IS ' || quote_literal(v_comment);
  END IF;
END;
$migration$;

-- Preserve existing calls that omit both envelope arguments.
CREATE FUNCTION api.resolve_mobile_shell_policy()
RETURNS JSONB
LANGUAGE sql
SECURITY INVOKER
SET search_path TO public, extensions, pg_temp
AS $function$
  SELECT public.resolve_mobile_shell_policy();
$function$;

REVOKE ALL ON FUNCTION api.resolve_mobile_shell_policy(TEXT, JSONB), api.resolve_mobile_shell_policy()
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION api.resolve_mobile_shell_policy(TEXT, JSONB), api.resolve_mobile_shell_policy()
  TO authenticated, service_role;

NOTIFY pgrst, 'reload schema';
COMMIT;
