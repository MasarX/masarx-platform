-- A cancelled sign-in or a failed renewal keeps a working connection. Live body of the function from 20261019024000.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

CREATE OR REPLACE FUNCTION public.integration_connection_oauth_finish_v1(p_attempt_id uuid, p_claim_token uuid, p_secret_payload jsonb, p_oauth_metadata jsonb, p_status text, p_expires_at timestamp with time zone, p_status_reason text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  attempt public.integration_connection_oauth_attempts%ROWTYPE;
  connection public.integration_connections%ROWTYPE;
  context JSONB; secret JSONB; previous_secret JSONB; secret_id UUID; updated_count INT;
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN RAISE EXCEPTION 'OAuth completion conflict' USING ERRCODE='55000'; END IF;
  SELECT * INTO STRICT attempt FROM public.integration_connection_oauth_attempts WHERE id=p_attempt_id FOR UPDATE;
  SELECT * INTO STRICT connection FROM public.integration_connections WHERE id=attempt.connection_id FOR UPDATE;
  IF attempt.claim_token IS DISTINCT FROM p_claim_token OR p_claim_token IS NULL OR attempt.consumed_at IS NULL
    OR attempt.finished_at IS NOT NULL OR attempt.expires_at<=clock_timestamp()
    OR connection.credential_generation<>attempt.credential_generation OR connection.organization_id<>attempt.organization_id
    OR connection.owner_scope_type<>attempt.owner_scope_type OR connection.owner_scope_id<>attempt.owner_scope_id
    OR connection.revoked_at IS NOT NULL OR connection.status IN ('revoked','disabled')
    OR connection.auth_type<>'oauth2_authorization_code_pkce' OR p_status IS NULL OR p_status NOT IN ('ready','reauth_required')
  THEN RAISE EXCEPTION 'OAuth completion conflict' USING ERRCODE='55000'; END IF;
  PERFORM public.integration_connection_oauth_assert_actor_v1(attempt.actor_user_id,attempt.actor_session_id,
    connection.owner_scope_type,connection.owner_scope_id,connection.organization_id);
  context:=public.integration_connection_oauth_binding_v1(connection.id);
  IF context IS NULL OR context->>'binding_hash' IS DISTINCT FROM attempt.binding_hash
    OR context->'provider_binding' IS DISTINCT FROM attempt.provider_binding THEN
    RAISE EXCEPTION 'OAuth completion conflict' USING ERRCODE='55000';
  END IF;
  secret_id:=connection.credentials_vault_id;
  IF p_status='ready' THEN
    IF jsonb_typeof(p_secret_payload) IS DISTINCT FROM 'object'
      OR jsonb_typeof(p_secret_payload->'access_token') IS DISTINCT FROM 'string'
      OR NULLIF(p_secret_payload->>'access_token','') IS NULL OR octet_length(p_secret_payload::text)>65536
      OR (p_expires_at IS NOT NULL AND p_expires_at<=clock_timestamp()) THEN
      RAISE EXCEPTION 'OAuth completion conflict' USING ERRCODE='55000';
    END IF;
    IF attempt.operation='refresh' THEN
      SELECT decrypted_secret::jsonb INTO STRICT previous_secret FROM vault.decrypted_secrets WHERE id=connection.credentials_vault_id;
    END IF;
    secret:=jsonb_strip_nulls(jsonb_build_object('access_token',p_secret_payload->>'access_token',
      'refresh_token',COALESCE(NULLIF(p_secret_payload->>'refresh_token',''),previous_secret->>'refresh_token'),
      'token_type',p_secret_payload->>'token_type','scope',p_secret_payload->>'scope'));
    secret_id:=public.automation_marketplace_store_secret_payload_v1(connection.credentials_vault_id,secret);
  ELSIF p_secret_payload IS NOT NULL OR p_status_reason IS NULL OR p_status_reason NOT IN ('authorization_denied','token_exchange_failed','invalid_grant') THEN
    RAISE EXCEPTION 'OAuth completion conflict' USING ERRCODE='55000';
  END IF;
  -- A sign-in that was cancelled or a renewal that got no clear answer says nothing about the credentials in use, so a
  -- working connection keeps them. Only the provider refusing the stored grant ends it.
  IF p_status<>'ready' AND connection.status='ready' AND NOT (attempt.operation='refresh' AND p_status_reason='invalid_grant') THEN
    -- One renewal may be claimed per generation, so the next renewal needs a new one.
    IF attempt.operation='refresh' THEN
      UPDATE public.integration_connections SET credential_generation=credential_generation+1,
        last_tested_credential_generation=CASE WHEN last_tested_credential_generation=credential_generation
          THEN credential_generation+1 ELSE last_tested_credential_generation END
       WHERE id=connection.id;
    END IF;
    UPDATE public.integration_connection_oauth_attempts SET finished_at=clock_timestamp() WHERE id=attempt.id;
    RETURN jsonb_build_object('ok',TRUE,'connection_status',connection.status);
  END IF;
  UPDATE public.integration_connections SET credentials_vault_id=secret_id,credential_generation=credential_generation+1,
    secret_storage_mode='vault',verifier_secret_hash=NULL,status=p_status,expires_at=CASE WHEN p_status='ready' THEN p_expires_at ELSE expires_at END,
    oauth_metadata=jsonb_strip_nulls(jsonb_build_object('scope',p_oauth_metadata->>'scope','token_type',p_oauth_metadata->>'token_type')),
    metadata=(metadata-'status_reason')||jsonb_build_object('status_reason',CASE WHEN p_status='ready' THEN
      CASE WHEN attempt.operation='refresh' THEN 'refreshed' ELSE 'authorized' END ELSE p_status_reason END),
    updated_by=attempt.actor_user_id,updated_at=clock_timestamp(),last_rotated_at=CASE WHEN p_status='ready' THEN clock_timestamp() ELSE last_rotated_at END
   WHERE id=connection.id AND credential_generation=attempt.credential_generation AND revoked_at IS NULL AND status NOT IN ('revoked','disabled');
  GET DIAGNOSTICS updated_count=ROW_COUNT;
  IF updated_count<>1 THEN RAISE EXCEPTION 'OAuth completion conflict' USING ERRCODE='55000'; END IF;
  IF p_status='ready' THEN
    PERFORM public.automation_marketplace_sync_runtime_auth_config_v1(connection.id);
  ELSE
    UPDATE public.provider_auth_configs SET credentials='{}'::jsonb,credentials_vault_id=NULL,expires_at=clock_timestamp()
      WHERE id=connection.runtime_auth_config_id AND provider_id=connection.provider_id;
  END IF;
  UPDATE public.integration_connection_oauth_attempts SET finished_at=clock_timestamp() WHERE id=attempt.id AND claim_token=p_claim_token AND finished_at IS NULL;
  RETURN jsonb_build_object('ok',TRUE,'connection_status',p_status);
EXCEPTION WHEN OTHERS THEN RAISE EXCEPTION 'OAuth completion conflict' USING ERRCODE='55000';
END;
$function$;
REVOKE ALL ON FUNCTION public.integration_connection_oauth_finish_v1(UUID,UUID,JSONB,JSONB,TEXT,TIMESTAMPTZ,TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.integration_connection_oauth_finish_v1(UUID,UUID,JSONB,JSONB,TEXT,TIMESTAMPTZ,TEXT) TO service_role;

COMMIT;
