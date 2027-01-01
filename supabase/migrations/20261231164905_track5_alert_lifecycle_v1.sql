-- Track 5 OBS-06/OBS-09: tenant-scoped alert lifecycle records.
-- Append-only schema additions. Runtime behavior is configured by rows.
BEGIN;

CREATE TABLE public.alert_silences (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  matcher jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(matcher) = 'object'),
  reason text NOT NULL,
  starts_at timestamptz NOT NULL DEFAULT now(),
  ends_at timestamptz NOT NULL,
  created_by uuid REFERENCES public.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  CONSTRAINT alert_silences_window_ck CHECK (ends_at > starts_at)
);
CREATE INDEX IF NOT EXISTS alert_silences_active_idx ON public.alert_silences (organization_id, starts_at, ends_at) WHERE revoked_at IS NULL;

CREATE TABLE public.alert_maintenance_windows (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  matcher jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(matcher) = 'object'),
  reason text NOT NULL,
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  created_by uuid REFERENCES public.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  cancelled_at timestamptz,
  CONSTRAINT alert_maintenance_windows_window_ck CHECK (ends_at > starts_at)
);
CREATE INDEX IF NOT EXISTS alert_maintenance_windows_active_idx ON public.alert_maintenance_windows (organization_id, starts_at, ends_at) WHERE cancelled_at IS NULL;

CREATE TABLE public.alert_escalation_policies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  name text NOT NULL,
  severity text NOT NULL,
  enabled boolean NOT NULL DEFAULT true,
  UNIQUE (organization_id, id),
  repeat_after_seconds integer NOT NULL DEFAULT 1800 CHECK (repeat_after_seconds > 0),
  created_by uuid REFERENCES public.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.alert_escalation_steps (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  policy_id uuid NOT NULL,
  FOREIGN KEY (organization_id, policy_id) REFERENCES public.alert_escalation_policies(organization_id, id) ON DELETE CASCADE,
  step_order integer NOT NULL CHECK (step_order > 0),
  after_seconds integer NOT NULL CHECK (after_seconds >= 0),
  channel text NOT NULL,
  recipient_config jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (policy_id, step_order)
);
CREATE INDEX IF NOT EXISTS alert_escalation_steps_due_idx ON public.alert_escalation_steps (policy_id, after_seconds);

CREATE TABLE public.alert_delivery_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  alert_trigger_id uuid,
  channel text NOT NULL,
  status text NOT NULL CHECK (status IN ('queued','delivered','failed','dead_letter')),
  queued_at timestamptz NOT NULL DEFAULT now(),
  delivered_at timestamptz,
  CHECK (status <> 'delivered' OR (delivered_at IS NOT NULL AND delivered_at >= queued_at)),
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  error_code text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS alert_delivery_events_slo_idx ON public.alert_delivery_events (organization_id, channel, queued_at DESC);
CREATE INDEX IF NOT EXISTS alert_delivery_events_dead_idx ON public.alert_delivery_events (organization_id, created_at DESC) WHERE status = 'dead_letter';

CREATE TABLE public.incidents (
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
  UNIQUE (organization_id, id),
  UNIQUE (organization_id, incident_key)
);
CREATE INDEX IF NOT EXISTS incidents_org_status_idx ON public.incidents (organization_id, status, started_at DESC);

CREATE TABLE public.incident_timeline (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  incident_id uuid NOT NULL,
  FOREIGN KEY (organization_id, incident_id) REFERENCES public.incidents(organization_id, id) ON DELETE CASCADE,
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  event_type text NOT NULL,
  summary text NOT NULL,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  actor_user_id uuid, -- retain the actor identifier even after account removal
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS incident_timeline_incident_idx ON public.incident_timeline (incident_id, occurred_at DESC);

CREATE TABLE public.alert_incident_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  incident_id uuid NOT NULL,
  FOREIGN KEY (organization_id, incident_id) REFERENCES public.incidents(organization_id, id) ON DELETE CASCADE,
  ops_alert_id uuid,
  alert_trigger_id uuid,
  linked_by uuid REFERENCES public.users(id) ON DELETE SET NULL,
  linked_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (num_nonnulls(ops_alert_id, alert_trigger_id) > 0),
  UNIQUE NULLS NOT DISTINCT (incident_id, ops_alert_id, alert_trigger_id)
);
CREATE INDEX IF NOT EXISTS alert_incident_links_alert_idx ON public.alert_incident_links (organization_id, ops_alert_id);

