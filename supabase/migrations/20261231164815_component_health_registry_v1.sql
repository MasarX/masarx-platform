-- Track 5F: generic component health registry and public-safe status contract.
-- Registry rows are configurable. Observations are append-only evidence.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';
CREATE TABLE public.component_health_registry (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid REFERENCES public.organizations(id) ON DELETE CASCADE,
  component_key text NOT NULL CHECK (component_key ~ '^[a-z0-9][a-z0-9._-]{1,63}$'),
  name_en text NOT NULL CHECK (btrim(name_en) <> ''), name_ar text NOT NULL CHECK (btrim(name_ar) <> ''),
  description_en text NOT NULL DEFAULT '', description_ar text NOT NULL DEFAULT '',
  is_public boolean NOT NULL DEFAULT false CHECK (NOT is_public OR organization_id IS NULL),
  sort_order integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE NULLS NOT DISTINCT (organization_id, component_key)
);
CREATE TABLE public.component_health_observations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  component_id uuid NOT NULL REFERENCES public.component_health_registry(id) ON DELETE RESTRICT,
  status text NOT NULL CHECK (status IN ('unknown', 'operational', 'degraded', 'down')),
  summary_en text NOT NULL DEFAULT '', summary_ar text NOT NULL DEFAULT '',
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(metadata) = 'object'),
  observed_at timestamptz NOT NULL DEFAULT now(), recorded_by uuid REFERENCES public.users(id) ON DELETE SET NULL
);
CREATE INDEX component_health_observations_latest_idx
  ON public.component_health_observations (component_id, observed_at DESC, id DESC);
CREATE TABLE public.component_health_incidents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  component_id uuid NOT NULL REFERENCES public.component_health_registry(id) ON DELETE RESTRICT,
  title_en text NOT NULL CHECK (btrim(title_en) <> ''), title_ar text NOT NULL CHECK (btrim(title_ar) <> ''),
  summary_en text NOT NULL DEFAULT '', summary_ar text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'resolved')),
  started_at timestamptz NOT NULL DEFAULT now(), resolved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid REFERENCES public.users(id) ON DELETE SET NULL,
  CHECK ((status = 'active' AND resolved_at IS NULL) OR (status = 'resolved' AND resolved_at IS NOT NULL))
);
CREATE INDEX component_health_incidents_active_idx
  ON public.component_health_incidents (component_id, started_at DESC)
  WHERE status = 'active';
CREATE TABLE public.component_health_maintenance (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  component_id uuid NOT NULL REFERENCES public.component_health_registry(id) ON DELETE RESTRICT,
  title_en text NOT NULL CHECK (btrim(title_en) <> ''), title_ar text NOT NULL CHECK (btrim(title_ar) <> ''),
  summary_en text NOT NULL DEFAULT '', summary_ar text NOT NULL DEFAULT '',
  starts_at timestamptz NOT NULL, ends_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled', 'completed', 'cancelled')),
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid REFERENCES public.users(id) ON DELETE SET NULL,
  CHECK (ends_at > starts_at)
);
CREATE INDEX component_health_maintenance_upcoming_idx
  ON public.component_health_maintenance (starts_at, ends_at)
  WHERE status = 'scheduled';
-- Observations are evidence. Corrections are new rows so the transition history remains auditable.
CREATE FUNCTION public.component_health_observations_append_only_v1()
RETURNS trigger LANGUAGE plpgsql SET search_path TO public, extensions, pg_temp AS $function$
BEGIN RAISE EXCEPTION 'component health observations are append-only' USING ERRCODE = '55000'; END; $function$;
CREATE TRIGGER component_health_observations_append_only
  BEFORE UPDATE OR DELETE ON public.component_health_observations
  FOR EACH ROW EXECUTE FUNCTION public.component_health_observations_append_only_v1();
ALTER TABLE public.component_health_registry ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.component_health_observations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.component_health_incidents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.component_health_maintenance ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.component_health_registry, public.component_health_observations,
  public.component_health_incidents, public.component_health_maintenance FROM PUBLIC, anon, authenticated, service_role;
INSERT INTO public.table_contracts
  (table_schema, table_name, created_at_required, updated_at_required, audit_enabled, notes)
VALUES
  ('public', 'component_health_registry', TRUE, TRUE, TRUE, 'Configurable global and tenant component health registry.'),
  ('public', 'component_health_observations', TRUE, FALSE, FALSE, 'Append-only health evidence for registered components.'),
  ('public', 'component_health_incidents', TRUE, TRUE, TRUE, 'Bilingual public-safe component incidents.'),
  ('public', 'component_health_maintenance', TRUE, TRUE, TRUE, 'Bilingual scheduled component maintenance windows.');
