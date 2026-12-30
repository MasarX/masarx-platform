-- Unified tenant/user notification projection for Portal and Console V2.
-- Sources remain their canonical tables. This migration only adds the read
-- state and a scoped RPC contract for the shared notification center.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '10s';

CREATE TABLE public.notification_reads (
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  notification_id text NOT NULL,
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  read_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, notification_id)
);

CREATE TABLE public.notification_read_all (
  user_id uuid PRIMARY KEY REFERENCES public.users(id) ON DELETE CASCADE,
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  read_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX notification_reads_org_user_idx
  ON public.notification_reads (organization_id, user_id, read_at DESC);
CREATE INDEX notification_read_all_org_user_idx
  ON public.notification_read_all (organization_id, user_id);

ALTER TABLE public.notification_reads ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.notification_read_all ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.notification_reads, public.notification_read_all FROM PUBLIC, anon;
GRANT SELECT, INSERT, UPDATE ON TABLE public.notification_reads, public.notification_read_all TO authenticated;
CREATE POLICY notification_reads_own_row ON public.notification_reads
  FOR ALL TO authenticated, ui_rpc_executor
  USING (user_id = auth.uid() AND organization_id = public.current_user_org_id())
  WITH CHECK (user_id = auth.uid() AND organization_id = public.current_user_org_id());
CREATE POLICY notification_read_all_own_row ON public.notification_read_all
  FOR ALL TO authenticated, ui_rpc_executor
  USING (user_id = auth.uid() AND organization_id = public.current_user_org_id())
  WITH CHECK (user_id = auth.uid() AND organization_id = public.current_user_org_id());

INSERT INTO public.table_contracts (table_schema, table_name, created_at_required, updated_at_required, audit_enabled, notes)
VALUES
  ('public', 'notification_reads', FALSE, FALSE, FALSE, 'Per-user read state for the unified notification projection.'),
  ('public', 'notification_read_all', FALSE, FALSE, FALSE, 'Per-user mark-all-read watermark for the unified notification projection.')
ON CONFLICT (table_schema, table_name) DO NOTHING;

CREATE OR REPLACE FUNCTION api.list_notifications_v1(p_args jsonb DEFAULT '{}'::jsonb)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_user uuid := auth.uid();
  v_org uuid := public.current_user_org_id();
  v_platform boolean := COALESCE(public.is_platform_user(), FALSE);
  v_limit integer := LEAST(GREATEST(COALESCE((p_args->>'limit')::integer, 50), 1), 100);
  v_items jsonb := '[]'::jsonb;
BEGIN
  IF v_user IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.users u WHERE u.id = v_user AND lower(u.status) = 'active'
  ) THEN
    RAISE EXCEPTION 'Active user required' USING ERRCODE = '42501';
  END IF;

  WITH source_rows AS (
    SELECT
      'ops_alert:' || a.id::text AS id,
      'ops_alert'::text AS type,
      COALESCE(NULLIF(a.message, ''), a.alert_type, 'Operations alert') AS title,
      'تنبيه تشغيلي'::text AS title_ar,
      a.message AS body,
      a.message AS body_ar,
      'ops_alerts'::text AS resource_type,
      a.id AS resource_id,
      a.created_at,
      CASE WHEN a.acknowledged_at IS NULL THEN 'danger' ELSE 'good' END AS tone,
      '/platform/alerts?focus=' || a.id::text AS route_console,
      '/resources/ops_alerts?id=' || a.id::text AS route_portal
    FROM public.ops_alerts a
    WHERE (v_platform OR a.organization_id = v_org)
      AND (v_platform OR COALESCE(public.user_has_capability_v1('alerts.read'), FALSE))

    UNION ALL

    SELECT
      'maintenance:' || m.id::text,
      'maintenance',
      COALESCE(NULLIF(m.reason, ''), 'Vehicle maintenance scheduled'),
      'صيانة مركبة مجدولة',
      COALESCE(NULLIF(m.notes, ''), 'Maintenance window scheduled'),
      COALESCE(NULLIF(m.notes, ''), 'تمت جدولة نافذة صيانة'),
      'vehicle_maintenance_windows',
      m.id,
      m.window_start_at,
      'warn',
      '/operate/fleet/vehicles?maintenance=' || m.id::text,
      '/resources/vehicle_maintenance_windows?id=' || m.id::text
    FROM public.vehicle_maintenance_windows m
    WHERE m.organization_id = v_org
      AND m.window_end_at >= now() - interval '30 days'
      AND (v_platform OR COALESCE(public.user_has_capability_v1('fleet.read'), FALSE))

    UNION ALL

    SELECT
      'upgrade:' || r.id::text,
      'upgrade',
      r.title,
      r.title_ar,
      r.summary,
      r.summary_ar,
      'platform_releases',
      r.id,
      r.published_at,
      'info',
      '/platform/releases?focus=' || r.id::text,
      '/releases?focus=' || r.id::text
    FROM jsonb_to_recordset(
      COALESCE((api.list_releases_v1(jsonb_build_object('limit', v_limit))->'releases'), '[]'::jsonb)
    ) AS r(id uuid, title text, title_ar text, summary text, summary_ar text, published_at timestamptz)

    UNION ALL

    SELECT
      'user_event:' || e.id::text,
      'user_event',
      COALESCE(NULLIF(e.payload->>'title', ''), e.event_type),
      COALESCE(NULLIF(e.payload->>'title_ar', ''), 'حدث في حسابك'),
      COALESCE(NULLIF(e.payload->>'message', ''), e.event_type),
      COALESCE(NULLIF(e.payload->>'message_ar', ''), e.event_type),
      e.resource_type,
      e.resource_id,
      e.created_at,
      'info',
      CASE WHEN e.resource_type IS NULL THEN '/'
           ELSE '/platform/' || replace(e.resource_type, '_', '-') || '?focus=' || COALESCE(e.resource_id::text, e.id::text) END,
      CASE WHEN e.resource_type IS NULL THEN '/'
           ELSE '/resources/' || e.resource_type || '?id=' || COALESCE(e.resource_id::text, e.id::text) END
    FROM public.domain_events e
    WHERE e.organization_id = v_org
      AND (
        e.payload->>'user_id' = v_user::text
        OR e.payload->>'actor_user_id' = v_user::text
        OR e.payload->>'performed_by_user_id' = v_user::text
      )
  ), ranked AS (
    SELECT s.*,
      GREATEST(n.read_at, a.read_at) AS read_at
    FROM source_rows s
    LEFT JOIN public.notification_reads n
      ON n.user_id = v_user AND n.notification_id = s.id AND n.organization_id = v_org
    LEFT JOIN public.notification_read_all a
      ON a.user_id = v_user AND a.organization_id = v_org
    ORDER BY s.created_at DESC NULLS LAST, s.id
    LIMIT v_limit
  )
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'id', id, 'type', type, 'title', title, 'title_ar', title_ar,
    'body', body, 'body_ar', body_ar, 'resource_type', resource_type,
    'resource_id', resource_id, 'created_at', created_at, 'tone', tone,
    'route_console', route_console, 'route_portal', route_portal,
    'read_at', read_at
  ) ORDER BY created_at DESC NULLS LAST, id), '[]'::jsonb)
  INTO v_items FROM ranked;

  RETURN jsonb_build_object(
    'items', v_items,
    'unread_count', (SELECT count(*) FROM jsonb_array_elements(v_items) item WHERE item->>'read_at' IS NULL)
  );
