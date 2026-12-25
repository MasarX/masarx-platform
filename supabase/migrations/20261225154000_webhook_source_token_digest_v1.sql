-- Resolve source tokens by an indexed SHA-256 digest instead of one bcrypt per
-- source. bcrypt stays as the proof for rows that have no digest yet; their
-- digest is stored the first time the token is used. The digest is internal:
-- no api view, directory or RPC returns it, and audit rows redact it.
BEGIN;
SET LOCAL lock_timeout = '10s';

ALTER TABLE public.webhook_sources
  ADD COLUMN IF NOT EXISTS auth_token_digest TEXT;
ALTER TABLE public.webhook_source_token_history
  ADD COLUMN IF NOT EXISTS retired_auth_token_digest TEXT;

COMMENT ON COLUMN public.webhook_sources.auth_token_digest IS
  'Internal SHA-256 lookup digest of the source token. NULL until the token is issued or first used. Never expose it.';
COMMENT ON COLUMN public.webhook_source_token_history.retired_auth_token_digest IS
  'Internal SHA-256 lookup digest of the retired token. NULL for tokens retired before digests existed. Never expose it.';

CREATE INDEX IF NOT EXISTS idx_webhook_sources_auth_token_digest
  ON public.webhook_sources (auth_token_digest);
CREATE INDEX IF NOT EXISTS idx_webhook_source_token_history_digest
  ON public.webhook_source_token_history (retired_auth_token_digest);

UPDATE public.audit_redaction_rules
   SET columns = array_append(columns, 'auth_token_digest')
 WHERE table_schema = 'public'
   AND table_name = 'webhook_sources'
   AND mode = 'denylist'
   AND NOT ('auth_token_digest' = ANY (columns));

CREATE OR REPLACE FUNCTION public.webhook_sources_hash_token()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
    IF NEW.auth_token IS NOT NULL THEN
        NEW.auth_token_hash := extensions.crypt(NEW.auth_token, extensions.gen_salt('bf'));
        NEW.auth_token_digest := encode(extensions.digest(NEW.auth_token, 'sha256'), 'hex');
        NEW.auth_token := NULL;
    ELSE
        IF NEW.auth_token_hash IS NULL AND TG_OP = 'UPDATE' THEN
            NEW.auth_token_hash := OLD.auth_token_hash;
        END IF;
        -- A hash written without its token has no known digest.
        IF TG_OP = 'INSERT' THEN
            NEW.auth_token_digest := NULL;
        ELSIF NEW.auth_token_hash IS DISTINCT FROM OLD.auth_token_hash THEN
            NEW.auth_token_digest := NULL;
        END IF;
    END IF;

    IF NEW.auth_token_hash IS NULL THEN
        RAISE EXCEPTION 'auth_token_hash must be set (use crypt())';
    END IF;

    RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION public.get_webhook_source_by_token(p_token text)
 RETURNS TABLE(id uuid, source_identifier text, provider_type text, organization_id uuid, sender_id uuid, client_id uuid, enabled boolean, mapping_config_id uuid)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'workflow_handlers', 'extensions', 'pg_temp'
AS $function$
#variable_conflict use_column
DECLARE
  v_digest TEXT;
  v_source_id UUID;
BEGIN
  IF p_token IS NOT NULL THEN
    v_digest := encode(extensions.digest(p_token, 'sha256'), 'hex');

    SELECT ws.id
      INTO v_source_id
      FROM public.webhook_sources ws
     WHERE ws.auth_token_digest = v_digest
     ORDER BY ws.created_at DESC, ws.id DESC
     LIMIT 1;

    IF v_source_id IS NULL THEN
      -- Only rows issued before digests existed still need bcrypt.
      SELECT ws.id
        INTO v_source_id
        FROM public.webhook_sources ws
       WHERE ws.auth_token_digest IS NULL
         AND extensions.crypt(p_token, ws.auth_token_hash) = ws.auth_token_hash
       ORDER BY ws.created_at DESC, ws.id DESC
       LIMIT 1;

      IF v_source_id IS NULL THEN
        RETURN;
      END IF;

      -- Skip rows that another request holds, archived rows (immutable) and rows
      -- that the deferred mapping check would reject: storing the digest must
      -- never fail or delay an authenticated request.
      IF current_setting('transaction_read_only') = 'off' THEN
        UPDATE public.webhook_sources target
           SET auth_token_digest = v_digest
         WHERE target.id = (
           SELECT ws.id
             FROM public.webhook_sources ws
             JOIN public.mapping_configs mc ON mc.id = ws.mapping_config_id
            WHERE ws.id = v_source_id
              AND ws.auth_token_digest IS NULL
              AND NOT public.webhook_source_metadata_is_archived_v1(ws.managed_metadata)
              AND (mc.organization_id IS NULL OR mc.organization_id = ws.organization_id)
              FOR UPDATE OF ws SKIP LOCKED
         );
      END IF;
    END IF;
  END IF;

  RETURN QUERY
  SELECT
      ws.id,
      ws.source_identifier,
      ws.provider_type,
      ws.organization_id,
      ws.sender_id,
      s.client_id,
      ws.enabled AND public.organization_access_open_v1(ws.organization_id),
      ws.mapping_config_id
  FROM public.webhook_sources ws
  LEFT JOIN public.senders s ON s.id = ws.sender_id
  WHERE p_token IS NULL OR ws.id = v_source_id
  ORDER BY ws.created_at DESC, ws.id DESC
  LIMIT CASE WHEN p_token IS NULL THEN 10 ELSE 1 END;
