-- upsert_webhook_ingest_policy writes intake policy for any scope and checks no caller. It is a helper: the checked
-- commands call it as their owner, and the seed tools as service_role. No signed-in or anonymous role needs it.
BEGIN;
SET LOCAL lock_timeout = '10s';

REVOKE EXECUTE ON FUNCTION public.upsert_webhook_ingest_policy(text, uuid, jsonb) FROM PUBLIC, anon, authenticated;

COMMIT;
