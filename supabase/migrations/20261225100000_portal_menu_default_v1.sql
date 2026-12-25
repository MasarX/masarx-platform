-- Platform default menu for the Portal: short groups with plain names, English and Arabic, and an icon per item.
-- Every page that leaves the menu keeps its item with "menu_scopes": [], so search still finds it and
-- an earlier app release, which ignores the two new keys (icon, menu_scopes), still lists it.
--   menu_scopes absent  -> in the menu for everyone who can open the page
--   menu_scopes [..]    -> in the menu only for people working in one of these scopes
-- A tenant, client or sender row that still repeats the old default moves with it. A row that was changed on
-- purpose (items added, removed, reordered, renamed or pointed elsewhere) is left alone.

BEGIN;

SELECT pg_advisory_xact_lock(hashtext('20261225100000_portal_menu_default_v1'));
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

DO $do$
DECLARE
  v_row RECORD;
  v_old JSONB;
  v_menu CONSTANT JSONB := $menu$[
  {"id":"home","label":"Home","label_ar":"الرئيسية","items":[
    {"id":"portal-home","href":"/portal","label":"Home","label_ar":"الرئيسية","icon":"home"}
  ]},
  {"id":"shipments","label":"Shipments","label_ar":"الشحنات","items":[
    {"id":"portal-shipments","href":"/portal/resources/shipments","label":"Shipments","label_ar":"الشحنات","icon":"package","resource":"shipments","capability":"shipments.read"},
    {"id":"portal-tracking","href":"/portal/tracking","label":"Track","label_ar":"التتبع","icon":"pin","capability":"shipments.read"},
    {"id":"portal-labels","href":"/portal/resources/labels","label":"Labels","label_ar":"الملصقات","icon":"tag","resource":"labels","capability":"labels.download"},
    {"id":"portal-label-jobs","href":"/portal/resources/label_jobs","label":"Label jobs","label_ar":"مهام الملصقات","resource":"label_jobs","capability":"labels.read","menu_scopes":[]},
    {"id":"portal-recipients","href":"/portal/resources/recipients","label":"Recipients","label_ar":"المستلمون","resource":"recipients","capability":"recipients.read","menu_scopes":[]},
    {"id":"portal-addresses","href":"/portal/resources/addresses","label":"Addresses","label_ar":"العناوين","resource":"addresses","capability":"addresses.read","menu_scopes":[]},
    {"id":"portal-shipment-actions","href":"/portal/resources/shipment_actions","label":"Shipment actions","label_ar":"إجراءات الشحنات","resource":"shipment_actions","capability":"shipments.read","menu_scopes":[]},
    {"id":"portal-shipment-boxes","href":"/portal/resources/shipment_boxes","label":"Shipment boxes","label_ar":"طرود الشحنات","resource":"shipment_boxes","capability":"shipments.read","menu_scopes":[]},
    {"id":"portal-shipment-references","href":"/portal/resources/shipment_reference_numbers","label":"Shipment references","label_ar":"الأرقام المرجعية للشحنات","resource":"shipment_reference_numbers","capability":"shipments.read","menu_scopes":[]}
  ]},
  {"id":"operations","label":"Operations","label_ar":"العمليات","items":[
    {"id":"routes","href":"/portal/operations/routes","label":"Routes","label_ar":"المسارات","icon":"route","resource":"routes","capability":"routes.read"},
    {"id":"portal-exceptions","href":"/portal/operations/exceptions","label":"Exceptions","label_ar":"الاستثناءات","icon":"alert","capability":"tasks.read"},
    {"id":"portal-pickup-requests","href":"/portal/operations/pickups/requests","label":"Pickups","label_ar":"الاستلام","icon":"upload","capability":"shipments.read","menu_scopes":["tenant","client","platform"]},
    {"id":"portal-customer-shipment-changes","href":"/portal/operations/customer-shipment-changes","label":"Delivery changes","label_ar":"تغييرات التوصيل","icon":"edit","resource":"customer_shipment_changes","capability":"shipments.read","menu_scopes":["tenant","client","platform"]},
    {"id":"portal-warehouse-transfers","href":"/portal/resources/warehouse_transfers","label":"Transfers","label_ar":"التحويلات","icon":"truck","resource":"warehouse_transfers","capability":"warehouse_transfers.read"},
    {"id":"portal-public-tracking-requests","href":"/portal/operations/public-tracking-requests","label":"Public tracking requests","label_ar":"طلبات التتبع العامة","resource":"customer_shipment_changes","capability":"shipments.read","menu_scopes":[]},
    {"id":"portal-pickup-waves","href":"/portal/operations/pickups/waves","label":"Pickup waves","label_ar":"جولات الاستلام","capability":"shipments.read","menu_scopes":[]},
    {"id":"portal-pickup-failures","href":"/portal/operations/pickups/failures","label":"Pickup failures","label_ar":"حالات تعذّر الاستلام","capability":"shipments.read","menu_scopes":[]},
    {"id":"portal-dispatch-exception-review","href":"/portal/operations/exceptions/dispatch_exception_review","label":"Dispatch exceptions","label_ar":"استثناءات التوزيع","resource":"dispatch_exception_review","capability":"tasks.read","menu_scopes":[]},
    {"id":"portal-dispatch-exception-review-mine","href":"/portal/operations/exceptions/dispatch_exception_review_mine","label":"My exceptions","label_ar":"استثناءاتي","resource":"dispatch_exception_review_mine","capability":"tasks.read","menu_scopes":[]},
    {"id":"portal-unassigned-exceptions","href":"/portal/operations/exceptions/unassigned_exceptions","label":"Unassigned exceptions","label_ar":"استثناءات غير مسندة","resource":"unassigned_exceptions","capability":"tasks.read","menu_scopes":[]},
    {"id":"portal-sla-deadline-alerts","href":"/portal/operations/exceptions/sla_deadline_alerts","label":"Close to the deadline","label_ar":"قاربت الموعد النهائي","resource":"sla_deadline_alerts","capability":"tasks.read","menu_scopes":[]},
    {"id":"portal-mis-sort-exceptions","href":"/portal/operations/exceptions/mis_sort_exceptions","label":"Sorted wrongly","label_ar":"أخطاء الفرز","resource":"mis_sort_exceptions","capability":"baskets.read","menu_scopes":[]},
    {"id":"portal-wrong-zone-exceptions","href":"/portal/operations/exceptions/wrong_zone_exceptions","label":"Wrong zone","label_ar":"منطقة خاطئة","resource":"wrong_zone_exceptions","capability":"baskets.read","menu_scopes":[]},
    {"id":"portal-route-plans","href":"/portal/resources/route_plans","label":"Route plans","label_ar":"خطط المسارات","resource":"route_plans","capability":"route_plans.read","menu_scopes":[]},
    {"id":"route-stops","href":"/portal/resources/route_stops","label":"Route stops","label_ar":"محطات المسارات","resource":"route_stops","capability":"routes.read","menu_scopes":[]},
    {"id":"portal-return-to-branch","href":"/portal/resources/return_to_branch_shipments","label":"Returned to branch","label_ar":"المرتجعة إلى الفرع","resource":"return_to_branch_shipments","capability":"shipments.read","menu_scopes":[]},
    {"id":"portal-handling-units","href":"/portal/resources/handling_units","label":"Handling units","label_ar":"وحدات المناولة","resource":"handling_units","capability":"handling_units.read","menu_scopes":[]},
    {"id":"portal-scan-events","href":"/portal/resources/scan_events","label":"Scans","label_ar":"عمليات المسح","resource":"scan_events","capability":"scan_events.read","menu_scopes":[]},
    {"id":"portal-warehouse-transfer-items","href":"/portal/resources/warehouse_transfer_items","label":"Transfer items","label_ar":"عناصر التحويلات","resource":"warehouse_transfer_items","capability":"warehouse_transfers.read","menu_scopes":[]},
    {"id":"portal-zones","href":"/portal/resources/zones","label":"Zones","label_ar":"المناطق","resource":"zones","capability":"zones.read","menu_scopes":[]},
    {"id":"portal-zone-districts","href":"/portal/resources/zone_districts","label":"Zone districts","label_ar":"أحياء المناطق","resource":"zone_districts","capability":"zones.read","menu_scopes":[]},
    {"id":"portal-baskets","href":"/portal/resources/baskets","label":"Baskets","label_ar":"السلال","resource":"baskets","capability":"baskets.read","menu_scopes":[]},
    {"id":"portal-basket-items","href":"/portal/resources/basket_items","label":"Basket items","label_ar":"محتويات السلال","resource":"basket_items","capability":"baskets.read","menu_scopes":[]},
    {"id":"portal-basket-transitions","href":"/portal/resources/basket_transitions","label":"Basket movements","label_ar":"حركات السلال","resource":"basket_transitions","capability":"baskets.read","menu_scopes":[]},
    {"id":"portal-user-devices","href":"/portal/resources/user_devices","label":"Devices","label_ar":"الأجهزة","resource":"user_devices","capability":"user_devices.read","menu_scopes":[]}
  ]},
  {"id":"marketplace","label":"Marketplace","label_ar":"السوق","items":[
    {"id":"portal-marketplace-requests","href":"/portal/marketplace/requests","label":"Requests","label_ar":"الطلبات","icon":"message","resource":"marketplace_requests","capability":"marketplace_requests.read"},
    {"id":"portal-marketplace-provider","href":"/portal/marketplace/provider","label":"Provider work","label_ar":"أعمال المزوّد","icon":"truck","capability":"marketplace_offers.read"},
    {"id":"portal-marketplace-contracts","href":"/portal/marketplace/contracts","label":"Contracts","label_ar":"العقود","icon":"list","resource":"marketplace_contracts","capability":"marketplace_contracts.read"},
    {"id":"portal-marketplace-settlements","href":"/portal/marketplace/settlements","label":"Settlements","label_ar":"التسويات","icon":"wallet","resource":"marketplace_settlement_batches","capability":"marketplace_contracts.read"},
    {"id":"portal-marketplace-work-packages","href":"/portal/marketplace/work-packages","label":"Work packages","label_ar":"حزم العمل","icon":"layers","resource":"marketplace_work_packages","capability":"marketplace_work_packages.read"},
    {"id":"portal-marketplace-private-pools","href":"/portal/marketplace/private-pools","label":"Private pools","label_ar":"المجموعات الخاصة","icon":"users","resource":"marketplace_private_pools","capability":"marketplace_requests.read"},
    {"id":"portal-marketplace-network","href":"/portal/marketplace/network","label":"Network","label_ar":"الشبكة","icon":"building","resource":"marketplace_participants","capability":"marketplace_participants.read"},
    {"id":"portal-marketplace-new-request","href":"/portal/marketplace/requests/new","label":"New marketplace request","label_ar":"طلب جديد في السوق","capability":"marketplace_requests.write","menu_scopes":[]}
  ]},
  {"id":"workflows","label":"Workflows","label_ar":"سير العمل","items":[
    {"id":"portal-approvals","href":"/portal/workflows/queue","label":"Reviews","label_ar":"المراجعات","icon":"check","resource":"manual_review_tasks","capability":"manual_review.read"},
    {"id":"portal-workflow-runs","href":"/portal/workflows/runs","label":"Runs","label_ar":"عمليات التشغيل","icon":"refresh","resource":"workflow_runs","capability":"workflow_runs.read"},
    {"id":"portal-workflow-templates","href":"/portal/workflows/templates","label":"Templates","label_ar":"القوالب","icon":"workflow","resource":"workflow_templates","capability":"workflow_runs.read"}
  ]},
  {"id":"settings","label":"Settings","label_ar":"الإعدادات","items":[
    {"id":"portal-access-policy","href":"/portal/access-policy","label":"Access","label_ar":"الصلاحيات","icon":"key","capability":"access_policy.read"},
    {"id":"portal-setup","href":"/portal/settings/readiness","label":"Setup","label_ar":"الإعداد","icon":"settings","capability":"settings.read"},
    {"id":"portal-mapping","href":"/portal/integrations/mappings","label":"Mapping","label_ar":"ربط الحقول","icon":"plug","capability":"integrations.read"},
    {"id":"portal-label-designer","href":"/portal/labels/designer","label":"Label designer","label_ar":"مصمّم الملصقات","icon":"tag","capability":"label_design.read","menu_scopes":["tenant","client","platform"]},
    {"id":"portal-settings-request","href":"/portal/settings/request","label":"Change settings","label_ar":"تغيير الإعدادات","capability":"settings.request","menu_scopes":[]},
    {"id":"portal-access","href":"/portal/access","label":"Your access","label_ar":"صلاحياتك","menu_scopes":[]},
    {"id":"portal-commands","href":"/portal/commands","label":"All actions","label_ar":"كل الإجراءات","menu_scopes":[]}
  ]},
  {"id":"support","label":"Support","label_ar":"الدعم","items":[
    {"id":"portal-help","href":"/portal/help","label":"Support","label_ar":"الدعم","icon":"message","menu_scopes":["sender","client"]}
  ]}
]$menu$::jsonb;
BEGIN
  FOR v_row IN
    SELECT s.scope_type, s.scope_id, sv.schema_version, sv.value, sv.value #> '{apps,portal,sections}' AS sections
      FROM public.settings s
      JOIN public.settings_versions sv ON sv.id = s.settings_version_id AND sv.scope_hash = s.scope_hash
     WHERE s.category = 'ui_navigation'
     -- The platform row first: the others are compared with what it was.
     ORDER BY (s.scope_type = 'global') DESC, s.id
     FOR UPDATE OF s, sv
  LOOP
    IF v_row.scope_type = 'global' THEN
      v_old := COALESCE(v_row.sections, '[]'::jsonb);
    ELSIF v_old IS NULL
       OR jsonb_typeof(v_row.sections) IS DISTINCT FROM 'array'
       OR jsonb_path_query_array(v_row.sections, 'strict $.**.id ? (@ != "")') IS DISTINCT FROM jsonb_path_query_array(v_old, 'strict $.**.id ? (@ != "")')
       -- Containment also accepts an older copy that lacks an Arabic label added later.
       OR NOT v_old @> v_row.sections
    THEN
      CONTINUE;
    END IF;

    IF v_row.sections IS DISTINCT FROM v_menu THEN
      PERFORM public.upsert_settings_value_v1(
        'ui_navigation', v_row.scope_type, v_row.scope_id,
        jsonb_set(jsonb_set(v_row.value, '{apps}', COALESCE(v_row.value -> 'apps', '{}'::jsonb)), '{apps,portal}',
          COALESCE(v_row.value #> '{apps,portal}', '{}'::jsonb) || jsonb_build_object('sections', v_menu)),
        v_row.schema_version, 'Portal menu: short groups, plain names, everything else in search.'
      );
    END IF;
  END LOOP;
END;
$do$;

COMMIT;
