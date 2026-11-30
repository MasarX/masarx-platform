BEGIN;
SET LOCAL lock_timeout = '10s';

DO $patch$
DECLARE
  v_definition TEXT := pg_get_functiondef('public.get_webhook_source_by_token(text)'::regprocedure);
  v_old CONSTANT TEXT := 'ORDER BY ws.created_at DESC';
  v_new CONSTANT TEXT := 'ORDER BY ws.created_at DESC, ws.id DESC';
BEGIN
  IF (length(v_definition) - length(replace(v_definition, v_old, ''))) IS DISTINCT FROM length(v_old) THEN
    RAISE EXCEPTION 'Unexpected webhook source token resolver ordering';
  END IF;

  EXECUTE replace(v_definition, v_old, v_new);
END;
$patch$;

REVOKE EXECUTE ON FUNCTION public.get_webhook_source_by_token(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_webhook_source_by_token(TEXT) TO edge_webhook_role;

COMMIT;
