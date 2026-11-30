BEGIN;
SET LOCAL client_min_messages = NOTICE;

DO $capture$
DECLARE
  v_function RECORD;
  v_hex TEXT;
  v_count INT;
  v_index INT;
BEGIN
  FOR v_function IN
    SELECT name, signature FROM (VALUES
      ('resolver', 'public.get_webhook_source_by_token(text)'::regprocedure),
      ('core', 'public.workflow_intake_webhook_core_v1(text,jsonb,text,jsonb)'::regprocedure)
    ) AS functions(name, signature)
  LOOP
    v_hex := encode(convert_to(pg_get_functiondef(v_function.signature), 'UTF8'), 'hex');
    v_count := (length(v_hex) + 1199) / 1200;
    FOR v_index IN 1..v_count LOOP
      RAISE NOTICE 'WEBHOOK_CATALOG_V1 % % % %', v_function.name, v_index,
        v_count, substr(v_hex, 1 + (v_index - 1) * 1200, 1200);
    END LOOP;
  END LOOP;

  RAISE EXCEPTION 'Webhook catalog capture complete. Replace this diagnostic before applying.';
END;
$capture$;

COMMIT;