-- Source alerts can age out independently. Check the tenant at link time without pinning retained partitions.
CREATE FUNCTION public.validate_alert_origin_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
BEGIN
  IF NEW.alert_trigger_id IS NOT NULL AND NOT EXISTS (
    SELECT FROM public.alert_triggers WHERE id = NEW.alert_trigger_id AND organization_id = NEW.organization_id
  ) THEN RAISE EXCEPTION 'Invalid alert trigger' USING ERRCODE = '23503'; END IF;
  IF TG_TABLE_NAME = 'alert_incident_links' THEN
    IF NEW.ops_alert_id IS NOT NULL AND NOT EXISTS (
      SELECT FROM public.ops_alerts WHERE id = NEW.ops_alert_id AND organization_id = NEW.organization_id
    ) THEN RAISE EXCEPTION 'Invalid operations alert' USING ERRCODE = '23503'; END IF;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.validate_alert_origin_v1() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER validate_alert_origin BEFORE INSERT OR UPDATE OF organization_id, alert_trigger_id, ops_alert_id
  ON public.alert_incident_links FOR EACH ROW EXECUTE FUNCTION public.validate_alert_origin_v1();
CREATE TRIGGER validate_alert_origin BEFORE INSERT OR UPDATE OF organization_id, alert_trigger_id
  ON public.alert_delivery_events FOR EACH ROW EXECUTE FUNCTION public.validate_alert_origin_v1();

CREATE TABLE public.postmortems (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  incident_id uuid NOT NULL,
  FOREIGN KEY (organization_id, incident_id) REFERENCES public.incidents(organization_id, id) ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','in_review','published')),
  summary text,
  root_cause text,
  corrective_actions jsonb NOT NULL DEFAULT '[]'::jsonb,
  owner_user_id uuid REFERENCES public.users(id) ON DELETE SET NULL,
  due_at timestamptz,
  published_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (status <> 'published' OR (published_at IS NOT NULL AND nullif(btrim(summary),'') IS NOT NULL)),
  UNIQUE (incident_id)
);

-- The browser reads via a scoped invoker. Delivery evidence and history are service-owned.
CREATE FUNCTION public.alert_access_v1(p_write boolean) RETURNS uuid
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = public, pg_temp AS $$
  SELECT public.current_user_org_id() WHERE public.current_user_scope_type() = 'tenant'
    AND public.current_user_scope_id() = public.current_user_org_id()
    AND public.user_has_capability_v1('alerts.read')
    AND (NOT p_write OR public.user_has_capability_v1('alerts.write'));
