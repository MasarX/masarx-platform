-- Track 5 OBS-06/OBS-09: tenant-scoped alert lifecycle records.
-- Append-only schema additions. Runtime behavior is configured by rows.
BEGIN;

CREATE TABLE IF NOT EXISTS public.alert_silences (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  matcher jsonb NOT NULL DEFAULT '{}'::jsonb,
  reason text NOT NULL,
  starts_at timestamptz NOT NULL DEFAULT now(),
  ends_at timestamptz NOT NULL,
  created_by uuid REFERENCES public.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  CONSTRAINT alert_silences_window_ck CHECK (ends_at > starts_at)
);
CREATE INDEX IF NOT EXISTS alert_silences_active_idx ON public.alert_silences (organization_id, starts_at, ends_at) WHERE revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS public.alert_maintenance_windows (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  matcher jsonb NOT NULL DEFAULT '{}'::jsonb,
  reason text NOT NULL,
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  created_by uuid REFERENCES public.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  cancelled_at timestamptz,
  CONSTRAINT alert_maintenance_windows_window_ck CHECK (ends_at > starts_at)
);
CREATE INDEX IF NOT EXISTS alert_maintenance_windows_active_idx ON public.alert_maintenance_windows (organization_id, starts_at, ends_at) WHERE cancelled_at IS NULL;

CREATE TABLE IF NOT EXISTS public.alert_escalation_policies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  name text NOT NULL,
  severity text NOT NULL,
  enabled boolean NOT NULL DEFAULT true,
  repeat_after_seconds integer NOT NULL DEFAULT 1800 CHECK (repeat_after_seconds > 0),
  created_by uuid REFERENCES public.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS public.alert_escalation_steps (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  policy_id uuid NOT NULL REFERENCES public.alert_escalation_policies(id) ON DELETE CASCADE,
  step_order integer NOT NULL CHECK (step_order > 0),
  after_seconds integer NOT NULL CHECK (after_seconds >= 0),
  channel text NOT NULL,
  recipient_config jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (policy_id, step_order)
);
CREATE INDEX IF NOT EXISTS alert_escalation_steps_due_idx ON public.alert_escalation_steps (policy_id, after_seconds);

CREATE TABLE IF NOT EXISTS public.alert_delivery_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  alert_trigger_id uuid,
  channel text NOT NULL,
  status text NOT NULL CHECK (status IN ('queued','delivered','failed','dead_letter')),
  queued_at timestamptz NOT NULL DEFAULT now(),
  delivered_at timestamptz,
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  error_code text,
  error_message text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS alert_delivery_events_slo_idx ON public.alert_delivery_events (organization_id, channel, queued_at DESC);
CREATE INDEX IF NOT EXISTS alert_delivery_events_dead_idx ON public.alert_delivery_events (organization_id, created_at DESC) WHERE status = 'dead_letter';

CREATE TABLE IF NOT EXISTS public.incidents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  incident_key text NOT NULL,
  title text NOT NULL,
  severity text NOT NULL,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','investigating','mitigated','resolved','closed')),
  started_at timestamptz NOT NULL DEFAULT now(),
  mitigated_at timestamptz,
  resolved_at timestamptz,
  owner_user_id uuid REFERENCES public.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, incident_key)
);
CREATE INDEX IF NOT EXISTS incidents_org_status_idx ON public.incidents (organization_id, status, started_at DESC);

CREATE TABLE IF NOT EXISTS public.incident_timeline (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  incident_id uuid NOT NULL REFERENCES public.incidents(id) ON DELETE CASCADE,
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  event_type text NOT NULL,
  summary text NOT NULL,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  actor_user_id uuid REFERENCES public.users(id) ON DELETE SET NULL,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS incident_timeline_incident_idx ON public.incident_timeline (incident_id, occurred_at DESC);

CREATE TABLE IF NOT EXISTS public.alert_incident_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  incident_id uuid NOT NULL REFERENCES public.incidents(id) ON DELETE CASCADE,
  ops_alert_id uuid,
  alert_trigger_id uuid,
  linked_by uuid REFERENCES public.users(id) ON DELETE SET NULL,
  linked_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (incident_id, ops_alert_id, alert_trigger_id)
);
CREATE INDEX IF NOT EXISTS alert_incident_links_alert_idx ON public.alert_incident_links (organization_id, ops_alert_id);

