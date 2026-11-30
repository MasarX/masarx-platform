-- Add Arabic labels (label_ar) to the FieldOps V2 mobile navigation rows.
-- Data only: no grant, policy, function or shape change.
-- A label_ar is added only where the row still has its registered English
-- label and no label_ar, so tenant-edited labels and existing Arabic labels stay.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

DO $migration$
DECLARE
  -- id -> {en, ar}. Section and item ids are distinct within apps.mobile.
  v_labels CONSTANT JSONB := '{
    "tasks": {"en": "Tasks", "ar": "المهام"},
    "tools": {"en": "Tools", "ar": "الأدوات"},
    "marketplace": {"en": "Marketplace", "ar": "السوق"},
    "self_kyc": {"en": "My KYC", "ar": "التحقق من هويتي"},
    "v2-home": {"en": "Home", "ar": "الرئيسية"},
    "v2-network-ops": {"en": "Network Operations", "ar": "عمليات الشبكة"},
    "v2-onboarding": {"en": "Onboarding & Compliance", "ar": "التهيئة والامتثال"},
    "mobile-tasks": {"en": "Tasks", "ar": "المهام"},
    "mobile-outbox": {"en": "Outbox", "ar": "صندوق الصادر"},
    "mobile-scan": {"en": "Scan", "ar": "مسح"},
    "mobile-location": {"en": "Location", "ar": "الموقع"},
    "mobile-diagnostics": {"en": "Diagnostics", "ar": "التشخيص"},
    "mobile-more": {"en": "More", "ar": "المزيد"},
    "mobile-route": {"en": "Route", "ar": "المسار"},
    "mobile-settlements": {"en": "Settlements", "ar": "التسويات"},
    "mobile-marketplace-availability": {"en": "Availability", "ar": "التوفر"},
    "mobile-marketplace-available": {"en": "Available work", "ar": "الأعمال المتاحة"},
    "mobile-marketplace-offers": {"en": "My offers", "ar": "عروضي"},
    "mobile-marketplace-awards": {"en": "My awards", "ar": "ترسياتي"},
    "mobile-marketplace-contracts": {"en": "Contract summary", "ar": "ملخص العقد"},
    "mobile-marketplace-work-packages": {"en": "Work packages", "ar": "حزم العمل"},
    "mobile-self-kyc": {"en": "My KYC submissions", "ar": "طلبات التحقق من هويتي"},
    "mobile-loader-today": {"en": "Loader Home", "ar": "رئيسية المحمّل"},
    "mobile-rider-today": {"en": "Rider Home", "ar": "رئيسية الدرّاج"},
    "mobile-supervisor-today": {"en": "Supervisor Home", "ar": "رئيسية المشرف"},
    "mobile-pickups": {"en": "Pickups", "ar": "الاستلامات"},
    "mobile-trips": {"en": "Trips", "ar": "الرحلات"},
    "mobile-sortation": {"en": "Sortation", "ar": "الفرز"},
    "mobile-lookup": {"en": "Lookup", "ar": "البحث"},
    "mobile-returns": {"en": "Returns", "ar": "المرتجعات"},
    "mobile-hub-pickup": {"en": "Hub Pickup", "ar": "الاستلام من المركز"},
    "mobile-hold": {"en": "Hold Queue", "ar": "قائمة الحجز"},
    "mobile-cash-drop": {"en": "Cash Drop", "ar": "إيداع النقد"},
    "mobile-cod-ledger": {"en": "COD Ledger", "ar": "سجل الدفع عند الاستلام"},
    "mobile-wallet": {"en": "Wallet", "ar": "المحفظة"},
    "mobile-eor": {"en": "End of Route", "ar": "نهاية المسار"},
    "mobile-trip-nav": {"en": "Trip Nav", "ar": "ملاحة الرحلة"},
    "mobile-kyc-id": {"en": "ID Documents", "ar": "مستندات الهوية"},
    "mobile-kyc-vehicle": {"en": "Vehicle Registration", "ar": "تسجيل المركبة"},
    "mobile-kyc-vehicle-photos": {"en": "Vehicle Photos", "ar": "صور المركبة"},
    "mobile-cleaning": {"en": "Cleaning Check", "ar": "فحص النظافة"},
    "mobile-pre-shift": {"en": "Pre-Shift", "ar": "ما قبل الوردية"}
  }'::jsonb;
  v_setting RECORD;
  v_value JSONB;
  v_sections JSONB;
  v_section JSONB;
  v_items JSONB;
  v_label JSONB;
  v_changed BOOLEAN;
  i INT;
  j INT;
BEGIN
  -- Scoped mobile arrays can replace the global array during settings resolution.
  FOR v_setting IN
    SELECT s.id, s.scope_type, s.scope_id, sv.schema_version, sv.value
    FROM public.settings s
    JOIN public.settings_versions sv ON sv.id = s.settings_version_id
      AND sv.scope_hash = s.scope_hash
    WHERE s.category = 'ui_navigation'
      AND jsonb_typeof(sv.value #> '{apps,mobile,sections}') = 'array'
    ORDER BY s.id
    FOR UPDATE OF s, sv
  LOOP
    v_value := v_setting.value;
    v_sections := v_value #> '{apps,mobile,sections}';
    v_changed := FALSE;

    FOR i IN 0..jsonb_array_length(v_sections) - 1 LOOP
      v_section := v_sections -> i;
      IF jsonb_typeof(v_section) IS DISTINCT FROM 'object' THEN
        CONTINUE;
      END IF;

      v_label := v_labels -> (v_section ->> 'id');
      IF v_label IS NOT NULL AND v_section ->> 'label' = v_label ->> 'en'
         AND NOT v_section ? 'label_ar' THEN
        v_section := v_section || jsonb_build_object('label_ar', v_label -> 'ar');
        v_changed := TRUE;
      END IF;

      v_items := v_section -> 'items';
      IF jsonb_typeof(v_items) = 'array' THEN
        FOR j IN 0..jsonb_array_length(v_items) - 1 LOOP
          v_label := v_labels -> (v_items #>> ARRAY[j::text, 'id']);
          IF v_label IS NOT NULL
             AND jsonb_typeof(v_items -> j) = 'object'
             AND v_items #>> ARRAY[j::text, 'label'] = v_label ->> 'en'
             AND NOT (v_items -> j) ? 'label_ar' THEN
            v_items := jsonb_set(
              v_items, ARRAY[j::text],
              (v_items -> j) || jsonb_build_object('label_ar', v_label -> 'ar'),
              FALSE
            );
            v_changed := TRUE;
          END IF;
        END LOOP;
        v_section := jsonb_set(v_section, '{items}', v_items, FALSE);
      END IF;

      v_sections := jsonb_set(v_sections, ARRAY[i::text], v_section, FALSE);
    END LOOP;

    IF v_changed THEN
      PERFORM public.upsert_settings_value_v1(
        'ui_navigation', v_setting.scope_type, v_setting.scope_id,
        jsonb_set(v_value, '{apps,mobile,sections}', v_sections, FALSE),
        v_setting.schema_version,
        'Add Arabic labels to the FieldOps V2 navigation'
      );
    END IF;
  END LOOP;
END;
$migration$;

COMMIT;
