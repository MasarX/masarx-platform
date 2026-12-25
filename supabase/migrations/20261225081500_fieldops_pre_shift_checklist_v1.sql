-- Record the vehicle and safety checks a driver ticks before a shift.
--
-- The checks come from mobile_pre_shift_gate_policy.checklist_items (an array of
-- {id, label, label_ar, sub, sub_ar}). pass_fieldops_pre_shift_gate_v2 clears the
-- gate only when every configured check is ticked, and stores the ticked ids with
-- the policy items they answered. An empty or missing list asks for nothing.
--
-- Rollback safety: v1 keeps its signature and behavior for the previous app
-- release. Passes it writes leave the new columns NULL ("not asked").

BEGIN;
SET LOCAL lock_timeout = '30s';
SET LOCAL search_path TO public, extensions, pg_temp;

ALTER TABLE public.fieldops_v2_pre_shift_passes
  ADD COLUMN IF NOT EXISTS checked_item_ids TEXT[],
  ADD COLUMN IF NOT EXISTS checklist_items JSONB,
  ADD COLUMN IF NOT EXISTS health_attested BOOLEAN;

COMMENT ON COLUMN public.fieldops_v2_pre_shift_passes.checked_item_ids IS
  'Checklist ids the driver ticked, sorted. NULL when the pass came from v1, which did not ask.';
COMMENT ON COLUMN public.fieldops_v2_pre_shift_passes.checklist_items IS
  'The mobile_pre_shift_gate_policy.checklist_items in force when the driver answered.';
COMMENT ON COLUMN public.fieldops_v2_pre_shift_passes.health_attested IS
  'The driver''s own fit-to-drive answer. NULL when the policy did not ask for one or the pass came from v1.';

