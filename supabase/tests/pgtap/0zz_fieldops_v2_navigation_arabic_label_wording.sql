-- pgTAP: FieldOps V2 Arabic navigation labels match the app catalog (#1207).
BEGIN;

CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(4);

CREATE FUNCTION pg_temp.test_fieldops_navigation_arabic_label_wording()
RETURNS SETOF TEXT
LANGUAGE plpgsql
AS $test$
DECLARE
  v_org_id UUID := gen_random_uuid();
  v_driver_id UUID := gen_random_uuid();
  v_nav JSONB;
  v_expected CONSTANT JSONB := '{
    "mobile-diagnostics": {"label": "Diagnostics", "href": "/mobile/diagnostics", "label_ar": "التشخيصات"},
    "mobile-loader-today": {"label": "Loader Home", "href": "/mobile/loader-today", "label_ar": "رئيسية عامل التحميل"},
    "mobile-rider-today": {"label": "Rider Home", "href": "/mobile/rider-today", "label_ar": "رئيسية مندوب الدراجة"}
  }'::jsonb;
  v_id TEXT;
  v_found TEXT[];
BEGIN
  INSERT INTO public.organizations (id, name, slug)
  VALUES (v_org_id, 'FieldOps Arabic labels fixture', 'pgtap-fieldops-ar-labels-' || v_org_id::text);

  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type)
  VALUES (v_driver_id, v_org_id, v_driver_id || '@example.test', 'Driver fixture', 'driver', 'active', 'tenant');

  PERFORM public.provision_rbac_roles_from_templates_v1(v_org_id, ARRAY['driver'], v_driver_id);

  INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id)
  SELECT v_org_id, v_driver_id, id
  FROM public.rbac_roles
  WHERE organization_id = v_org_id AND key = 'driver';

  PERFORM set_config('request.jwt.claim.sub', v_driver_id::text, TRUE);
  PERFORM set_config(
    'request.jwt.claims',
    jsonb_build_object('sub', v_driver_id, 'role', 'authenticated')::text,
    TRUE
  );

  -- The resolver keeps items the caller cannot open (with disabled_reason),
  -- so a driver response carries the loader and rider entries too.
  SET LOCAL ROLE authenticated;
  v_nav := api.ui_navigation_v1('mobile');
  RESET ROLE;

  FOR v_id IN SELECT jsonb_object_keys(v_expected) ORDER BY 1 LOOP
    SELECT array_agg(DISTINCT concat_ws('|', item->>'label', item->>'href', item->>'label_ar'))
      INTO v_found
      FROM jsonb_array_elements(v_nav->'sections') AS section
      CROSS JOIN LATERAL jsonb_array_elements(section->'items') AS item
      WHERE item->>'id' = v_id;

    RETURN NEXT is(
      v_found,
      ARRAY[concat_ws('|', v_expected #>> ARRAY[v_id, 'label'], v_expected #>> ARRAY[v_id, 'href'],
                      v_expected #>> ARRAY[v_id, 'label_ar'])],
      format('The resolved %s entry keeps its English label and route and shows the catalog Arabic label', v_id)
    );
  END LOOP;
END;
$test$;

SELECT * FROM pg_temp.test_fieldops_navigation_arabic_label_wording();

SELECT is(
  (SELECT array_agg(item->>'id' ORDER BY 1)
   FROM public.settings s
   JOIN public.settings_versions sv ON sv.id = s.settings_version_id AND sv.scope_hash = s.scope_hash
   CROSS JOIN LATERAL jsonb_array_elements(sv.value #> '{apps,mobile,sections}') AS section
   CROSS JOIN LATERAL jsonb_array_elements(section->'items') AS item
   WHERE s.category = 'ui_navigation'
     AND s.scope_type = 'global'
     AND item->>'label_ar' IN ('التشخيص', 'رئيسية المحمّل', 'رئيسية الدرّاج')),
  NULL,
  'No global FieldOps navigation item keeps the superseded Arabic wording'
);

SELECT * FROM finish();
ROLLBACK;
