-- Fill the digest for sources whose issued token is already stored with their
-- plugin binding. Other sources get theirs on first successful use.
BEGIN;
SET LOCAL lock_timeout = '10s';

WITH issued AS (
  SELECT DISTINCT ON (ws.id)
         ws.id,
         b.activation_payload->>'issued_token' AS token
    FROM public.webhook_sources ws
    JOIN public.mapping_configs mc ON mc.id = ws.mapping_config_id
    JOIN public.integration_plugin_bindings b
      ON b.runtime_resource_type = 'webhook_sources'
     AND b.runtime_resource_id = ws.id
     AND b.organization_id = ws.organization_id
   WHERE ws.auth_token_digest IS NULL
     AND NOT public.webhook_source_metadata_is_archived_v1(ws.managed_metadata)
     AND (mc.organization_id IS NULL OR mc.organization_id = ws.organization_id)
     AND NULLIF(btrim(b.activation_payload->>'issued_token'), '') IS NOT NULL
     AND b.activation_payload->>'issued_token' <> 'REDACTED'
     AND extensions.crypt(b.activation_payload->>'issued_token', ws.auth_token_hash) = ws.auth_token_hash
   ORDER BY ws.id, b.created_at DESC
)
UPDATE public.webhook_sources ws
   SET auth_token_digest = encode(extensions.digest(issued.token, 'sha256'), 'hex')
  FROM issued
 WHERE ws.id = issued.id;

COMMIT;
