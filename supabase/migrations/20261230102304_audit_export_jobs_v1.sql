-- AUD-09: bounded asynchronous audit exports for Console V2 and Portal.
-- Jobs snapshot the authorized filter and produce a short-lived, chain-bound artifact.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;

CREATE TABLE public.audit_export_jobs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES public.organizations(id),
  requested_by UUID NOT NULL REFERENCES public.users(id),
  format TEXT NOT NULL CHECK (format IN ('csv', 'jsonl')),
  filters_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'ready', 'failed', 'expired')),
  row_count INTEGER NOT NULL DEFAULT 0 CHECK (row_count >= 0),
  content TEXT,
  checksum_sha256 TEXT,
  manifest JSONB,
  error_code TEXT,
  expires_at TIMESTAMPTZ NOT NULL DEFAULT (now() + interval '24 hours'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  started_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  downloaded_at TIMESTAMPTZ
);
CREATE INDEX audit_export_jobs_org_created_idx ON public.audit_export_jobs (organization_id, created_at DESC);
CREATE INDEX audit_export_jobs_queue_idx ON public.audit_export_jobs (status, created_at) WHERE status IN ('queued', 'running');
ALTER TABLE public.audit_export_jobs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.audit_export_jobs FROM PUBLIC, anon, authenticated, service_role;
CREATE POLICY audit_export_jobs_internal ON public.audit_export_jobs
  AS RESTRICTIVE FOR ALL TO service_role USING (false) WITH CHECK (false);

INSERT INTO public.table_contracts
  (table_schema, table_name, created_at_required, updated_at_required, audit_enabled, notes)
VALUES ('public', 'audit_export_jobs', TRUE, FALSE, FALSE, 'Short-lived artifacts with explicit audit events.');

CREATE FUNCTION public.audit_export_csv_cell_v1(p_value TEXT)
RETURNS TEXT LANGUAGE sql IMMUTABLE SET search_path TO public, pg_temp
AS $function$
  -- Match @masarx/ui/csv, including JS whitespace and C0 controls (Postgres text excludes NUL).
  SELECT CASE WHEN cell ~ '[",\r\n]' THEN '"' || replace(cell, '"', '""') || '"' ELSE cell END
  FROM (SELECT CASE
    WHEN p_value COLLATE "C" ~ '^[\u0001-\u0020\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]*[=+@-]|^[\t\r\n]'
      AND p_value COLLATE "C" !~ '^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$'
    THEN '''' || p_value ELSE COALESCE(p_value, '') END AS cell) guarded;
$function$;
REVOKE ALL ON FUNCTION public.audit_export_csv_cell_v1(TEXT) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.audit_export_signature_v1(p_payload TEXT, p_chain_hash TEXT DEFAULT '')
RETURNS TEXT LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_key TEXT;
BEGIN
  SELECT decrypted_secret INTO v_key FROM vault.decrypted_secrets WHERE name = 'audit_export_signing_key';
  IF v_key IS NULL OR v_key !~ '^[0-9a-fA-F]{64}$' THEN
    RAISE EXCEPTION 'Audit export signing unavailable' USING ERRCODE = 'PAX01';
  END IF;
  RETURN encode(extensions.hmac(convert_to(p_payload || '|' || p_chain_hash, 'UTF8'),
    decode(v_key, 'hex'), 'sha256'), 'hex');
END;
$function$;
COMMENT ON FUNCTION public.audit_export_signature_v1(TEXT, TEXT) IS
  'HMAC-SHA256 requires a random 32-byte key stored as 64 hex digits in Vault under audit_export_signing_key.';
REVOKE ALL ON FUNCTION public.audit_export_signature_v1(TEXT, TEXT) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.audit_export_validate_filters_v1(p_filters JSONB DEFAULT '{}'::jsonb)
RETURNS JSONB LANGUAGE plpgsql STABLE SET search_path TO public, pg_temp
AS $function$
DECLARE
  v_key TEXT;
  v_value JSONB;
  v_text TEXT;
BEGIN
  IF p_filters IS NULL THEN
    RETURN '{}'::jsonb;
  END IF;
  IF jsonb_typeof(p_filters) <> 'object' THEN
    RAISE EXCEPTION 'Audit export filters must be an object' USING ERRCODE = '22023';
  END IF;

  FOR v_key, v_value IN SELECT key, value FROM jsonb_each(p_filters) LOOP
    IF v_key NOT IN ('from', 'to', 'category', 'action', 'outcome', 'resource_type', 'resource_id',
                     'actor_user_id', 'correlation_id', 'q') THEN
      RAISE EXCEPTION 'Unsupported audit export filter: %', v_key USING ERRCODE = '22023';
    END IF;
    IF jsonb_typeof(v_value) <> 'string' THEN
      RAISE EXCEPTION 'Audit export filter must be a string: %', v_key USING ERRCODE = '22023';
    END IF;
    v_text := v_value #>> '{}';

    IF v_key IN ('from', 'to') AND NULLIF(v_text, '') IS NOT NULL THEN
      BEGIN
        PERFORM v_text::TIMESTAMPTZ;
      EXCEPTION WHEN OTHERS THEN
        RAISE EXCEPTION 'Invalid audit export filter: %', v_key USING ERRCODE = '22023';
      END;
    ELSIF v_key IN ('actor_user_id', 'correlation_id') AND NULLIF(v_text, '') IS NOT NULL THEN
      BEGIN
        PERFORM v_text::UUID;
      EXCEPTION WHEN OTHERS THEN
        RAISE EXCEPTION 'Invalid audit export filter: %', v_key USING ERRCODE = '22023';
      END;
    END IF;
  END LOOP;

  RETURN p_filters;
END;
$function$;
COMMENT ON FUNCTION public.audit_export_validate_filters_v1(JSONB) IS
  'Validates the versioned audit export filter object before it enters or leaves the queue.';
REVOKE ALL ON FUNCTION public.audit_export_validate_filters_v1(JSONB) FROM PUBLIC, anon, authenticated, service_role;

COMMIT;
