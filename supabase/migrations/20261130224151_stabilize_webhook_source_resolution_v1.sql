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

DO $patch$
DECLARE
  v_definition TEXT := pg_get_functiondef('public.workflow_intake_webhook_core_v1(text,jsonb,text,jsonb)'::regprocedure);
  v_declaration CONSTANT TEXT := '  v_existing_ack RECORD;';
  v_lookup CONSTANT TEXT := $old$  IF v_idempotency_key IS NOT NULL THEN
    SELECT ah.webhook_inbox_id,$old$;
  v_filter CONSTANT TEXT := $old$      AND ah.idempotency_key = v_idempotency_key
    ORDER BY ah.ack_sent_at DESC$old$;
  v_claim_filter CONSTANT TEXT := $new$      AND CASE WHEN v_conflicting_inbox_id IS NULL THEN ah.idempotency_key = v_idempotency_key
               ELSE wi.id = v_conflicting_inbox_id AND ah.organization_id = v_organization_id
          END
    ORDER BY CASE WHEN v_conflicting_inbox_id IS NOT NULL THEN ah.ack_sent_at END ASC,
             ah.ack_sent_at DESC$new$;
  v_authentication CONSTANT TEXT := $old$  v_hmac_config := v_policy_body->'validation'->'hmac';$old$;
  v_missing_ack CONSTANT TEXT := $new$  IF v_conflicting_inbox_id IS NOT NULL THEN
    RETURN jsonb_build_object(
      'correlation_id', v_correlation_id,
      'status', 409,
      'headers', jsonb_build_object('content-type', 'application/json'),
      'body', jsonb_build_object('error', 'Stored webhook acknowledgement is unavailable'),
      'ack_outcome', 'ack_failed',
      'response_outcome', 'response_failed',
      'response_mode', v_ack_mode,
      'response_reason', 'webhook_ack_unavailable'
    );
  END IF;

$new$;
  v_claim CONSTANT TEXT := $old$  PERFORM insert_webhook_inbox_record(
    v_webhook_id,
    v_source.id,
    v_source.provider_type,
    COALESCE(v_payload, '{}'::jsonb),
    v_persisted_headers,
    CASE WHEN v_ack_outcome = 'ack_failed' THEN 'failed' ELSE v_processing_status END,
    v_correlation_id,
    v_idempotency_key
  );$old$;
  v_recover CONSTANT TEXT := $new$  DECLARE
    v_conflict_schema TEXT;
    v_conflict_table TEXT;
    v_conflict_constraint TEXT;
  BEGIN
$new$ || regexp_replace(v_claim, '^(.)', '  \1', 'gn') || $new$
  EXCEPTION
    WHEN unique_violation THEN
      GET STACKED DIAGNOSTICS v_conflict_schema = SCHEMA_NAME,
        v_conflict_table = TABLE_NAME, v_conflict_constraint = CONSTRAINT_NAME;
      IF v_idempotency_key IS NULL
         OR v_conflict_schema IS DISTINCT FROM 'public'
         OR v_conflict_table IS DISTINCT FROM 'webhook_inbox'
         OR COALESCE(v_conflict_constraint, '') NOT IN (
           'idx_webhook_inbox_source_idempotency', 'webhook_inbox_webhook_source_id_external_id_key'
         ) THEN
        RAISE;
      END IF;

      SELECT wi.id INTO v_conflicting_inbox_id
      FROM public.webhook_inbox wi
      WHERE wi.webhook_source_id = v_source.id AND wi.idempotency_key = v_idempotency_key;
      IF v_conflicting_inbox_id IS NULL THEN
        RAISE;
      END IF;

      -- The unique index waited for the winner. Read its committed ACK before any run can start.
      CONTINUE;
  END;
  EXIT;$new$;
  v_anchor TEXT;
  v_start INT := strpos(v_definition, v_lookup);
  v_end INT := strpos(v_definition, v_claim) + length(v_claim);
  v_scope TEXT;
BEGIN
  FOREACH v_anchor IN ARRAY ARRAY[v_declaration, v_lookup, v_filter, v_authentication, v_claim] LOOP
    IF (length(v_definition) - length(replace(v_definition, v_anchor, ''))) IS DISTINCT FROM length(v_anchor) THEN
      RAISE EXCEPTION 'Unexpected webhook intake inbox claim definition';
    END IF;
  END LOOP;
  IF NOT (v_start < strpos(v_definition, v_filter)
          AND strpos(v_definition, v_filter) < strpos(v_definition, v_authentication)
          AND strpos(v_definition, v_authentication) < strpos(v_definition, v_claim)) THEN
    RAISE EXCEPTION 'Unexpected webhook intake inbox claim order';
  END IF;

  v_scope := substring(v_definition FROM v_start FOR v_end - v_start);
  v_scope := replace(v_scope, v_filter, v_claim_filter);
  v_scope := replace(v_scope, v_authentication, v_missing_ack || v_authentication);
  v_scope := replace(v_scope, v_claim, v_recover);
  v_definition := overlay(v_definition PLACING
    E'  LOOP\n' || regexp_replace(v_scope, '^(.)', '  \1', 'gn') || E'\n  END LOOP;'
    FROM v_start FOR v_end - v_start);
  v_definition := replace(v_definition, v_declaration, v_declaration || E'\n  v_conflicting_inbox_id UUID;');

  EXECUTE v_definition;
END;
$patch$;

REVOKE EXECUTE ON FUNCTION public.workflow_intake_webhook_core_v1(TEXT, JSONB, TEXT, JSONB) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.workflow_intake_webhook_core_v1(TEXT, JSONB, TEXT, JSONB)
  TO anon, authenticated, edge_webhook_role, service_role;

COMMIT;