SELECT * FROM public.apply_table_contracts('public');
SELECT * FROM public.ensure_audit_triggers();
CREATE FUNCTION api.public_status_page_v1() RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER
SET search_path TO public, extensions, pg_temp AS $function$
  WITH visible AS (
    SELECT * FROM public.component_health_registry WHERE organization_id IS NULL AND is_public
  ), components AS (
    SELECT c.component_key AS key, c.name_en AS name, c.name_ar, c.description_en AS description, c.description_ar,
      COALESCE(o.status, 'unknown') AS status, o.observed_at, c.sort_order
    FROM visible c LEFT JOIN LATERAL (SELECT status, observed_at FROM public.component_health_observations
      WHERE component_id = c.id ORDER BY observed_at DESC, id DESC LIMIT 1) o ON true
  )
  SELECT jsonb_build_object('generated_at', now(), 'overall_status',
    CASE WHEN bool_or(status = 'down') THEN 'down' WHEN bool_or(status = 'degraded') THEN 'degraded'
         WHEN bool_or(status = 'operational') THEN 'operational' ELSE 'unknown' END,
    'components', COALESCE(jsonb_agg(to_jsonb(c) - 'sort_order' ORDER BY sort_order, key), '[]'),
    'active_incidents', COALESCE((SELECT jsonb_agg(jsonb_build_object('component_key', v.component_key,
      'title', i.title_en, 'title_ar', i.title_ar, 'summary', i.summary_en, 'summary_ar', i.summary_ar,
      'started_at', i.started_at) ORDER BY i.started_at DESC, i.id)
      FROM visible v JOIN public.component_health_incidents i ON i.component_id = v.id WHERE i.status = 'active'), '[]'),
    'scheduled_maintenance', COALESCE((SELECT jsonb_agg(jsonb_build_object('component_key', v.component_key,
      'title', m.title_en, 'title_ar', m.title_ar, 'summary', m.summary_en, 'summary_ar', m.summary_ar,
      'starts_at', m.starts_at, 'ends_at', m.ends_at) ORDER BY m.starts_at, m.id)
      FROM visible v JOIN public.component_health_maintenance m ON m.component_id = v.id
      WHERE m.status = 'scheduled' AND m.ends_at >= now()), '[]')) FROM components c;
$function$;
-- Only an authorized platform caller gets an unbounded scope. All other callers must own a tenant.
CREATE FUNCTION public.component_health_scope_v1(p_capability text) RETURNS uuid LANGUAGE plpgsql STABLE
SET search_path TO public, extensions, pg_temp AS $function$
BEGIN
  IF public.is_platform_user() IS TRUE THEN PERFORM public.assert_platform_staff_v1(p_capability); RETURN NULL; END IF;
  RETURN public.assert_own_tenant_v1(p_capability);
END; $function$;
REVOKE ALL ON FUNCTION public.component_health_scope_v1(text) FROM PUBLIC, anon, authenticated, service_role;
CREATE FUNCTION api.component_health_registry_list_v1() RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path TO public, extensions, pg_temp AS $function$
DECLARE v_org uuid := public.component_health_scope_v1('observability.read'); v_public jsonb;
BEGIN
  IF v_org IS NOT NULL THEN v_public := api.public_status_page_v1(); END IF;
  RETURN (WITH owned AS (SELECT * FROM public.component_health_registry WHERE v_org IS NULL OR organization_id = v_org)
    SELECT jsonb_build_object('components', COALESCE((SELECT jsonb_agg(to_jsonb(c) || jsonb_build_object('status',
      COALESCE((SELECT status FROM public.component_health_observations WHERE component_id = c.id
      ORDER BY observed_at DESC, id DESC LIMIT 1), 'unknown')) ORDER BY sort_order, component_key) FROM owned c), '[]')
      || COALESCE((SELECT jsonb_agg(e || jsonb_build_object('id', 'public:'||(e->>'key'), 'component_key', e->'key',
        'name_en', e->'name', 'description_en', e->'description', 'organization_id', NULL, 'is_public', true))
        FROM jsonb_array_elements(v_public->'components') e), '[]'),
      'incidents', COALESCE((SELECT jsonb_agg(i ORDER BY i.started_at DESC, i.id) FROM public.component_health_incidents i
        JOIN owned c ON c.id = i.component_id), '[]') || COALESCE((SELECT jsonb_agg(e || jsonb_build_object(
          'component_id', 'public:'||(e->>'component_key'), 'title_en', e->'title', 'status', 'active'))
          FROM jsonb_array_elements(v_public->'active_incidents') e), '[]'),
      'maintenance', COALESCE((SELECT jsonb_agg(m ORDER BY m.starts_at, m.id) FROM public.component_health_maintenance m
        JOIN owned c ON c.id = m.component_id), '[]') || COALESCE((SELECT jsonb_agg(e || jsonb_build_object(
          'component_id', 'public:'||(e->>'component_key'), 'title_en', e->'title', 'status', 'scheduled'))
          FROM jsonb_array_elements(v_public->'scheduled_maintenance') e), '[]')));