$$;
REVOKE ALL ON FUNCTION public.alert_access_v1(boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.alert_access_v1(boolean) TO authenticated, service_role;

REVOKE ALL ON public.alert_silences, public.alert_maintenance_windows, public.alert_escalation_policies,
  public.alert_escalation_steps, public.alert_delivery_events, public.incidents,
  public.incident_timeline, public.alert_incident_links, public.postmortems FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.alert_silences, public.alert_maintenance_windows, public.alert_escalation_policies,
  public.alert_delivery_events, public.incidents, public.alert_incident_links, public.postmortems TO authenticated;
GRANT SELECT (id, organization_id, policy_id, step_order, after_seconds, channel, created_at) ON public.alert_escalation_steps TO authenticated;
GRANT SELECT (id, organization_id, incident_id, event_type, summary, occurred_at, created_at) ON public.incident_timeline TO authenticated;
GRANT INSERT, UPDATE ON public.alert_silences, public.alert_maintenance_windows, public.alert_escalation_policies,
  public.alert_escalation_steps, public.incidents, public.postmortems TO authenticated;
GRANT SELECT, INSERT, UPDATE ON public.alert_silences, public.alert_maintenance_windows, public.alert_escalation_policies,
  public.alert_escalation_steps, public.alert_delivery_events, public.incidents,
  public.alert_incident_links, public.postmortems TO service_role;
GRANT SELECT, INSERT ON public.incident_timeline TO service_role;
ALTER TABLE public.alert_silences ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON public.alert_silences FOR SELECT TO authenticated USING (organization_id = (SELECT public.alert_access_v1(false)) OR (SELECT public.is_platform_user() AND public.user_has_capability_v1('alerts.read')));
CREATE POLICY tenant_write ON public.alert_silences FOR ALL TO authenticated USING (organization_id = (SELECT public.alert_access_v1(true))) WITH CHECK (organization_id = (SELECT public.alert_access_v1(true)));
CREATE POLICY service_access ON public.alert_silences FOR ALL TO service_role USING (true) WITH CHECK (true);
ALTER TABLE public.alert_maintenance_windows ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON public.alert_maintenance_windows FOR SELECT TO authenticated USING (organization_id = (SELECT public.alert_access_v1(false)) OR (SELECT public.is_platform_user() AND public.user_has_capability_v1('alerts.read')));
CREATE POLICY tenant_write ON public.alert_maintenance_windows FOR ALL TO authenticated USING (organization_id = (SELECT public.alert_access_v1(true))) WITH CHECK (organization_id = (SELECT public.alert_access_v1(true)));
CREATE POLICY service_access ON public.alert_maintenance_windows FOR ALL TO service_role USING (true) WITH CHECK (true);
ALTER TABLE public.alert_escalation_policies ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON public.alert_escalation_policies FOR SELECT TO authenticated USING (organization_id = (SELECT public.alert_access_v1(false)) OR (SELECT public.is_platform_user() AND public.user_has_capability_v1('alerts.read')));
CREATE POLICY tenant_write ON public.alert_escalation_policies FOR ALL TO authenticated USING (organization_id = (SELECT public.alert_access_v1(true))) WITH CHECK (organization_id = (SELECT public.alert_access_v1(true)));
CREATE POLICY service_access ON public.alert_escalation_policies FOR ALL TO service_role USING (true) WITH CHECK (true);
ALTER TABLE public.alert_escalation_steps ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON public.alert_escalation_steps FOR SELECT TO authenticated USING (organization_id = (SELECT public.alert_access_v1(false)) OR (SELECT public.is_platform_user() AND public.user_has_capability_v1('alerts.read')));
CREATE POLICY tenant_write ON public.alert_escalation_steps FOR ALL TO authenticated USING (organization_id = (SELECT public.alert_access_v1(true))) WITH CHECK (organization_id = (SELECT public.alert_access_v1(true)));
CREATE POLICY service_access ON public.alert_escalation_steps FOR ALL TO service_role USING (true) WITH CHECK (true);
ALTER TABLE public.alert_delivery_events ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON public.alert_delivery_events FOR SELECT TO authenticated USING (organization_id = (SELECT public.alert_access_v1(false)) OR (SELECT public.is_platform_user() AND public.user_has_capability_v1('alerts.read')));
CREATE POLICY service_access ON public.alert_delivery_events FOR ALL TO service_role USING (true) WITH CHECK (true);
ALTER TABLE public.incidents ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON public.incidents FOR SELECT TO authenticated USING (organization_id = (SELECT public.alert_access_v1(false)) OR (SELECT public.is_platform_user() AND public.user_has_capability_v1('alerts.read')));
CREATE POLICY tenant_write ON public.incidents FOR ALL TO authenticated USING (organization_id = (SELECT public.alert_access_v1(true))) WITH CHECK (organization_id = (SELECT public.alert_access_v1(true)));
CREATE POLICY service_access ON public.incidents FOR ALL TO service_role USING (true) WITH CHECK (true);
ALTER TABLE public.incident_timeline ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON public.incident_timeline FOR SELECT TO authenticated USING (organization_id = (SELECT public.alert_access_v1(false)) OR (SELECT public.is_platform_user() AND public.user_has_capability_v1('alerts.read')));
CREATE POLICY service_access ON public.incident_timeline FOR ALL TO service_role USING (true) WITH CHECK (true);
ALTER TABLE public.alert_incident_links ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON public.alert_incident_links FOR SELECT TO authenticated USING (organization_id = (SELECT public.alert_access_v1(false)) OR (SELECT public.is_platform_user() AND public.user_has_capability_v1('alerts.read')));
CREATE POLICY service_access ON public.alert_incident_links FOR ALL TO service_role USING (true) WITH CHECK (true);
ALTER TABLE public.postmortems ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_read ON public.postmortems FOR SELECT TO authenticated USING (organization_id = (SELECT public.alert_access_v1(false)) OR (SELECT public.is_platform_user() AND public.user_has_capability_v1('alerts.read')));
CREATE POLICY tenant_write ON public.postmortems FOR ALL TO authenticated USING (organization_id = (SELECT public.alert_access_v1(true))) WITH CHECK (organization_id = (SELECT public.alert_access_v1(true)));
CREATE POLICY service_access ON public.postmortems FOR ALL TO service_role USING (true) WITH CHECK (true);

INSERT INTO public.table_contracts (table_schema, table_name, created_at_required, updated_at_required, audit_enabled, notes) VALUES
  ('public','alert_silences',true,false,true,'Alert lifecycle'),
  ('public','alert_maintenance_windows',true,false,true,'Alert lifecycle'),
  ('public','alert_escalation_policies',true,true,true,'Alert lifecycle'),
  ('public','alert_escalation_steps',true,false,true,'Alert lifecycle'),
  ('public','alert_delivery_events',true,false,false,'Alert lifecycle'),
  ('public','incidents',true,true,true,'Alert lifecycle'),
  ('public','alert_incident_links',true,false,false,'Alert lifecycle'),
  ('public','postmortems',true,true,true,'Alert lifecycle');
INSERT INTO public.table_contracts (table_schema, table_name, created_at_required, updated_at_required, audit_enabled, mutation_policy, notes)
VALUES ('public','incident_timeline',true,false,false,'append_only','Incident history');
SELECT * FROM public.apply_table_contracts('public');
SELECT * FROM public.apply_append_only_table_contracts_v1('public');
SELECT * FROM public.ensure_audit_triggers();

CREATE OR REPLACE FUNCTION public.alert_is_suppressed_v1(p_organization_id uuid, p_labels jsonb DEFAULT '{}'::jsonb, p_at timestamptz DEFAULT now())
RETURNS TABLE (suppressed boolean, source text, record_id uuid)
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = public, pg_temp AS $$
  SELECT matched.id IS NOT NULL, matched.source, matched.id
  FROM (VALUES (1)) AS anchor(n) LEFT JOIN LATERAL (
    SELECT source, id FROM (
      SELECT 'silence' AS source, id, starts_at FROM public.alert_silences
       WHERE organization_id = p_organization_id AND revoked_at IS NULL AND p_at >= starts_at AND p_at < ends_at AND p_labels @> matcher
      UNION ALL
      SELECT 'maintenance', id, starts_at FROM public.alert_maintenance_windows
       WHERE organization_id = p_organization_id AND cancelled_at IS NULL AND p_at >= starts_at AND p_at < ends_at AND p_labels @> matcher
    ) candidates ORDER BY starts_at DESC, id LIMIT 1
  ) matched ON true;
$$;

REVOKE ALL ON FUNCTION public.alert_is_suppressed_v1(uuid, jsonb, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.alert_is_suppressed_v1(uuid, jsonb, timestamptz) TO service_role;

COMMIT;
