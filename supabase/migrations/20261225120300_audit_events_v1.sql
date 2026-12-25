-- One durable audit trail per organization, and the one function that writes to it.
--
-- audit_table_changes stays as the 30-day raw row log for debugging. audit_events keeps the actions people
-- ask about ("who changed this role?") in a small append-only table that the raw log's volume cannot push out.
--
-- How it resists tampering:
--   * No role holds a table privilege. Rows arrive only through record_audit_event_v1 and audit_capture_event_v1.
--   * A trigger refuses every UPDATE, DELETE and TRUNCATE except the two the trail needs: sealing a row once,
--     and removing rows the retention job has already passed.
--   * seal_audit_events_v1 numbers each organization's rows and links each to the one before with SHA-256.
--     ui_verify_audit_trail_v1 finds an edited, missing or reordered row. Someone with database owner access could
--     rebuild the whole chain, so the page also shows the latest seal, which can be kept elsewhere.
-- Sealing runs every minute instead of inside the caller's transaction, so writers in one organization never
-- queue behind each other.
--
-- Retention: 90 days, the approved cap for identifiable operational logs (retention-schedule.md, row 11).
--
-- Who can read: tenant users with audit_log.read see their own organization. Platform users with audit_log.read
-- see any. Client and sender users are refused. Tenants see platform staff as "platform", without an identity.
--
-- Effective grants: none on either table. record_audit_event_v1, seal_audit_events_v1 and purge_audit_events_v1:
-- service_role. The public and api ui_* readers: authenticated and service_role. Nothing for PUBLIC or anon.
BEGIN;
SET LOCAL lock_timeout = '10s';
SET LOCAL search_path TO public, extensions, pg_temp;

CREATE TABLE public.audit_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  -- The nil UUID marks a platform-wide event. No foreign key: the trail outlives the organization.
  organization_id UUID NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  category TEXT NOT NULL,
  action TEXT NOT NULL,
  outcome TEXT NOT NULL,
  actor_type TEXT NOT NULL,
  actor_user_id UUID,
  source_app TEXT,
  resource_type TEXT NOT NULL,
  resource_id TEXT,
  resource_label TEXT,
  reason TEXT,
  changes JSONB,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  correlation_id UUID,
  seq BIGINT,
  hash TEXT,
  CHECK ((seq IS NULL) = (hash IS NULL)),
  CHECK (octet_length(COALESCE(changes::text, '')) + octet_length(metadata::text) <= 65536)
);
COMMENT ON TABLE public.audit_events IS
  'Append-only audit trail per organization. Written by record_audit_event_v1 and audit_capture_event_v1, sealed by seal_audit_events_v1.';

CREATE UNIQUE INDEX audit_events_org_seq_idx ON public.audit_events (organization_id, seq);
CREATE INDEX audit_events_org_created_idx ON public.audit_events (organization_id, created_at DESC, id DESC);
CREATE INDEX audit_events_created_idx ON public.audit_events (created_at DESC, id DESC);
CREATE INDEX audit_events_org_resource_idx
  ON public.audit_events (organization_id, resource_type, resource_id, created_at DESC);
CREATE INDEX audit_events_unsealed_idx ON public.audit_events (organization_id, created_at, id) WHERE seq IS NULL;

