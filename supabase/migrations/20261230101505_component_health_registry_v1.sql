-- Track 5F: generic component health registry and public-safe status contract.
-- Registry rows are configurable. Observations are append-only evidence.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';
CREATE TABLE public.component_health_registry (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid REFERENCES public.organizations(id) ON DELETE CASCADE,
  component_key text NOT NULL CHECK (component_key ~ '^[a-z0-9][a-z0-9._-]{1,63}$'),
  name_en text NOT NULL CHECK (btrim(name_en) <> ''),
  name_ar text NOT NULL CHECK (btrim(name_ar) <> ''),
  description_en text NOT NULL DEFAULT '',
  description_ar text NOT NULL DEFAULT '',
  is_public boolean NOT NULL DEFAULT false,
  sort_order integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX component_health_registry_scope_key_uq
  ON public.component_health_registry (COALESCE(organization_id, '00000000-0000-0000-0000-000000000000'::uuid), component_key);
CREATE TABLE public.component_health_observations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  component_id uuid NOT NULL REFERENCES public.component_health_registry(id) ON DELETE RESTRICT,
  status text NOT NULL CHECK (status IN ('unknown', 'operational', 'degraded', 'down')),
  summary_en text NOT NULL DEFAULT '',
  summary_ar text NOT NULL DEFAULT '',
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(metadata) = 'object'),
  observed_at timestamptz NOT NULL DEFAULT now(),
  recorded_by uuid REFERENCES public.users(id) ON DELETE SET NULL
);
CREATE INDEX component_health_observations_latest_idx
  ON public.component_health_observations (component_id, observed_at DESC, id DESC);
CREATE TABLE public.component_health_incidents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  component_id uuid NOT NULL REFERENCES public.component_health_registry(id) ON DELETE RESTRICT,
  title_en text NOT NULL CHECK (btrim(title_en) <> ''),
  title_ar text NOT NULL CHECK (btrim(title_ar) <> ''),
  summary_en text NOT NULL DEFAULT '',
  summary_ar text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'resolved')),
  started_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid REFERENCES public.users(id) ON DELETE SET NULL,
  CHECK ((status = 'active' AND resolved_at IS NULL) OR (status = 'resolved' AND resolved_at IS NOT NULL))
);
CREATE INDEX component_health_incidents_active_idx
  ON public.component_health_incidents (component_id, started_at DESC)
  WHERE status = 'active';
CREATE TABLE public.component_health_maintenance (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  component_id uuid NOT NULL REFERENCES public.component_health_registry(id) ON DELETE RESTRICT,
  title_en text NOT NULL CHECK (btrim(title_en) <> ''),
  title_ar text NOT NULL CHECK (btrim(title_ar) <> ''),
  summary_en text NOT NULL DEFAULT '',
  summary_ar text NOT NULL DEFAULT '',
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled', 'completed', 'cancelled')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid REFERENCES public.users(id) ON DELETE SET NULL,
  CHECK (ends_at > starts_at)
);
CREATE INDEX component_health_maintenance_upcoming_idx
  ON public.component_health_maintenance (starts_at, ends_at)
  WHERE status = 'scheduled';
-- Observations are evidence. Corrections are new rows so the transition history remains auditable.
CREATE OR REPLACE FUNCTION public.component_health_observations_append_only_v1()
RETURNS trigger LANGUAGE plpgsql SET search_path TO public, extensions, pg_temp AS $function$
BEGIN
  RAISE EXCEPTION 'component health observations are append-only' USING ERRCODE = '55000';
END;
$function$;
CREATE TRIGGER component_health_observations_append_only
  BEFORE UPDATE OR DELETE ON public.component_health_observations
  FOR EACH ROW EXECUTE FUNCTION public.component_health_observations_append_only_v1();
ALTER TABLE public.component_health_registry ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.component_health_observations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.component_health_incidents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.component_health_maintenance ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.component_health_registry, public.component_health_observations,
  public.component_health_incidents, public.component_health_maintenance FROM PUBLIC, anon, authenticated;
INSERT INTO public.table_contracts
  (table_schema, table_name, created_at_required, updated_at_required, audit_enabled, notes)
VALUES
  ('public', 'component_health_registry', TRUE, TRUE, TRUE, 'Configurable global and tenant component health registry.'),
  ('public', 'component_health_observations', TRUE, FALSE, FALSE, 'Append-only health evidence for registered components.'),
  ('public', 'component_health_incidents', TRUE, TRUE, TRUE, 'Bilingual public-safe component incidents.'),
  ('public', 'component_health_maintenance', TRUE, TRUE, TRUE, 'Bilingual scheduled component maintenance windows.')