END; $function$;
CREATE FUNCTION api.component_health_registry_upsert_v1(p_args jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO public, extensions, pg_temp AS $function$
DECLARE v_org uuid := public.component_health_scope_v1('system.write'); v_id uuid;
  v_key text := NULLIF(btrim(p_args->>'component_key'), ''); v_public boolean := COALESCE((p_args->>'is_public')::boolean, false);
BEGIN
  IF v_org IS NULL THEN v_org := NULLIF(p_args->>'organization_id','')::uuid;
  ELSIF v_public OR (p_args ? 'organization_id' AND (p_args->>'organization_id')::uuid IS DISTINCT FROM v_org) THEN
    RAISE EXCEPTION 'Component is outside the caller scope' USING ERRCODE = '42501';
  END IF;
  IF v_key IS NULL OR p_args->>'name_en' IS NULL OR p_args->>'name_ar' IS NULL THEN
    RAISE EXCEPTION 'component_key, name_en and name_ar are required' USING ERRCODE = '22023';
  END IF;
  INSERT INTO public.component_health_registry (organization_id,component_key,name_en,name_ar,description_en,description_ar,is_public,sort_order)
  VALUES (v_org,v_key,p_args->>'name_en',p_args->>'name_ar',COALESCE(p_args->>'description_en',''),
    COALESCE(p_args->>'description_ar',''),v_public,COALESCE((p_args->>'sort_order')::integer,0))
  ON CONFLICT (organization_id, component_key) DO UPDATE SET name_en=excluded.name_en, name_ar=excluded.name_ar,
    description_en=excluded.description_en, description_ar=excluded.description_ar, is_public=excluded.is_public,
    sort_order=excluded.sort_order, updated_at=now() RETURNING id INTO v_id;
  RETURN jsonb_build_object('ok', true, 'id', v_id);
END; $function$;
CREATE FUNCTION api.component_health_observation_append_v1(p_args jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO public, extensions, pg_temp AS $function$
DECLARE v_org uuid := public.component_health_scope_v1('system.write'); v_component uuid := NULLIF(p_args->>'component_id','')::uuid; v_id uuid; v_status text := p_args->>'status';
BEGIN
  IF v_status IS NULL OR v_status NOT IN ('unknown','operational','degraded','down') THEN RAISE EXCEPTION 'Invalid component health status' USING ERRCODE = '22023'; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.component_health_registry c WHERE c.id = v_component AND (v_org IS NULL OR c.organization_id = v_org)) THEN RAISE EXCEPTION 'Component is outside the caller scope' USING ERRCODE = '42501'; END IF;
  INSERT INTO public.component_health_observations (component_id, status, summary_en, summary_ar, metadata, observed_at, recorded_by)
  VALUES (v_component, v_status, COALESCE(p_args->>'summary_en',''), COALESCE(p_args->>'summary_ar',''), COALESCE(p_args->'metadata','{}'::jsonb), COALESCE((p_args->>'observed_at')::timestamptz, now()), auth.uid()) RETURNING id INTO v_id;
  RETURN jsonb_build_object('ok', true, 'id', v_id, 'status', v_status);
END; $function$;
CREATE FUNCTION api.component_health_incident_upsert_v1(p_args jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO public, extensions, pg_temp AS $function$
DECLARE v_org uuid := public.component_health_scope_v1('system.write'); v_id uuid := NULLIF(p_args->>'id','')::uuid; v_component uuid := NULLIF(p_args->>'component_id','')::uuid;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.component_health_registry c WHERE c.id = v_component AND (v_org IS NULL OR c.organization_id = v_org)) THEN RAISE EXCEPTION 'Component is outside the caller scope' USING ERRCODE = '42501'; END IF;
  IF v_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.component_health_incidents i WHERE i.id = v_id AND i.component_id = v_component) THEN RAISE EXCEPTION 'Incident is outside the caller scope' USING ERRCODE = '42501'; END IF;
  IF v_id IS NULL THEN INSERT INTO public.component_health_incidents (component_id,title_en,title_ar,summary_en,summary_ar,status,started_at,created_by) VALUES (v_component,p_args->>'title_en',p_args->>'title_ar',COALESCE(p_args->>'summary_en',''),COALESCE(p_args->>'summary_ar',''),COALESCE(p_args->>'status','active'),COALESCE((p_args->>'started_at')::timestamptz,now()),auth.uid()) RETURNING id INTO v_id;
  ELSE UPDATE public.component_health_incidents SET title_en=p_args->>'title_en',title_ar=p_args->>'title_ar',summary_en=COALESCE(p_args->>'summary_en',''),summary_ar=COALESCE(p_args->>'summary_ar',''),status=COALESCE(p_args->>'status','active'),resolved_at=CASE WHEN COALESCE(p_args->>'status','active')='resolved' THEN COALESCE((p_args->>'resolved_at')::timestamptz,now()) ELSE NULL END,updated_at=now() WHERE id=v_id AND component_id=v_component;
  END IF;
  RETURN jsonb_build_object('ok',true,'id',v_id);