END;
$function$;

CREATE OR REPLACE FUNCTION api.mark_notification_read_v1(p_notification_id text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_user uuid := auth.uid();
  v_org uuid := public.current_user_org_id();
BEGIN
  IF v_user IS NULL OR v_org IS NULL OR NULLIF(btrim(p_notification_id), '') IS NULL THEN
    RAISE EXCEPTION 'Active user and notification id required' USING ERRCODE = '42501';
  END IF;
  INSERT INTO public.notification_reads (user_id, notification_id, organization_id, read_at)
  VALUES (v_user, btrim(p_notification_id), v_org, now())
  ON CONFLICT (user_id, notification_id) DO UPDATE
    SET organization_id = EXCLUDED.organization_id, read_at = EXCLUDED.read_at;
  RETURN jsonb_build_object('ok', true, 'notification_id', btrim(p_notification_id));
END;
$function$;

CREATE OR REPLACE FUNCTION api.mark_all_notifications_read_v1()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_user uuid := auth.uid();
  v_org uuid := public.current_user_org_id();
  v_read_at timestamptz := now();
BEGIN
  IF v_user IS NULL OR v_org IS NULL THEN
    RAISE EXCEPTION 'Active user required' USING ERRCODE = '42501';
  END IF;
  INSERT INTO public.notification_read_all (user_id, organization_id, read_at)
  VALUES (v_user, v_org, v_read_at)
  ON CONFLICT (user_id) DO UPDATE
    SET organization_id = EXCLUDED.organization_id, read_at = EXCLUDED.read_at;
  RETURN jsonb_build_object('ok', true, 'read_at', v_read_at);
END;
$function$;

REVOKE ALL ON FUNCTION api.list_notifications_v1(jsonb), api.mark_notification_read_v1(text), api.mark_all_notifications_read_v1()
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.list_notifications_v1(jsonb), api.mark_notification_read_v1(text), api.mark_all_notifications_read_v1()
  TO authenticated;

COMMIT;