ON CONFLICT (table_schema, table_name) DO UPDATE
SET created_at_required = EXCLUDED.created_at_required,
    updated_at_required = EXCLUDED.updated_at_required,
    audit_enabled = EXCLUDED.audit_enabled,
    notes = EXCLUDED.notes,
    updated_at = now();
SELECT * FROM public.apply_table_contracts('public');
SELECT * FROM public.ensure_audit_triggers();
CREATE OR REPLACE FUNCTION api.public_status_page_v1()
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path TO public, extensions, pg_temp AS $function$
DECLARE
  v_components jsonb;
  v_incidents jsonb;
  v_maintenance jsonb;
  v_overall text := 'unknown';
BEGIN
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'key', c.component_key, 'name', c.name_en, 'name_ar', c.name_ar,
    'description', c.description_en, 'description_ar', c.description_ar,
    'status', COALESCE(o.status, 'unknown'), 'observed_at', o.observed_at
  ) ORDER BY c.sort_order, c.component_key), '[]'::jsonb)
  INTO v_components
  FROM public.component_health_registry c
  LEFT JOIN LATERAL (
    SELECT status, observed_at FROM public.component_health_observations
    WHERE component_id = c.id ORDER BY observed_at DESC, id DESC LIMIT 1
  ) o ON true
  WHERE c.organization_id IS NULL AND c.is_public;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(v_components) e WHERE e->>'status' = 'down') THEN
    v_overall := 'down';
  ELSIF EXISTS (SELECT 1 FROM jsonb_array_elements(v_components) e WHERE e->>'status' = 'degraded') THEN
    v_overall := 'degraded';
  ELSIF EXISTS (SELECT 1 FROM jsonb_array_elements(v_components) e WHERE e->>'status' = 'operational') THEN
    v_overall := 'operational';
  END IF;
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'component_key', c.component_key, 'title', i.title_en,
    'title_ar', i.title_ar, 'summary', i.summary_en, 'summary_ar', i.summary_ar,
    'started_at', i.started_at
  ) ORDER BY i.started_at DESC, i.id), '[]'::jsonb)
  INTO v_incidents
  FROM public.component_health_incidents i
  JOIN public.component_health_registry c ON c.id = i.component_id
  WHERE c.organization_id IS NULL AND c.is_public AND i.status = 'active';
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'component_key', c.component_key, 'title', m.title_en,
    'title_ar', m.title_ar, 'summary', m.summary_en, 'summary_ar', m.summary_ar,
    'starts_at', m.starts_at, 'ends_at', m.ends_at
  ) ORDER BY m.starts_at, m.id), '[]'::jsonb)
  INTO v_maintenance
  FROM public.component_health_maintenance m
  JOIN public.component_health_registry c ON c.id = m.component_id
  WHERE c.organization_id IS NULL AND c.is_public
    AND m.status = 'scheduled' AND m.ends_at >= now();
  RETURN jsonb_build_object('generated_at', now(), 'overall_status', v_overall,
    'components', v_components, 'active_incidents', v_incidents,
    'scheduled_maintenance', v_maintenance);
END;
$function$;
CREATE OR REPLACE FUNCTION api.component_health_registry_list_v1()
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path TO public, extensions, pg_temp AS $function$
DECLARE v_org uuid := public.current_user_org_id(); v_user uuid := auth.uid();
BEGIN
  IF v_user IS NULL OR (NOT public.is_platform_user() AND NOT public.user_has_capability_v1('observability.read')) THEN
    RAISE EXCEPTION 'Component health read access required' USING ERRCODE = '42501';
  END IF;
  RETURN jsonb_build_object('components', COALESCE((SELECT jsonb_agg(
    to_jsonb(c) || jsonb_build_object('status', COALESCE((SELECT o.status FROM public.component_health_observations o
      WHERE o.component_id = c.id ORDER BY o.observed_at DESC, o.id DESC LIMIT 1), 'unknown'))
    ORDER BY c.sort_order, c.component_key)
    FROM public.component_health_registry c WHERE public.is_platform_user() OR c.organization_id IS NULL OR c.organization_id = v_org), '[]'::jsonb),
    'incidents', COALESCE((SELECT jsonb_agg(to_jsonb(i) ORDER BY i.started_at DESC, i.id)
      FROM public.component_health_incidents i JOIN public.component_health_registry c ON c.id = i.component_id
      WHERE public.is_platform_user() OR c.organization_id IS NULL OR c.organization_id = v_org), '[]'::jsonb),
    'maintenance', COALESCE((SELECT jsonb_agg(to_jsonb(m) ORDER BY m.starts_at, m.id)
      FROM public.component_health_maintenance m JOIN public.component_health_registry c ON c.id = m.component_id
      WHERE public.is_platform_user() OR c.organization_id IS NULL OR c.organization_id = v_org), '[]'::jsonb));
