-- SYS-04 foundation: durable, reasoned feature-flag overrides.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;

CREATE TABLE public.feature_flag_overrides (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  feature_flag_id UUID NOT NULL REFERENCES public.feature_flags(id) ON DELETE CASCADE,
  scope_type TEXT NOT NULL,
  scope_id UUID,
  enabled BOOLEAN NOT NULL,
  rollout_percentage INTEGER NOT NULL DEFAULT 100 CHECK (rollout_percentage BETWEEN 0 AND 100),
  expires_at TIMESTAMPTZ,
  reason TEXT NOT NULL CHECK (octet_length(btrim(reason)) BETWEEN 1 AND 1000),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by UUID,
  updated_by UUID,
  CONSTRAINT feature_flag_overrides_scope_id_ck CHECK (
    (scope_type = 'global' AND scope_id IS NULL) OR (scope_type <> 'global' AND scope_id IS NOT NULL)
  )
);
CREATE UNIQUE INDEX feature_flag_overrides_unique_scope_idx ON public.feature_flag_overrides
  (feature_flag_id, scope_type, COALESCE(scope_id, '00000000-0000-0000-0000-000000000000'::uuid));
CREATE INDEX feature_flag_overrides_lookup_idx ON public.feature_flag_overrides
  (feature_flag_id, scope_type, scope_id, expires_at);

CREATE TABLE public.feature_flag_override_audit (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  feature_flag_id UUID NOT NULL,
  override_id UUID,
  action TEXT NOT NULL,
  old_row JSONB,
  new_row JSONB,
  reason TEXT NOT NULL CHECK (octet_length(btrim(reason)) BETWEEN 1 AND 1000),
  acted_by UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX feature_flag_override_audit_flag_idx ON public.feature_flag_override_audit
  (feature_flag_id, created_at DESC, id DESC);

-- The shared scope_type catalog includes user, unlike the base flag's feature_flag_scope.
-- Pin both subsets so catalog additions cannot introduce new tiers or audit actions.
INSERT INTO public.lookup_definitions (category, description, owner_role, approval_policy, is_mutable)
VALUES ('feature_flag_override_action', 'Feature flag override audit action', 'engineering', 'tier_1', false);

WITH seeded_actions AS (
  INSERT INTO public.lookup_values (lookup_definition_id, value, label, sort_order, status)
  SELECT d.id, a.value, a.label, a.sort_order, 'active'
  FROM public.lookup_definitions d
  CROSS JOIN (VALUES ('created', 'Created', 10), ('updated', 'Updated', 20),
                     ('removed', 'Removed', 30)) AS a(value, label, sort_order)
  WHERE d.category = 'feature_flag_override_action'
  RETURNING value
)
INSERT INTO public.lookup_column_contracts (table_schema, table_name, column_name, lookup_category, allowed_values)
SELECT 'public', 'feature_flag_override_audit', 'action', 'feature_flag_override_action',
       ARRAY(SELECT value FROM seeded_actions ORDER BY value)
UNION ALL
SELECT 'public', 'feature_flag_overrides', 'scope_type', 'scope_type',
       ARRAY['global', 'tenant', 'client', 'sender', 'user'];

-- Match apply_lookup_column_contracts' trigger names without refreshing unrelated tables.
CREATE TRIGGER trg_lookup_contract_e1fdc4195059
  BEFORE INSERT OR UPDATE OF scope_type ON public.feature_flag_overrides
  FOR EACH ROW EXECUTE FUNCTION public.enforce_lookup_column_contracts();
CREATE TRIGGER trg_lookup_contract_17f7371a95fb
  BEFORE INSERT OR UPDATE OF action ON public.feature_flag_override_audit
  FOR EACH ROW EXECUTE FUNCTION public.enforce_lookup_column_contracts();

ALTER TABLE public.feature_flag_overrides ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.feature_flag_override_audit ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.feature_flag_overrides, public.feature_flag_override_audit FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE public.feature_flag_overrides TO ui_rpc_executor;
CREATE POLICY feature_flag_overrides_console_read ON public.feature_flag_overrides
  FOR SELECT TO ui_rpc_executor
  USING (
    (SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()) OR
    (
      (SELECT public.user_has_capability_v1('feature_flags.read')) AND EXISTS (
        SELECT 1 FROM public.feature_flags f
         WHERE f.id = feature_flag_overrides.feature_flag_id
           AND f.scope_type = 'tenant' AND f.scope_id = (SELECT public.current_user_org_id())
      )
    )
  );

CREATE FUNCTION public.feature_flag_override_audit_guard_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp
AS $function$
BEGIN
  RAISE EXCEPTION 'feature_flag_override_audit is append-only' USING ERRCODE = '42501';
END;
$function$;
REVOKE ALL ON FUNCTION public.feature_flag_override_audit_guard_v1() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER feature_flag_override_audit_guard
  BEFORE UPDATE OR DELETE OR TRUNCATE ON public.feature_flag_override_audit
  FOR EACH STATEMENT EXECUTE FUNCTION public.feature_flag_override_audit_guard_v1();

-- User is the highest feature-flag tier and remains row-driven with the shared ladder registry.
INSERT INTO public.scope_type_registry (
  scope_type, description, entity_table, id_column, context_keys, is_enabled,
  settings_write_requires_platform_user, ladder_rank
) VALUES (
  'user', 'Individual user scope', 'users'::regclass, 'id', '["user_id","userId"]'::jsonb,
  TRUE, FALSE, 50
)
ON CONFLICT (scope_type) DO UPDATE SET
  description = EXCLUDED.description, entity_table = EXCLUDED.entity_table,
  context_keys = EXCLUDED.context_keys, is_enabled = EXCLUDED.is_enabled,
  ladder_rank = EXCLUDED.ladder_rank, updated_at = now();

COMMIT;
