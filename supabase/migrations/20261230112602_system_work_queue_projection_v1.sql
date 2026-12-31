-- SYS-07 Track 2 PR 2G. Redacted, tenant-scoped queue and DLQ projection substrate.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '10s';

CREATE TABLE IF NOT EXISTS public.system_work_queue_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES public.organizations(id),
  queue_key TEXT NOT NULL CHECK (btrim(queue_key) <> ''),
  worker_name TEXT NOT NULL CHECK (btrim(worker_name) <> ''),
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','failed','dlq','cancelled','quarantined')),
  reason_code TEXT,
  reason_detail TEXT,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  idempotency_key TEXT NOT NULL,
  available_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (organization_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS system_work_queue_items_scope_idx
  ON public.system_work_queue_items (organization_id, queue_key, status, available_at, created_at DESC);

CREATE TABLE IF NOT EXISTS public.system_work_worker_state (
  worker_name TEXT PRIMARY KEY CHECK (btrim(worker_name) <> ''),
  paused BOOLEAN NOT NULL DEFAULT FALSE,
  reason TEXT,
  changed_by UUID REFERENCES auth.users(id),
  changed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.system_work_noisy_neighbor_policy (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  scope_type TEXT NOT NULL CHECK (scope_type IN ('system','tenant')),
  scope_id UUID,
  queue_key TEXT NOT NULL CHECK (btrim(queue_key) <> ''),
  max_inflight INTEGER NOT NULL DEFAULT 100 CHECK (max_inflight > 0),
  max_per_minute INTEGER NOT NULL DEFAULT 600 CHECK (max_per_minute > 0),
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((scope_type = 'system' AND scope_id IS NULL) OR (scope_type = 'tenant' AND scope_id IS NOT NULL)),
  UNIQUE NULLS NOT DISTINCT (scope_type, scope_id, queue_key)
);
CREATE INDEX IF NOT EXISTS system_work_neighbor_policy_lookup_idx
  ON public.system_work_noisy_neighbor_policy (scope_type, scope_id, queue_key, enabled);

CREATE TABLE IF NOT EXISTS public.system_work_action_log (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID,
  item_id UUID REFERENCES public.system_work_queue_items(id),
  worker_name TEXT,
  dedupe_scope TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('retry','cancel','quarantine','pause_worker','resume_worker','policy_upsert')),
  reason TEXT NOT NULL CHECK (btrim(reason) <> ''),
  idempotency_key TEXT NOT NULL,
  actor_user_id UUID REFERENCES auth.users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (dedupe_scope, idempotency_key)
);

ALTER TABLE public.system_work_queue_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.system_work_worker_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.system_work_noisy_neighbor_policy ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.system_work_action_log ENABLE ROW LEVEL SECURITY;

CREATE POLICY system_work_queue_items_read ON public.system_work_queue_items FOR SELECT USING (
  public.is_platform_user() OR organization_id = public.current_user_org_id()
);
CREATE POLICY system_work_worker_state_read ON public.system_work_worker_state FOR SELECT USING (
  public.is_platform_user()
);
CREATE POLICY system_work_neighbor_policy_read ON public.system_work_noisy_neighbor_policy FOR SELECT USING (
  scope_type = 'system' OR (scope_type = 'tenant' AND scope_id = public.current_user_org_id())
);
CREATE POLICY system_work_action_log_read ON public.system_work_action_log FOR SELECT USING (
  public.is_platform_user() OR organization_id = public.current_user_org_id()
);

-- Payloads are deliberately never returned. This fixed projection is the redaction boundary.
CREATE FUNCTION public.system_work_redact_payload_v1(p_item public.system_work_queue_items)
RETURNS jsonb LANGUAGE sql IMMUTABLE SET search_path TO public, pg_temp AS $$
  SELECT jsonb_build_object('queue_key', p_item.queue_key, 'worker_name', p_item.worker_name,
    'status', p_item.status, 'attempts', p_item.attempts,
    'reason_code', p_item.reason_code, 'created_at', p_item.created_at,
    'available_at', p_item.available_at);
$$;

COMMENT ON TABLE public.system_work_queue_items IS 'Redacted operational queue projection. payload is private and only system_work_redact_payload_v1 may cross the UI boundary.';
COMMENT ON TABLE public.system_work_noisy_neighbor_policy IS 'Row-driven queue fairness limits resolved from system then tenant scope.';
COMMENT ON FUNCTION public.system_work_redact_payload_v1(public.system_work_queue_items) IS 'Stable redaction boundary for SystemWork. Never exposes payload, reason detail, contacts, URLs, or credentials.';

CREATE FUNCTION public.system_work_action_log_immutable_v1()
RETURNS trigger LANGUAGE plpgsql SET search_path TO public, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'system_work_action_log is append-only' USING ERRCODE = '55006';
END;
$$;
CREATE TRIGGER system_work_action_log_immutable_v1
  BEFORE UPDATE OR DELETE ON public.system_work_action_log
  FOR EACH ROW EXECUTE FUNCTION public.system_work_action_log_immutable_v1();

CREATE FUNCTION public.system_work_resolve_policy_v1(p_queue_key text, p_organization_id uuid)
RETURNS public.system_work_noisy_neighbor_policy
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO public, pg_temp AS $$
  SELECT p.* FROM public.system_work_noisy_neighbor_policy p
   WHERE p.enabled AND p.queue_key = p_queue_key
     AND ((p.scope_type = 'tenant' AND p.scope_id = p_organization_id)
       OR (p.scope_type = 'system' AND p.scope_id IS NULL))
   ORDER BY CASE WHEN p.scope_type = 'tenant' THEN 0 ELSE 1 END LIMIT 1;
$$;
COMMENT ON FUNCTION public.system_work_resolve_policy_v1(text, uuid) IS 'Row-driven noisy-neighbor policy resolver. Tenant rows override system defaults.';
REVOKE ALL ON FUNCTION public.system_work_action_log_immutable_v1(), public.system_work_resolve_policy_v1(text, uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.system_work_resolve_policy_v1(text, uuid) TO service_role;

REVOKE ALL ON TABLE public.system_work_queue_items, public.system_work_worker_state,
  public.system_work_noisy_neighbor_policy, public.system_work_action_log FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE ON public.system_work_queue_items, public.system_work_worker_state,
  public.system_work_noisy_neighbor_policy, public.system_work_action_log TO service_role;
REVOKE ALL ON FUNCTION public.system_work_redact_payload_v1(public.system_work_queue_items) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.system_work_redact_payload_v1(public.system_work_queue_items) TO service_role;
COMMIT;