CREATE TABLE IF NOT EXISTS public.postmortems (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  incident_id uuid NOT NULL REFERENCES public.incidents(id) ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','in_review','published')),
  summary text,
  root_cause text,
  corrective_actions jsonb NOT NULL DEFAULT '[]'::jsonb,
  owner_user_id uuid REFERENCES public.users(id) ON DELETE SET NULL,
  due_at timestamptz,
  published_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (incident_id)
);

DO $do$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['alert_silences','alert_maintenance_windows','alert_escalation_policies','alert_escalation_steps','alert_delivery_events','incidents','incident_timeline','alert_incident_links','postmortems'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC, anon, authenticated', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON TABLE public.%I TO authenticated', t);
    EXECUTE format('GRANT ALL ON TABLE public.%I TO service_role', t);
    EXECUTE format('DROP POLICY IF EXISTS %I_tenant_read ON public.%I', t, t);
    EXECUTE format('CREATE POLICY %I_tenant_read ON public.%I FOR SELECT TO authenticated USING (public.is_platform_user() OR (organization_id = public.current_user_org_id() AND public.user_has_capability_v1(''alerts.read'', ''tenant'', organization_id)))', t, t);
    EXECUTE format('DROP POLICY IF EXISTS %I_tenant_write ON public.%I', t, t);
    EXECUTE format('CREATE POLICY %I_tenant_write ON public.%I FOR INSERT TO authenticated WITH CHECK (organization_id = public.current_user_org_id() AND public.user_has_capability_v1(''alerts.write'', ''tenant'', organization_id))', t, t);
    EXECUTE format('DROP POLICY IF EXISTS %I_tenant_update ON public.%I', t, t);
    EXECUTE format('CREATE POLICY %I_tenant_update ON public.%I FOR UPDATE TO authenticated USING (organization_id = public.current_user_org_id() AND public.user_has_capability_v1(''alerts.write'', ''tenant'', organization_id)) WITH CHECK (organization_id = public.current_user_org_id())', t, t);
    EXECUTE format('DROP POLICY IF EXISTS %I_service ON public.%I', t, t);
    EXECUTE format('CREATE POLICY %I_service ON public.%I FOR ALL TO service_role USING (true) WITH CHECK (true)', t, t);
  END LOOP;
END $do$;

CREATE OR REPLACE FUNCTION public.alert_is_suppressed_v1(p_organization_id uuid, p_labels jsonb DEFAULT '{}'::jsonb, p_at timestamptz DEFAULT now())
RETURNS TABLE (suppressed boolean, source text, record_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, extensions, pg_temp AS $$
  SELECT true, 'silence', s.id FROM public.alert_silences s
   WHERE s.organization_id = p_organization_id AND s.revoked_at IS NULL AND p_at >= s.starts_at AND p_at < s.ends_at
     AND (s.matcher = '{}'::jsonb OR p_labels @> s.matcher)
  UNION ALL
  SELECT true, 'maintenance', m.id FROM public.alert_maintenance_windows m
   WHERE m.organization_id = p_organization_id AND m.cancelled_at IS NULL AND p_at >= m.starts_at AND p_at < m.ends_at
     AND (m.matcher = '{}'::jsonb OR p_labels @> m.matcher)
  UNION ALL
  SELECT false, NULL::text, NULL::uuid
   WHERE NOT EXISTS (SELECT 1 FROM public.alert_silences s WHERE s.organization_id = p_organization_id AND s.revoked_at IS NULL AND p_at >= s.starts_at AND p_at < s.ends_at AND (s.matcher = '{}'::jsonb OR p_labels @> s.matcher))
     AND NOT EXISTS (SELECT 1 FROM public.alert_maintenance_windows m WHERE m.organization_id = p_organization_id AND m.cancelled_at IS NULL AND p_at >= m.starts_at AND p_at < m.ends_at AND (m.matcher = '{}'::jsonb OR p_labels @> m.matcher))
  LIMIT 1;
$$;

REVOKE ALL ON FUNCTION public.alert_is_suppressed_v1(uuid, jsonb, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.alert_is_suppressed_v1(uuid, jsonb, timestamptz) TO service_role;

COMMIT;