END;
$function$;
CREATE OR REPLACE FUNCTION api.component_health_registry_upsert_v1(p_args jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO public, extensions, pg_temp AS $function$
DECLARE v_org uuid := public.current_user_org_id(); v_id uuid; v_component_key text := NULLIF(btrim(p_args->>'component_key'), '');
BEGIN
  IF auth.uid() IS NULL OR (NOT public.is_platform_user() AND NOT public.user_has_capability_v1('system.write')) THEN
    RAISE EXCEPTION 'Component health write access required' USING ERRCODE = '42501';
  END IF;
  IF v_component_key IS NULL OR p_args->>'name_en' IS NULL OR p_args->>'name_ar' IS NULL THEN
    RAISE EXCEPTION 'component_key, name_en and name_ar are required' USING ERRCODE = '22023';
  END IF;
  v_org := CASE WHEN public.is_platform_user() THEN NULLIF(p_args->>'organization_id', '')::uuid ELSE v_org END;
  SELECT id INTO v_id FROM public.component_health_registry
    WHERE organization_id IS NOT DISTINCT FROM v_org AND component_key = v_component_key;
  IF v_id IS NULL THEN
    INSERT INTO public.component_health_registry (organization_id, component_key, name_en, name_ar, description_en, description_ar, is_public, sort_order)
    VALUES (v_org, v_component_key, p_args->>'name_en', p_args->>'name_ar', COALESCE(p_args->>'description_en',''), COALESCE(p_args->>'description_ar',''), COALESCE((p_args->>'is_public')::boolean,false), COALESCE((p_args->>'sort_order')::integer,0)) RETURNING id INTO v_id;
  ELSE
    UPDATE public.component_health_registry SET name_en = p_args->>'name_en', name_ar = p_args->>'name_ar',
      description_en = COALESCE(p_args->>'description_en',''), description_ar = COALESCE(p_args->>'description_ar',''),
      is_public = COALESCE((p_args->>'is_public')::boolean,false), sort_order = COALESCE((p_args->>'sort_order')::integer,0), updated_at = now() WHERE id = v_id;
  END IF;
  RETURN jsonb_build_object('ok', true, 'id', v_id);
END;
$function$;
CREATE OR REPLACE FUNCTION api.component_health_observation_append_v1(p_args jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO public, extensions, pg_temp AS $function$
DECLARE v_org uuid := public.current_user_org_id(); v_component uuid := NULLIF(p_args->>'component_id','')::uuid; v_id uuid; v_status text := p_args->>'status';
BEGIN
  IF auth.uid() IS NULL OR (NOT public.is_platform_user() AND NOT public.user_has_capability_v1('system.write')) THEN RAISE EXCEPTION 'Component health write access required' USING ERRCODE = '42501'; END IF;
  IF v_status NOT IN ('unknown','operational','degraded','down') THEN RAISE EXCEPTION 'Invalid component health status' USING ERRCODE = '22023'; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.component_health_registry c WHERE c.id = v_component AND (public.is_platform_user() OR c.organization_id = v_org)) THEN RAISE EXCEPTION 'Component is outside the caller scope' USING ERRCODE = '42501'; END IF;
  INSERT INTO public.component_health_observations (component_id, status, summary_en, summary_ar, metadata, observed_at, recorded_by)
  VALUES (v_component, v_status, COALESCE(p_args->>'summary_en',''), COALESCE(p_args->>'summary_ar',''), COALESCE(p_args->'metadata','{}'::jsonb), COALESCE((p_args->>'observed_at')::timestamptz, now()), auth.uid()) RETURNING id INTO v_id;
  RETURN jsonb_build_object('ok', true, 'id', v_id, 'status', v_status);
END;
$function$;
CREATE OR REPLACE FUNCTION api.component_health_incident_upsert_v1(p_args jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO public, extensions, pg_temp AS $function$
DECLARE v_org uuid := public.current_user_org_id(); v_id uuid := NULLIF(p_args->>'id','')::uuid; v_component uuid := NULLIF(p_args->>'component_id','')::uuid;
BEGIN
  IF auth.uid() IS NULL OR (NOT public.is_platform_user() AND NOT public.user_has_capability_v1('system.write')) THEN RAISE EXCEPTION 'Component health write access required' USING ERRCODE = '42501'; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.component_health_registry c WHERE c.id = v_component AND (public.is_platform_user() OR c.organization_id = v_org)) THEN RAISE EXCEPTION 'Component is outside the caller scope' USING ERRCODE = '42501'; END IF;
  IF v_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.component_health_incidents i WHERE i.id = v_id AND i.component_id = v_component) THEN RAISE EXCEPTION 'Incident is outside the caller scope' USING ERRCODE = '42501'; END IF;
  IF v_id IS NULL THEN INSERT INTO public.component_health_incidents (component_id,title_en,title_ar,summary_en,summary_ar,status,started_at,created_by) VALUES (v_component,p_args->>'title_en',p_args->>'title_ar',COALESCE(p_args->>'summary_en',''),COALESCE(p_args->>'summary_ar',''),COALESCE(p_args->>'status','active'),COALESCE((p_args->>'started_at')::timestamptz,now()),auth.uid()) RETURNING id INTO v_id;
  ELSE UPDATE public.component_health_incidents SET title_en=p_args->>'title_en',title_ar=p_args->>'title_ar',summary_en=COALESCE(p_args->>'summary_en',''),summary_ar=COALESCE(p_args->>'summary_ar',''),status=COALESCE(p_args->>'status','active'),resolved_at=CASE WHEN COALESCE(p_args->>'status','active')='resolved' THEN COALESCE((p_args->>'resolved_at')::timestamptz,now()) ELSE NULL END,updated_at=now() WHERE id=v_id AND component_id=v_component;
  END IF;
  RETURN jsonb_build_object('ok',true,'id',v_id);