END;
$function$;

REVOKE EXECUTE ON FUNCTION public.get_webhook_source_by_token(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_webhook_source_by_token(TEXT) TO edge_webhook_role, service_role;

CREATE OR REPLACE FUNCTION public.resolve_retired_webhook_source_by_token_v1(p_token text)
 RETURNS TABLE(id uuid, source_identifier text, provider_type text, organization_id uuid, sender_id uuid, client_id uuid, enabled boolean, mapping_config_id uuid, token_history_id uuid, retired_reason text, retired_at timestamp with time zone)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
  SELECT
    ws.id,
    ws.source_identifier,
    ws.provider_type,
    h.organization_id,
    h.sender_id,
    COALESCE(h.client_id, s.client_id),
    ws.enabled,
    ws.mapping_config_id,
    h.id,
    h.retired_reason,
    h.retired_at
  FROM public.webhook_source_token_history h
  JOIN public.webhook_sources ws ON ws.id = h.source_id
  LEFT JOIN public.senders s ON s.id = h.sender_id
  WHERE NULLIF(btrim(COALESCE(p_token, '')), '') IS NOT NULL
    -- Digested history costs no bcrypt. Older history is append-only and keeps it.
    AND CASE
      WHEN h.retired_auth_token_digest IS NOT NULL
        THEN h.retired_auth_token_digest = encode(extensions.digest(p_token, 'sha256'), 'hex')
      ELSE extensions.crypt(p_token, h.retired_auth_token_hash) = h.retired_auth_token_hash
    END
  ORDER BY h.retired_at DESC, h.created_at DESC
  LIMIT 1;
$function$;

REVOKE EXECUTE ON FUNCTION public.resolve_retired_webhook_source_by_token_v1(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_retired_webhook_source_by_token_v1(TEXT)
  TO edge_webhook_role, edge_api_gateway_role, service_role;

CREATE OR REPLACE FUNCTION public.capture_webhook_source_token_lineage_v1()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_reason TEXT;
  v_client_id UUID;
  v_correlation_id UUID;
  v_correlation_text TEXT := NULLIF(current_setting('request.correlation_id', TRUE), '');
BEGIN
  IF OLD.auth_token_hash IS NULL THEN
    RETURN NEW;
  END IF;

  IF OLD.enabled IS TRUE AND NEW.enabled IS FALSE THEN
    v_reason := CASE
      WHEN lower(COALESCE(NEW.managed_metadata->>'lifecycle', '')) = 'archived' THEN 'archived'
      ELSE 'revoked'
    END;
  ELSIF OLD.auth_token_hash IS DISTINCT FROM NEW.auth_token_hash THEN
    v_reason := 'rotated';
  ELSE
    RETURN NEW;
  END IF;

  IF NEW.sender_id IS NOT NULL THEN
    SELECT s.client_id
      INTO v_client_id
      FROM public.senders s
     WHERE s.id = NEW.sender_id
     LIMIT 1;
  END IF;

  IF v_correlation_text IS NOT NULL THEN
    BEGIN
      v_correlation_id := v_correlation_text::UUID;
    EXCEPTION WHEN invalid_text_representation THEN
      v_correlation_id := NULL;
    END;
  END IF;

  INSERT INTO public.webhook_source_token_history (
    source_id,
    organization_id,
    client_id,
    sender_id,
    retired_auth_token_hash,
    retired_auth_token_digest,
    retired_reason,
    retired_by_user_id,
    correlation_id,
    metadata
  )
  VALUES (
    NEW.id,
    NEW.organization_id,
    v_client_id,
    NEW.sender_id,
    OLD.auth_token_hash,
    OLD.auth_token_digest,
    v_reason,
    auth.uid(),
    v_correlation_id,
    jsonb_strip_nulls(jsonb_build_object(
      'source_identifier', NEW.source_identifier,
      'previous_enabled', OLD.enabled,
      'next_enabled', NEW.enabled,
      'next_lifecycle', NULLIF(NEW.managed_metadata->>'lifecycle', '')
    ))
  );

  RETURN NEW;
END;
$function$;

COMMIT;
