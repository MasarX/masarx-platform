-- SYS-07 Track 2 PR 2G. Redacted, tenant-scoped queue and DLQ projection substrate.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '10s';

CREATE TABLE IF NOT EXISTS public.system_work_queue_items (
  id UUID PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES public.organizations(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), source_kind TEXT NOT NULL
);
COMMENT ON TABLE public.system_work_queue_items IS
  'Stable organization and source bindings for audited actions only. Queue state is always read live.';

CREATE TABLE IF NOT EXISTS public.system_work_worker_state (
  worker_name TEXT PRIMARY KEY CHECK (btrim(worker_name) <> ''),
  paused BOOLEAN NOT NULL DEFAULT FALSE,
  changed_by UUID, changed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.system_work_noisy_neighbor_policy (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  scope_type TEXT NOT NULL, scope_id UUID,
  queue_key TEXT NOT NULL CHECK (btrim(queue_key) <> ''),
  max_inflight INTEGER NOT NULL DEFAULT 100 CHECK (max_inflight > 0),
  max_per_minute INTEGER NOT NULL DEFAULT 600 CHECK (max_per_minute > 0),
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((scope_type = 'system' AND scope_id IS NULL) OR (scope_type = 'tenant' AND scope_id IS NOT NULL)),
  UNIQUE NULLS NOT DISTINCT (scope_type, scope_id, queue_key)
);

CREATE TABLE IF NOT EXISTS public.system_work_action_log (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID, item_id UUID REFERENCES public.system_work_queue_items(id),
  worker_name TEXT, dedupe_scope TEXT NOT NULL, action TEXT NOT NULL,
  reason_digest BYTEA NOT NULL, idempotency_key BYTEA NOT NULL,
  actor_user_id UUID, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (dedupe_scope, idempotency_key)
);

-- SystemWork uses system where the shared scope ladder uses global. Keep both domains pinned.
WITH contracts AS (
  INSERT INTO public.lookup_column_contracts (table_name, column_name, lookup_category, allowed_values) VALUES
    ('system_work_noisy_neighbor_policy','scope_type','system_work_scope',ARRAY['system','tenant']),
    ('system_work_action_log','action','system_work_action',ARRAY['retry','cancel','quarantine','pause_worker','resume_worker','policy_upsert']),
    ('system_work_queue_items','source_kind','system_work_source',ARRAY['domain_event','webhook_inbox','outbound_call','label_job','workflow_trigger_fire'])
  RETURNING lookup_category, allowed_values
), definitions AS (
  INSERT INTO public.lookup_definitions (category, description, owner_role, approval_policy, is_mutable)
  SELECT lookup_category, initcap(replace(lookup_category,'_',' ')), 'engineering', 'tier_1', false FROM contracts
  RETURNING id, category
)
INSERT INTO public.lookup_values (lookup_definition_id, value, label, sort_order, status)
SELECT d.id, v.key, initcap(replace(v.key,'_',' ')), v.ord, 'active'
FROM definitions d JOIN contracts c ON c.lookup_category = d.category CROSS JOIN unnest(c.allowed_values) WITH ORDINALITY v(key,ord);
CREATE TRIGGER trg_lookup_contract_ca06f59400f2 BEFORE INSERT OR UPDATE OF scope_type ON public.system_work_noisy_neighbor_policy
  FOR EACH ROW EXECUTE FUNCTION public.enforce_lookup_column_contracts();
CREATE TRIGGER trg_lookup_contract_5b2e2556dab0 BEFORE INSERT OR UPDATE OF action ON public.system_work_action_log
  FOR EACH ROW EXECUTE FUNCTION public.enforce_lookup_column_contracts();
CREATE TRIGGER trg_lookup_contract_1c9f95ab5a5f BEFORE INSERT OR UPDATE OF source_kind ON public.system_work_queue_items
  FOR EACH ROW EXECUTE FUNCTION public.enforce_lookup_column_contracts();

ALTER TABLE public.system_work_queue_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.system_work_worker_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.system_work_noisy_neighbor_policy ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.system_work_action_log ENABLE ROW LEVEL SECURITY;

CREATE POLICY service_access ON public.system_work_queue_items FOR ALL TO service_role USING (true) WITH CHECK (true);
CREATE POLICY service_access ON public.system_work_worker_state FOR ALL TO service_role USING (true) WITH CHECK (true);
CREATE POLICY service_access ON public.system_work_noisy_neighbor_policy FOR ALL TO service_role USING (true) WITH CHECK (true);
CREATE POLICY service_access ON public.system_work_action_log FOR ALL TO service_role USING (true) WITH CHECK (true);

-- The log survives account erasure. Never retain operator text or caller-supplied keys here.
COMMENT ON COLUMN public.system_work_action_log.actor_user_id IS
  'Historical UUID independent of the lifetime of the sign-in account.';
COMMENT ON TABLE public.system_work_noisy_neighbor_policy IS
  'Stored policy preferences only. No claim-time limits are enforced by this resolver.';

CREATE FUNCTION public.system_work_action_log_immutable_v1() RETURNS trigger
LANGUAGE plpgsql SET search_path TO public, pg_temp AS $$ BEGIN
  RAISE EXCEPTION 'system_work_action_log is append-only' USING ERRCODE = '55006';
END; $$;
CREATE TRIGGER system_work_action_log_immutable_v1 BEFORE UPDATE OR DELETE ON public.system_work_action_log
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
COMMIT;