END;
$function$;
CREATE OR REPLACE FUNCTION api.component_health_maintenance_upsert_v1(p_args jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO public, extensions, pg_temp AS $function$
DECLARE v_org uuid := public.current_user_org_id(); v_id uuid := NULLIF(p_args->>'id','')::uuid; v_component uuid := NULLIF(p_args->>'component_id','')::uuid;
BEGIN
  IF auth.uid() IS NULL OR (NOT public.is_platform_user() AND NOT public.user_has_capability_v1('system.write')) THEN RAISE EXCEPTION 'Component health write access required' USING ERRCODE = '42501'; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.component_health_registry c WHERE c.id=v_component AND (public.is_platform_user() OR c.organization_id=v_org)) THEN RAISE EXCEPTION 'Component is outside the caller scope' USING ERRCODE = '42501'; END IF;
  IF v_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.component_health_maintenance m WHERE m.id = v_id AND m.component_id = v_component) THEN RAISE EXCEPTION 'Maintenance is outside the caller scope' USING ERRCODE = '42501'; END IF;
  IF v_id IS NULL THEN INSERT INTO public.component_health_maintenance (component_id,title_en,title_ar,summary_en,summary_ar,starts_at,ends_at,status,created_by) VALUES (v_component,p_args->>'title_en',p_args->>'title_ar',COALESCE(p_args->>'summary_en',''),COALESCE(p_args->>'summary_ar',''),(p_args->>'starts_at')::timestamptz,(p_args->>'ends_at')::timestamptz,COALESCE(p_args->>'status','scheduled'),auth.uid()) RETURNING id INTO v_id;
  ELSE UPDATE public.component_health_maintenance SET title_en=p_args->>'title_en',title_ar=p_args->>'title_ar',summary_en=COALESCE(p_args->>'summary_en',''),summary_ar=COALESCE(p_args->>'summary_ar',''),starts_at=(p_args->>'starts_at')::timestamptz,ends_at=(p_args->>'ends_at')::timestamptz,status=COALESCE(p_args->>'status','scheduled'),updated_at=now() WHERE id=v_id AND component_id=v_component;
  END IF;
  RETURN jsonb_build_object('ok',true,'id',v_id);
END;
$function$;
REVOKE ALL ON FUNCTION public.component_health_observations_append_only_v1() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION api.public_status_page_v1(), api.component_health_registry_list_v1(), api.component_health_registry_upsert_v1(jsonb), api.component_health_observation_append_v1(jsonb), api.component_health_incident_upsert_v1(jsonb), api.component_health_maintenance_upsert_v1(jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.public_status_page_v1() TO anon, authenticated;
GRANT EXECUTE ON FUNCTION api.component_health_registry_list_v1(), api.component_health_registry_upsert_v1(jsonb), api.component_health_observation_append_v1(jsonb), api.component_health_incident_upsert_v1(jsonb), api.component_health_maintenance_upsert_v1(jsonb) TO authenticated;
DO $seed$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.component_health_registry WHERE organization_id IS NULL AND component_key = 'api') THEN
    INSERT INTO public.component_health_registry (component_key,name_en,name_ar,description_en,description_ar,is_public,sort_order)
    VALUES ('api','API','واجهة API','Core API and data services','خدمات API والبيانات الأساسية',true,10),
           ('console','Console','لوحة التحكم','Operator workspace','مساحة عمل المشغلين',true,20),
           ('tracking','Tracking','التتبع','Customer tracking and updates','تتبع العملاء والتحديثات',true,30);
  END IF;
END;
$seed$;
COMMIT;