CREATE FUNCTION public.pass_fieldops_pre_shift_gate_v2(
  p_shift_id TEXT,
  p_health_ok BOOLEAN,
  p_checked_item_ids TEXT[],
  p_idempotency_key UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $$
DECLARE
  v_user_id UUID := auth.uid();
  v_org UUID := public.current_user_org_id();
  v_policy JSONB;
  v_items JSONB;
  v_item_ids TEXT[];
  v_checked TEXT[];
  v_result JSONB;
  v_pass public.fieldops_v2_pre_shift_passes%ROWTYPE;
BEGIN
  IF v_user_id IS NULL OR v_org IS NULL THEN
    RAISE EXCEPTION 'pass_fieldops_pre_shift_gate_v2 requires an authenticated organization user'
      USING ERRCODE = '42501';
  END IF;

  v_policy := COALESCE(
    public.resolve_settings('mobile_pre_shift_gate_policy', 'tenant', v_org),
    public.resolve_settings('mobile_pre_shift_gate_policy', 'global', NULL),
    '{}'::jsonb
  );

  -- v1 owns the tenant, permission, shift ownership, readiness and idempotency
  -- checks. It runs first; any error below rolls its write back.
  v_result := public.pass_fieldops_pre_shift_gate_v1(
    p_shift_id,
    CASE
      WHEN p_health_ok IS NULL AND v_policy->'health_attestation' = 'false'::jsonb THEN TRUE
      ELSE p_health_ok
    END,
    p_idempotency_key
  );

  SELECT COALESCE(jsonb_agg(item.value ORDER BY item.ordinality), '[]'::jsonb),
         COALESCE(array_agg(btrim(item.value->>'id')), ARRAY[]::TEXT[])
    INTO v_items, v_item_ids
    FROM jsonb_array_elements(
           CASE jsonb_typeof(v_policy->'checklist_items')
             WHEN 'array' THEN v_policy->'checklist_items'
             ELSE '[]'::jsonb
           END
         ) WITH ORDINALITY AS item(value, ordinality)
   WHERE jsonb_typeof(item.value) = 'object'
     AND btrim(COALESCE(item.value->>'id', '')) <> ''
     AND btrim(COALESCE(item.value->>'label', '')) <> '';

  SELECT COALESCE(array_agg(DISTINCT btrim(checked.id) ORDER BY btrim(checked.id)), ARRAY[]::TEXT[])
    INTO v_checked
    FROM unnest(COALESCE(p_checked_item_ids, ARRAY[]::TEXT[])) AS checked(id)
   WHERE btrim(COALESCE(checked.id, '')) <> '';

  IF v_result->>'state' = 'replayed' THEN
    SELECT p.*
      INTO v_pass
      FROM public.fieldops_v2_pre_shift_passes p
     WHERE p.organization_id = v_org
       AND p.user_id = v_user_id
       AND p.decision_log_id = (v_result->>'decision_log_id')::uuid;

    IF NOT FOUND
       OR v_pass.checked_item_ids IS DISTINCT FROM v_checked
       OR v_pass.health_attested IS DISTINCT FROM p_health_ok THEN
      RAISE EXCEPTION 'pass_fieldops_pre_shift_gate_v2 idempotency_key conflict'
        USING ERRCODE = '23505';
    END IF;

    RETURN v_result || jsonb_build_object(
      'pass_id', v_pass.id,
      'health_ok', v_pass.health_ok,
      'checked_item_ids', to_jsonb(v_pass.checked_item_ids)
    );
  END IF;

  IF NOT (v_checked <@ v_item_ids) THEN
    RAISE EXCEPTION 'pass_fieldops_pre_shift_gate_v2 received a check that the policy does not list'
      USING ERRCODE = '22023';
  END IF;

  -- A driver who is not fit to drive is recorded as blocked, whatever is ticked.
  IF p_health_ok IS DISTINCT FROM FALSE AND NOT (v_item_ids <@ v_checked) THEN
    RAISE EXCEPTION 'pass_fieldops_pre_shift_gate_v2 requires every configured vehicle and safety check'
      USING ERRCODE = '22023';
  END IF;

  UPDATE public.fieldops_v2_pre_shift_passes p
     SET checked_item_ids = v_checked,
         checklist_items = v_items,
         health_attested = p_health_ok
   WHERE p.id = (v_result->>'pass_id')::uuid
     AND p.organization_id = v_org
     AND p.user_id = v_user_id
  RETURNING p.* INTO STRICT v_pass;

  RETURN v_result || jsonb_build_object('checked_item_ids', to_jsonb(v_pass.checked_item_ids));
END;
$$;

COMMENT ON FUNCTION public.pass_fieldops_pre_shift_gate_v2(TEXT, BOOLEAN, TEXT[], UUID) IS
  'Mobile V2 pre-shift gate write with the vehicle and safety checklist. Delegates access, readiness and idempotency checks to v1, requires every policy checklist item unless the driver reports unfit, and stores the ticked ids with the policy items. p_health_ok may be NULL only when the policy does not ask for the attestation.';

REVOKE ALL ON FUNCTION public.pass_fieldops_pre_shift_gate_v2(TEXT, BOOLEAN, TEXT[], UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pass_fieldops_pre_shift_gate_v2(TEXT, BOOLEAN, TEXT[], UUID) TO authenticated, service_role;

CREATE FUNCTION api.pass_fieldops_pre_shift_gate_v2(
  p_shift_id TEXT,
  p_health_ok BOOLEAN,
  p_checked_item_ids TEXT[],
  p_idempotency_key UUID
)
RETURNS JSONB
LANGUAGE sql
SECURITY INVOKER
SET search_path TO public, extensions, pg_temp
AS $$
  SELECT public.pass_fieldops_pre_shift_gate_v2(p_shift_id, p_health_ok, p_checked_item_ids, p_idempotency_key);
$$;

REVOKE ALL ON FUNCTION api.pass_fieldops_pre_shift_gate_v2(TEXT, BOOLEAN, TEXT[], UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION api.pass_fieldops_pre_shift_gate_v2(TEXT, BOOLEAN, TEXT[], UUID) TO authenticated, service_role;

-- New settings versions: the default checks where none are configured, and Arabic
-- text beside the default cleaning items (matched by id and unchanged label).
DO $seed$
DECLARE
  v_row RECORD;
  v_value JSONB;
  v_checklist CONSTANT JSONB := $json$[
    {"id": "fuel", "label": "Fuel above a quarter tank", "label_ar": "الوقود فوق ربع الخزان", "sub": "Or refuel first", "sub_ar": "أو عبّئ الوقود أولاً"},
    {"id": "tires_lights", "label": "Tires and lights OK", "label_ar": "الإطارات والأنوار سليمة", "sub": "Quick walk-around", "sub_ar": "جولة سريعة حول المركبة"},
    {"id": "phone", "label": "Phone above 70%", "label_ar": "شحن الهاتف فوق 70%", "sub": "Use the holder and cable", "sub_ar": "استخدم الحامل والكابل"},
    {"id": "id_license", "label": "Iqama and license with you", "label_ar": "الإقامة والرخصة معك", "sub": "Needed for high-value stops", "sub_ar": "مطلوبة للشحنات عالية القيمة"},
    {"id": "cash_float", "label": "Cash float counted", "label_ar": "تم عدّ العهدة النقدية", "sub": "Matches what the hub gave you", "sub_ar": "مطابقة لما سلّمك المركز"}
  ]$json$;
  v_cleaning_ar CONSTANT JSONB := $json${
    "cabin": {"label": "Cabin wiped & vacuumed", "label_ar": "المقصورة نظيفة ومكنوسة", "sub_ar": "اللوحة والمقاعد والفرش"},
    "cargo": {"label": "Cargo bay swept & sanitised", "label_ar": "صندوق الحمولة نظيف ومعقّم", "sub_ar": "خصوصاً بعد المبرّدات أو الأغذية"},
    "glass": {"label": "Windscreen + mirrors clear", "label_ar": "الزجاج والمرايا نظيفة", "sub_ar": "من الداخل والخارج"},
    "odour": {"label": "No odour or food waste", "label_ar": "لا روائح أو بقايا طعام", "sub_ar": "مهم لمحطات الصيدليات والمتاجر"},
    "plate": {"label": "Plate visible - no mud", "label_ar": "اللوحة واضحة دون طين", "sub_ar": "كاميرات البوابات لا تقرأ اللوحة المتسخة"}
  }$json$;
BEGIN
  FOR v_row IN
    SELECT s.scope_type, s.scope_id, sv.value, sv.schema_version
      FROM public.settings s
      JOIN public.settings_versions sv ON sv.id = s.settings_version_id
     WHERE s.category = 'mobile_pre_shift_gate_policy'
  LOOP
    v_value := v_row.value;
    IF NOT v_value ? 'checklist_items' THEN
      v_value := v_value || jsonb_build_object('checklist_items', v_checklist);
    END IF;
    IF jsonb_typeof(v_value->'cleaning_items') = 'array' THEN
      v_value := jsonb_set(v_value, '{cleaning_items}', (
        SELECT COALESCE(jsonb_agg(
                 CASE
                   WHEN jsonb_typeof(item.value) = 'object'
                    AND NOT item.value ? 'label_ar'
                    AND item.value->>'label' = v_cleaning_ar->(item.value->>'id')->>'label'
                   THEN item.value || ((v_cleaning_ar->(item.value->>'id')) - 'label')
                   ELSE item.value
                 END ORDER BY item.ordinality), '[]'::jsonb)
          FROM jsonb_array_elements(v_value->'cleaning_items') WITH ORDINALITY AS item(value, ordinality)
      ));
    END IF;
    IF v_value IS DISTINCT FROM v_row.value THEN
      PERFORM public.upsert_settings_value_v1(
        'mobile_pre_shift_gate_policy', v_row.scope_type, v_row.scope_id, v_value,
        'migration:20261225081500_fieldops_pre_shift_checklist_v1.sql',
        COALESCE(v_row.schema_version, 1),
        'Add the vehicle and safety checklist and Arabic cleaning labels'
      );
    END IF;
  END LOOP;
END;
$seed$;

COMMIT;