CREATE TABLE public.audit_trail_heads (
  organization_id UUID PRIMARY KEY,
  last_seq BIGINT NOT NULL DEFAULT 0,
  last_hash TEXT NOT NULL DEFAULT '',
  last_sealed_at TIMESTAMPTZ,
  -- Rows up to here were removed by retention; the chain now starts from this hash.
  purged_through_seq BIGINT NOT NULL DEFAULT 0,
  purged_hash TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
COMMENT ON TABLE public.audit_trail_heads IS 'Latest seal and retention starting point of each organization''s audit trail.';

ALTER TABLE public.audit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.audit_trail_heads ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.audit_events FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON TABLE public.audit_trail_heads FROM PUBLIC, anon, authenticated, service_role;
CREATE POLICY audit_events_internal ON public.audit_events
  AS RESTRICTIVE FOR ALL TO service_role USING (false) WITH CHECK (false);
CREATE POLICY audit_trail_heads_internal ON public.audit_trail_heads
  AS RESTRICTIVE FOR ALL TO service_role USING (false) WITH CHECK (false);

INSERT INTO public.table_contracts
  (table_schema, table_name, created_at_required, updated_at_required, audit_enabled, notes)
VALUES
  ('public', 'audit_events', TRUE, FALSE, FALSE, 'The audit trail itself. Append-only; rows are removed after 90 days.'),
  ('public', 'audit_trail_heads', TRUE, FALSE, FALSE, 'Seal state of the audit trail.');

-- ---------------------------------------------------------------------------
-- Protection
-- ---------------------------------------------------------------------------
CREATE FUNCTION public.audit_events_guard_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp
AS $function$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD.seq IS NULL AND NEW.seq IS NOT NULL
       AND to_jsonb(NEW) - 'seq' - 'hash' = to_jsonb(OLD) - 'seq' - 'hash' THEN
      RETURN NEW;
    END IF;
  ELSIF TG_OP = 'DELETE' THEN
    IF OLD.created_at < now() - INTERVAL '90 days' AND EXISTS (
      SELECT 1 FROM public.audit_trail_heads h
      WHERE h.organization_id = OLD.organization_id AND OLD.seq <= h.purged_through_seq) THEN
      RETURN OLD;
    END IF;
  END IF;
  RAISE EXCEPTION 'The audit trail cannot be changed' USING ERRCODE = '42501';
END;
$function$;
REVOKE ALL ON FUNCTION public.audit_events_guard_v1() FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER audit_events_guard BEFORE UPDATE OR DELETE ON public.audit_events
  FOR EACH ROW EXECUTE FUNCTION public.audit_events_guard_v1();
CREATE TRIGGER audit_events_guard_truncate BEFORE TRUNCATE ON public.audit_events
  FOR EACH STATEMENT EXECUTE FUNCTION public.audit_events_guard_v1();

-- ---------------------------------------------------------------------------
-- Recording
-- ---------------------------------------------------------------------------
CREATE FUNCTION public.audit_scrub_v1(p_value JSONB)
RETURNS JSONB LANGUAGE sql IMMUTABLE SECURITY INVOKER SET search_path TO public, pg_temp
AS $function$
  SELECT CASE jsonb_typeof(p_value)
    WHEN 'object' THEN (
      SELECT COALESCE(jsonb_object_agg(e.key, CASE
        WHEN e.key ~* '(passw|secret|token|api_?key|credential|authorization|private_?key|cookie|otp|iban|account_number)'
          THEN to_jsonb('[REDACTED]'::text)
        ELSE public.audit_scrub_v1(e.value) END), '{}'::jsonb)
      FROM jsonb_each(p_value) e)
    WHEN 'array' THEN (
      SELECT COALESCE(jsonb_agg(public.audit_scrub_v1(a.value) ORDER BY a.ordinality), '[]'::jsonb)
      FROM jsonb_array_elements(p_value) WITH ORDINALITY a)
    ELSE p_value END;
$function$;
COMMENT ON FUNCTION public.audit_scrub_v1(JSONB) IS 'Masks values under secret-looking keys, at any depth.';
REVOKE ALL ON FUNCTION public.audit_scrub_v1(JSONB) FROM PUBLIC, anon, authenticated, service_role;

-- The single insert into the trail. Internal: callers use record_audit_event_v1 or the capture trigger.
CREATE FUNCTION public.audit_append_v1(
  p_organization_id UUID, p_action TEXT, p_outcome TEXT, p_resource_type TEXT, p_resource_id TEXT,
  p_resource_label TEXT, p_changes JSONB, p_metadata JSONB, p_reason TEXT, p_service_actor UUID
)
RETURNS UUID LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_id UUID;
  v_user UUID := auth.uid();
  v_actor_type TEXT;
  v_app TEXT;
BEGIN
  IF v_user IS NULL AND public.request_role_is_service_v1() THEN
    v_user := p_service_actor;
    v_actor_type := 'service';
  END IF;
  IF v_user IS NOT NULL THEN
    SELECT CASE WHEN u.access_scope_type = 'platform' THEN 'platform' ELSE 'user' END
      INTO v_actor_type FROM public.users u WHERE u.id = v_user;
    v_actor_type := COALESCE(v_actor_type, 'user');
  END IF;

  -- The app names itself in this header, so it is a hint and not proof.
  BEGIN
    v_app := lower(left(NULLIF(btrim(current_setting('request.headers', true)::jsonb->>'x-client-info'), ''), 60));
  EXCEPTION WHEN invalid_text_representation THEN
    v_app := NULL;
  END;

  INSERT INTO public.audit_events (organization_id, category, action, outcome, actor_type, actor_user_id, source_app,
    resource_type, resource_id, resource_label, reason, changes, metadata, correlation_id)
  VALUES (COALESCE(p_organization_id, '00000000-0000-0000-0000-000000000000'), split_part(p_action, '.', 1), p_action,
    p_outcome, COALESCE(v_actor_type, 'system'), v_user, v_app, p_resource_type, p_resource_id,
    left(p_resource_label, 200), left(p_reason, 1000), public.audit_scrub_v1(p_changes),
    COALESCE(public.audit_scrub_v1(p_metadata), '{}'::jsonb), public.current_correlation_id())
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$function$;
REVOKE ALL ON FUNCTION public.audit_append_v1(UUID, TEXT, TEXT, TEXT, TEXT, TEXT, JSONB, JSONB, TEXT, UUID)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.record_audit_event_v1(
  p_action TEXT,
  p_resource_type TEXT,
  p_resource_id TEXT DEFAULT NULL,
  p_organization_id UUID DEFAULT NULL,
  p_changes JSONB DEFAULT NULL,
  p_metadata JSONB DEFAULT '{}'::jsonb,
  p_outcome TEXT DEFAULT 'success',
  p_reason TEXT DEFAULT NULL,
  p_actor_user_id UUID DEFAULT NULL
)
RETURNS UUID LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_org UUID := p_organization_id;
BEGIN
  IF p_action IS NULL OR p_action !~ '^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$' THEN
    RAISE EXCEPTION 'Audit action must look like billing.invoice_refunded' USING ERRCODE = '22023';
  END IF;
  IF p_resource_type IS NULL OR p_resource_type !~ '^[a-z][a-z0-9_]*$' THEN
    RAISE EXCEPTION 'Audit resource type must be a lower-case name' USING ERRCODE = '22023';
  END IF;
  IF p_outcome IS NULL OR p_outcome NOT IN ('success', 'failure', 'denied') THEN
    RAISE EXCEPTION 'Audit outcome must be success, failure or denied' USING ERRCODE = '22023';
  END IF;
  -- A signed-in user acts in their own organization; only platform staff may name another.
  IF auth.uid() IS NOT NULL AND NOT COALESCE(public.is_platform_user(), FALSE) THEN
    IF v_org IS NOT NULL AND v_org IS DISTINCT FROM public.current_user_org_id() THEN
      RAISE EXCEPTION 'Audit event belongs to another organization' USING ERRCODE = '42501';
    END IF;
    v_org := public.current_user_org_id();
  END IF;
  RETURN public.audit_append_v1(v_org, p_action, p_outcome, p_resource_type, p_resource_id,
    NULL, p_changes, p_metadata, p_reason, p_actor_user_id);
END;
$function$;
COMMENT ON FUNCTION public.record_audit_event_v1(TEXT, TEXT, TEXT, UUID, JSONB, JSONB, TEXT, TEXT, UUID) IS
  'Writes one audit event. Call from SECURITY DEFINER functions or service-role Edge code. Changes are {"field": {"from": x, "to": y}}. The actor comes from the session; p_actor_user_id counts only for the service role.';
REVOKE ALL ON FUNCTION public.record_audit_event_v1(TEXT, TEXT, TEXT, UUID, JSONB, JSONB, TEXT, TEXT, UUID)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_audit_event_v1(TEXT, TEXT, TEXT, UUID, JSONB, JSONB, TEXT, TEXT, UUID) TO service_role;

CREATE FUNCTION api.record_audit_event_v1(
  p_action TEXT, p_resource_type TEXT, p_resource_id TEXT DEFAULT NULL, p_organization_id UUID DEFAULT NULL,
  p_changes JSONB DEFAULT NULL, p_metadata JSONB DEFAULT '{}'::jsonb, p_outcome TEXT DEFAULT 'success',
  p_reason TEXT DEFAULT NULL, p_actor_user_id UUID DEFAULT NULL
)
RETURNS UUID LANGUAGE sql SECURITY INVOKER SET search_path TO public, extensions, pg_temp
AS $function$
  SELECT public.record_audit_event_v1(p_action, p_resource_type, p_resource_id, p_organization_id, p_changes,
    p_metadata, p_outcome, p_reason, p_actor_user_id);
$function$;
COMMENT ON FUNCTION api.record_audit_event_v1(TEXT, TEXT, TEXT, UUID, JSONB, JSONB, TEXT, TEXT, UUID) IS
  'api-schema wrapper exposing public.record_audit_event_v1 to service-role Edge code.';
REVOKE ALL ON FUNCTION api.record_audit_event_v1(TEXT, TEXT, TEXT, UUID, JSONB, JSONB, TEXT, TEXT, UUID)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION api.record_audit_event_v1(TEXT, TEXT, TEXT, UUID, JSONB, JSONB, TEXT, TEXT, UUID) TO service_role;

-- ---------------------------------------------------------------------------
-- Sealing and retention
-- ---------------------------------------------------------------------------
CREATE FUNCTION public.audit_event_hash_v1(p_event public.audit_events, p_seq BIGINT, p_previous TEXT)
RETURNS TEXT LANGUAGE sql STABLE SECURITY INVOKER SET search_path TO public, pg_temp
AS $function$
  -- The time is hashed as microseconds so the result never depends on the session time zone.
  SELECT encode(sha256(convert_to(p_previous || '|' || p_seq::text || '|' ||
    (extract(epoch FROM p_event.created_at) * 1000000)::bigint::text || '|' ||
    (to_jsonb(p_event) - 'seq' - 'hash' - 'created_at')::text, 'UTF8')), 'hex');
$function$;
REVOKE ALL ON FUNCTION public.audit_event_hash_v1(public.audit_events, BIGINT, TEXT)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.seal_audit_events_v1(p_limit INTEGER DEFAULT 20000)
RETURNS INTEGER LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_event public.audit_events;
  v_head public.audit_trail_heads;
  v_org UUID;
  v_count INTEGER := 0;
BEGIN
  -- One sealer at a time; a second run has nothing useful to do.
  IF NOT pg_try_advisory_xact_lock(hashtextextended('seal_audit_events_v1', 0)) THEN
    RETURN 0;
  END IF;
  FOR v_org IN SELECT DISTINCT e.organization_id FROM public.audit_events e WHERE e.seq IS NULL LOOP
    INSERT INTO public.audit_trail_heads (organization_id) VALUES (v_org) ON CONFLICT DO NOTHING;
    SELECT * INTO STRICT v_head FROM public.audit_trail_heads h WHERE h.organization_id = v_org FOR UPDATE;
    FOR v_event IN
      SELECT * FROM public.audit_events e WHERE e.organization_id = v_org AND e.seq IS NULL
      ORDER BY e.created_at, e.id LIMIT GREATEST(p_limit - v_count, 0)
    LOOP
      v_head.last_seq := v_head.last_seq + 1;
      v_head.last_hash := public.audit_event_hash_v1(v_event, v_head.last_seq, v_head.last_hash);
      UPDATE public.audit_events SET seq = v_head.last_seq, hash = v_head.last_hash WHERE id = v_event.id;
      v_count := v_count + 1;
    END LOOP;
    UPDATE public.audit_trail_heads
      SET last_seq = v_head.last_seq, last_hash = v_head.last_hash, last_sealed_at = now()
      WHERE organization_id = v_org;
    EXIT WHEN v_count >= p_limit;
  END LOOP;
  RETURN v_count;
END;
$function$;
COMMENT ON FUNCTION public.seal_audit_events_v1(INTEGER) IS 'Numbers new audit events and links each to the previous one. Runs every minute.';
REVOKE ALL ON FUNCTION public.seal_audit_events_v1(INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.seal_audit_events_v1(INTEGER) TO service_role;

CREATE FUNCTION public.purge_audit_events_v1()
RETURNS BIGINT LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_head public.audit_trail_heads;
  v_through BIGINT;
  v_deleted BIGINT;
  v_total BIGINT := 0;
  v_cutoff TIMESTAMPTZ := now() - INTERVAL '90 days';
BEGIN
  FOR v_head IN SELECT * FROM public.audit_trail_heads ORDER BY organization_id FOR UPDATE LOOP
    -- Only a prefix of the chain can go, so stop before the first row that is still in its window.
    SELECT COALESCE(min(e.seq) - 1, v_head.last_seq) INTO v_through FROM public.audit_events e
      WHERE e.organization_id = v_head.organization_id AND e.seq IS NOT NULL AND e.created_at >= v_cutoff;
    CONTINUE WHEN v_through <= v_head.purged_through_seq;
    UPDATE public.audit_trail_heads h SET purged_through_seq = v_through, purged_hash = e.hash
      FROM public.audit_events e
      WHERE h.organization_id = v_head.organization_id AND e.organization_id = h.organization_id AND e.seq = v_through;
    -- The row that would become the new starting point is missing: keep everything as evidence.
    CONTINUE WHEN NOT FOUND;
    DELETE FROM public.audit_events e WHERE e.organization_id = v_head.organization_id AND e.seq <= v_through;
    GET DIAGNOSTICS v_deleted = ROW_COUNT;
    v_total := v_total + v_deleted;
  END LOOP;
  RETURN v_total;
END;
$function$;
COMMENT ON FUNCTION public.purge_audit_events_v1() IS 'Removes sealed audit events older than 90 days and moves the start of each chain.';
REVOKE ALL ON FUNCTION public.purge_audit_events_v1() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.purge_audit_events_v1() TO service_role;

SELECT cron.schedule('audit_events_seal_minutely', '* * * * *', 'SELECT public.seal_audit_events_v1()');
SELECT cron.schedule('audit_events_purge_daily', '41 2 * * *', 'SELECT public.purge_audit_events_v1()');

-- ---------------------------------------------------------------------------
-- Reading
-- ---------------------------------------------------------------------------
-- The organization the caller may read. NULL means every organization, for platform staff only.
CREATE FUNCTION public.audit_reader_org_v1(p_organization_id UUID)
RETURNS UUID LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_org UUID := public.current_user_org_id();
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Sign in to read the audit trail' USING ERRCODE = '42501';
  END IF;
  IF COALESCE(public.is_platform_user(), FALSE) THEN
    IF NOT COALESCE(public.user_has_capability_v1('audit_log.read'), FALSE) THEN
      RAISE EXCEPTION 'Capability denied: audit_log.read' USING ERRCODE = '42501';
    END IF;
    RETURN p_organization_id;
  END IF;
  IF v_org IS NULL OR public.current_user_scope_type() IS DISTINCT FROM 'tenant'
     OR COALESCE(p_organization_id, v_org) <> v_org
     OR NOT COALESCE(public.user_has_capability_v1('audit_log.read', 'tenant', v_org), FALSE) THEN
    RAISE EXCEPTION 'Capability denied: audit_log.read' USING ERRCODE = '42501';
  END IF;
  RETURN v_org;
END;
$function$;
REVOKE ALL ON FUNCTION public.audit_reader_org_v1(UUID) FROM PUBLIC, anon, authenticated, service_role;

-- Filtered rows, newest first. p_org must come from audit_reader_org_v1.
CREATE FUNCTION public.audit_events_page_v1(
  p_org UUID, p_platform BOOLEAN, p_filters JSONB, p_limit INTEGER, p_before_at TIMESTAMPTZ, p_before_id UUID
)
RETURNS TABLE(created_at TIMESTAMPTZ, id UUID, event JSONB)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, extensions, pg_temp
-- Every filter is optional, so a shared plan could not use the index that fits the filters given.
SET plan_cache_mode TO force_custom_plan
AS $function$
DECLARE
  f JSONB := COALESCE(p_filters, '{}'::jsonb);
  v_from TIMESTAMPTZ := NULLIF(f->>'from', '')::timestamptz;
  v_to TIMESTAMPTZ := NULLIF(f->>'to', '')::timestamptz;
  v_actor UUID := NULLIF(f->>'actor_user_id', '')::uuid;
  v_correlation UUID := NULLIF(f->>'correlation_id', '')::uuid;
  v_like TEXT := '%' || replace(replace(replace(NULLIF(btrim(f->>'q'), ''), '\', '\\'), '%', '\%'), '_', '\_') || '%';
BEGIN
  RETURN QUERY
  SELECT e.created_at, e.id, jsonb_build_object(
    'id', e.id, 'organization_id', e.organization_id, 'created_at', e.created_at, 'category', e.category,
    'action', e.action, 'outcome', e.outcome, 'actor_type', e.actor_type,
    'actor_user_id', CASE WHEN p_platform OR e.actor_type <> 'platform' THEN e.actor_user_id END,
    'actor_name', CASE WHEN p_platform OR (e.actor_type <> 'platform' AND u.organization_id = e.organization_id)
      THEN u.full_name END,
    'source_app', e.source_app, 'resource_type', e.resource_type, 'resource_id', e.resource_id,
    'resource_label', COALESCE(e.resource_label, CASE WHEN e.resource_type = 'user' THEN t.full_name END),
    'reason', e.reason, 'changes', e.changes, 'metadata', e.metadata, 'correlation_id', e.correlation_id,
    'seq', e.seq, 'hash', e.hash)
  FROM public.audit_events e
  LEFT JOIN public.users u ON u.id = e.actor_user_id
  LEFT JOIN public.users t ON e.resource_type = 'user' AND t.id::text = e.resource_id
    AND (p_platform OR t.organization_id = e.organization_id)
  WHERE (p_org IS NULL OR e.organization_id = p_org)
    AND (v_from IS NULL OR e.created_at >= v_from)
    AND (v_to IS NULL OR e.created_at < v_to)
    AND (NULLIF(f->>'category', '') IS NULL OR e.category = f->>'category')
    AND (NULLIF(f->>'action', '') IS NULL OR e.action = f->>'action')
    AND (NULLIF(f->>'outcome', '') IS NULL OR e.outcome = f->>'outcome')
    AND (NULLIF(f->>'resource_type', '') IS NULL OR e.resource_type = f->>'resource_type')
    AND (NULLIF(f->>'resource_id', '') IS NULL OR e.resource_id = f->>'resource_id')
    AND (v_actor IS NULL OR (e.actor_user_id = v_actor AND (p_platform OR e.actor_type <> 'platform')))
    AND (v_correlation IS NULL OR e.correlation_id = v_correlation)
    AND (v_like IS NULL OR e.action ILIKE v_like OR e.resource_type ILIKE v_like OR e.resource_id ILIKE v_like
      OR e.resource_label ILIKE v_like OR e.reason ILIKE v_like OR t.full_name ILIKE v_like
      OR (u.full_name ILIKE v_like AND (p_platform OR (e.actor_type <> 'platform' AND u.organization_id = e.organization_id))))
    AND (p_before_at IS NULL OR (e.created_at, e.id) < (p_before_at, p_before_id))
  ORDER BY e.created_at DESC, e.id DESC
  LIMIT p_limit;
END;
$function$;
REVOKE ALL ON FUNCTION public.audit_events_page_v1(UUID, BOOLEAN, JSONB, INTEGER, TIMESTAMPTZ, UUID)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.ui_list_audit_events_v1(
  p_filters JSONB DEFAULT '{}'::jsonb, p_limit INTEGER DEFAULT 100, p_cursor JSONB DEFAULT NULL,
  p_organization_id UUID DEFAULT NULL
)
RETURNS JSONB LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_org UUID := public.audit_reader_org_v1(p_organization_id);
  v_limit INTEGER := LEAST(GREATEST(COALESCE(p_limit, 100), 1), 200);
  v_rows JSONB;
  v_last JSONB;
BEGIN
  -- One extra row tells whether another page exists.
  SELECT COALESCE(jsonb_agg(p.event ORDER BY p.created_at DESC, p.id DESC), '[]'::jsonb) INTO v_rows
  FROM public.audit_events_page_v1(v_org, COALESCE(public.is_platform_user(), FALSE), p_filters, v_limit + 1,
    (p_cursor->>'created_at')::timestamptz, (p_cursor->>'id')::uuid) p;
  IF jsonb_array_length(v_rows) > v_limit THEN
    v_rows := v_rows - v_limit;
    v_last := v_rows->(v_limit - 1);
  END IF;
  RETURN jsonb_build_object('rows', v_rows, 'next_cursor', CASE WHEN v_last IS NOT NULL THEN
    jsonb_build_object('created_at', v_last->'created_at', 'id', v_last->'id') END);
END;
$function$;
COMMENT ON FUNCTION public.ui_list_audit_events_v1(JSONB, INTEGER, JSONB, UUID) IS
  'Audit events newest first, filtered on the server. Tenant users read their own organization; platform users any.';

CREATE FUNCTION public.ui_audit_event_options_v1(p_organization_id UUID DEFAULT NULL)
RETURNS JSONB LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_org UUID := public.audit_reader_org_v1(p_organization_id);
  v_platform BOOLEAN := COALESCE(public.is_platform_user(), FALSE);
BEGIN
  RETURN (
    WITH e AS MATERIALIZED (
      SELECT category, action, actor_type, actor_user_id, organization_id FROM public.audit_events
      WHERE v_org IS NULL OR organization_id = v_org
    )
    SELECT jsonb_build_object(
      'actions', (SELECT COALESCE(jsonb_agg(DISTINCT action), '[]'::jsonb) FROM e),
      'categories', (SELECT COALESCE(jsonb_agg(DISTINCT category), '[]'::jsonb) FROM e),
      'actors', (SELECT COALESCE(jsonb_agg(jsonb_build_object('id', a.id, 'name', a.full_name) ORDER BY a.full_name), '[]'::jsonb)
        FROM (SELECT DISTINCT u.id, u.full_name FROM e JOIN public.users u ON u.id = e.actor_user_id
          WHERE v_platform OR (e.actor_type <> 'platform' AND u.organization_id = e.organization_id)
          ORDER BY u.full_name LIMIT 500) a)));
END;
$function$;
COMMENT ON FUNCTION public.ui_audit_event_options_v1(UUID) IS 'The categories, actions and people present in the readable audit trail, for filters.';

CREATE FUNCTION public.ui_export_audit_events_v1(p_filters JSONB DEFAULT '{}'::jsonb, p_organization_id UUID DEFAULT NULL)
RETURNS JSONB LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_org UUID := public.audit_reader_org_v1(p_organization_id);
  v_max CONSTANT INTEGER := 10000;
  v_rows JSONB;
  v_count INTEGER;
BEGIN
  SELECT COALESCE(jsonb_agg(p.event ORDER BY p.created_at DESC, p.id DESC), '[]'::jsonb) INTO v_rows
  FROM public.audit_events_page_v1(v_org, COALESCE(public.is_platform_user(), FALSE), p_filters, v_max + 1, NULL, NULL) p;
  v_count := LEAST(jsonb_array_length(v_rows), v_max);
  PERFORM public.audit_append_v1(v_org, 'audit.log_exported', 'success', 'audit_log', NULL, NULL, NULL,
    jsonb_build_object('rows', v_count, 'filters', COALESCE(p_filters, '{}'::jsonb)), NULL, NULL);
  RETURN jsonb_build_object('rows', v_rows - v_max, 'truncated', jsonb_array_length(v_rows) > v_max);
END;
$function$;
COMMENT ON FUNCTION public.ui_export_audit_events_v1(JSONB, UUID) IS
  'Up to 10,000 filtered audit events for download. The export itself is recorded in the trail.';

CREATE FUNCTION public.ui_verify_audit_trail_v1(p_organization_id UUID DEFAULT NULL)
RETURNS JSONB LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_org UUID := COALESCE(public.audit_reader_org_v1(p_organization_id), '00000000-0000-0000-0000-000000000000');
  v_head public.audit_trail_heads;
  v_checked BIGINT;
  v_first BIGINT;
  v_last BIGINT;
  v_broken BIGINT;
  v_pending BIGINT;
  v_since TIMESTAMPTZ;
BEGIN
  SELECT * INTO v_head FROM public.audit_trail_heads h WHERE h.organization_id = v_org;
  SELECT count(*) INTO v_pending FROM public.audit_events e WHERE e.organization_id = v_org AND e.seq IS NULL;
  SELECT count(*), min(c.seq), max(c.seq), min(c.created_at),
    min(c.seq) FILTER (WHERE c.seq <> c.expected OR c.hash IS DISTINCT FROM public.audit_event_hash_v1(c.event, c.seq, c.previous))
    INTO v_checked, v_first, v_last, v_since, v_broken
  FROM (
    SELECT e AS event, e.seq, e.hash, e.created_at,
      COALESCE(lag(e.seq) OVER w, v_head.purged_through_seq) + 1 AS expected,
      COALESCE(lag(e.hash) OVER w, v_head.purged_hash) AS previous
    FROM public.audit_events e WHERE e.organization_id = v_org AND e.seq IS NOT NULL
    WINDOW w AS (ORDER BY e.seq)
  ) c;
  -- The newest rows are missing, or the head no longer matches them.
  IF v_broken IS NULL AND COALESCE(v_last, v_head.purged_through_seq, 0) <> COALESCE(v_head.last_seq, 0) THEN
    v_broken := COALESCE(v_last, v_head.purged_through_seq, 0) + 1;
  ELSIF v_broken IS NULL AND v_checked > 0 AND NOT EXISTS (
    SELECT 1 FROM public.audit_events e
    WHERE e.organization_id = v_org AND e.seq = v_head.last_seq AND e.hash = v_head.last_hash) THEN
    v_broken := v_last;
  END IF;
  RETURN jsonb_build_object('intact', v_broken IS NULL, 'checked', v_checked, 'pending', v_pending,
    'first_problem_seq', v_broken, 'since', v_since, 'last_seq', v_head.last_seq, 'last_hash', v_head.last_hash,
    'last_sealed_at', v_head.last_sealed_at, 'retention_days', 90);
END;
$function$;
COMMENT ON FUNCTION public.ui_verify_audit_trail_v1(UUID) IS
  'Recomputes an organization''s audit chain and reports the first edited, missing or reordered event.';

REVOKE ALL ON FUNCTION public.ui_list_audit_events_v1(JSONB, INTEGER, JSONB, UUID) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.ui_audit_event_options_v1(UUID) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.ui_export_audit_events_v1(JSONB, UUID) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.ui_verify_audit_trail_v1(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.ui_list_audit_events_v1(JSONB, INTEGER, JSONB, UUID) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.ui_audit_event_options_v1(UUID) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.ui_export_audit_events_v1(JSONB, UUID) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.ui_verify_audit_trail_v1(UUID) TO authenticated, service_role;

CREATE FUNCTION api.ui_list_audit_events_v1(
  p_filters JSONB DEFAULT '{}'::jsonb, p_limit INTEGER DEFAULT 100, p_cursor JSONB DEFAULT NULL,
  p_organization_id UUID DEFAULT NULL
)
RETURNS JSONB LANGUAGE sql STABLE SECURITY INVOKER SET search_path TO public, extensions, pg_temp
AS $function$ SELECT public.ui_list_audit_events_v1(p_filters, p_limit, p_cursor, p_organization_id); $function$;
CREATE FUNCTION api.ui_audit_event_options_v1(p_organization_id UUID DEFAULT NULL)
RETURNS JSONB LANGUAGE sql STABLE SECURITY INVOKER SET search_path TO public, extensions, pg_temp
AS $function$ SELECT public.ui_audit_event_options_v1(p_organization_id); $function$;
CREATE FUNCTION api.ui_export_audit_events_v1(p_filters JSONB DEFAULT '{}'::jsonb, p_organization_id UUID DEFAULT NULL)
RETURNS JSONB LANGUAGE sql VOLATILE SECURITY INVOKER SET search_path TO public, extensions, pg_temp
AS $function$ SELECT public.ui_export_audit_events_v1(p_filters, p_organization_id); $function$;
CREATE FUNCTION api.ui_verify_audit_trail_v1(p_organization_id UUID DEFAULT NULL)
RETURNS JSONB LANGUAGE sql STABLE SECURITY INVOKER SET search_path TO public, extensions, pg_temp
AS $function$ SELECT public.ui_verify_audit_trail_v1(p_organization_id); $function$;

COMMENT ON FUNCTION api.ui_list_audit_events_v1(JSONB, INTEGER, JSONB, UUID) IS 'api-schema wrapper exposing public.ui_list_audit_events_v1 to browser clients.';
COMMENT ON FUNCTION api.ui_audit_event_options_v1(UUID) IS 'api-schema wrapper exposing public.ui_audit_event_options_v1 to browser clients.';
COMMENT ON FUNCTION api.ui_export_audit_events_v1(JSONB, UUID) IS 'api-schema wrapper exposing public.ui_export_audit_events_v1 to browser clients.';
COMMENT ON FUNCTION api.ui_verify_audit_trail_v1(UUID) IS 'api-schema wrapper exposing public.ui_verify_audit_trail_v1 to browser clients.';

REVOKE ALL ON FUNCTION api.ui_list_audit_events_v1(JSONB, INTEGER, JSONB, UUID) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION api.ui_audit_event_options_v1(UUID) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION api.ui_export_audit_events_v1(JSONB, UUID) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION api.ui_verify_audit_trail_v1(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION api.ui_list_audit_events_v1(JSONB, INTEGER, JSONB, UUID) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.ui_audit_event_options_v1(UUID) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.ui_export_audit_events_v1(JSONB, UUID) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.ui_verify_audit_trail_v1(UUID) TO authenticated, service_role;

COMMIT;