END; $function$;
CREATE FUNCTION api.component_health_maintenance_upsert_v1(p_args jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO public, extensions, pg_temp AS $function$
DECLARE v_org uuid := public.component_health_scope_v1('system.write'); v_id uuid := NULLIF(p_args->>'id','')::uuid; v_component uuid := NULLIF(p_args->>'component_id','')::uuid;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.component_health_registry c WHERE c.id=v_component AND (v_org IS NULL OR c.organization_id=v_org)) THEN RAISE EXCEPTION 'Component is outside the caller scope' USING ERRCODE = '42501'; END IF;
  IF v_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.component_health_maintenance m WHERE m.id = v_id AND m.component_id = v_component) THEN RAISE EXCEPTION 'Maintenance is outside the caller scope' USING ERRCODE = '42501'; END IF;
  IF v_id IS NULL THEN INSERT INTO public.component_health_maintenance (component_id,title_en,title_ar,summary_en,summary_ar,starts_at,ends_at,status,created_by) VALUES (v_component,p_args->>'title_en',p_args->>'title_ar',COALESCE(p_args->>'summary_en',''),COALESCE(p_args->>'summary_ar',''),(p_args->>'starts_at')::timestamptz,(p_args->>'ends_at')::timestamptz,COALESCE(p_args->>'status','scheduled'),auth.uid()) RETURNING id INTO v_id;
  ELSE UPDATE public.component_health_maintenance SET title_en=p_args->>'title_en',title_ar=p_args->>'title_ar',summary_en=COALESCE(p_args->>'summary_en',''),summary_ar=COALESCE(p_args->>'summary_ar',''),starts_at=(p_args->>'starts_at')::timestamptz,ends_at=(p_args->>'ends_at')::timestamptz,status=COALESCE(p_args->>'status','scheduled'),updated_at=now() WHERE id=v_id AND component_id=v_component;
  END IF;
  RETURN jsonb_build_object('ok',true,'id',v_id);
END; $function$;
REVOKE ALL ON FUNCTION public.component_health_observations_append_only_v1() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION api.public_status_page_v1(), api.component_health_registry_list_v1(), api.component_health_registry_upsert_v1(jsonb), api.component_health_observation_append_v1(jsonb), api.component_health_incident_upsert_v1(jsonb), api.component_health_maintenance_upsert_v1(jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.public_status_page_v1() TO anon, authenticated;
GRANT EXECUTE ON FUNCTION api.component_health_registry_list_v1(), api.component_health_registry_upsert_v1(jsonb), api.component_health_observation_append_v1(jsonb), api.component_health_incident_upsert_v1(jsonb), api.component_health_maintenance_upsert_v1(jsonb) TO authenticated;
INSERT INTO public.component_health_registry (component_key,name_en,name_ar,description_en,description_ar,is_public,sort_order)
    VALUES ('api','API','واجهة API','Core API and data services','خدمات API والبيانات الأساسية',true,10),
           ('console','Console','لوحة التحكم','Operator workspace','مساحة عمل المشغلين',true,20),
           ('tracking','Tracking','التتبع','Customer tracking and updates','تتبع العملاء والتحديثات',true,30);
COMMIT;
