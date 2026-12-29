-- Track 2 PR 2B / SYS-10: row-driven tenant health score policy.
-- The global row is the complete default. Tenant rows may deep-merge partial
-- dimension or threshold overrides through the existing settings ladder.
BEGIN;
SET search_path TO public, extensions, pg_temp;

INSERT INTO public.settings_category_registry (
  category, description, requires_schema, requires_global_default, side_effecting,
  safe_missing_behavior, allowed_scopes, request_capability
) VALUES (
  'tenant_health_score_policy',
  'Weighted tenant health dimensions, thresholds, and operator reason codes',
  TRUE, TRUE, FALSE, 'hard_fail', '["global","tenant"]'::jsonb, 'organizations.read'
)
ON CONFLICT (category) DO UPDATE SET
  description = EXCLUDED.description,
  requires_schema = EXCLUDED.requires_schema,
  requires_global_default = EXCLUDED.requires_global_default,
  safe_missing_behavior = EXCLUDED.safe_missing_behavior,
  allowed_scopes = EXCLUDED.allowed_scopes,
  request_capability = EXCLUDED.request_capability,
  updated_at = now();

INSERT INTO public.schema_registry (category, version, schema, description, examples, is_active)
VALUES (
  'tenant_health_score_policy', 1,
  jsonb_build_object(
    '$schema', 'http://json-schema.org/draft-07/schema#',
    'type', 'object',
    'additionalProperties', FALSE,
    'properties', jsonb_build_object(
      'dimensions', jsonb_build_object(
        'type', 'object',
        'propertyNames', jsonb_build_object('enum', jsonb_build_array('access','volume','failed_work','exceptions')),
        'additionalProperties', jsonb_build_object(
          'type', 'object',
          'additionalProperties', FALSE,
          'properties', jsonb_build_object(
            'enabled', jsonb_build_object('type', 'boolean'),
            'weight', jsonb_build_object('type', 'number', 'minimum', 0, 'maximum', 100),
            'reason_code', jsonb_build_object('type', 'string', 'minLength', 1, 'maxLength', 80),
            'ratio_min', jsonb_build_object('type', 'number', 'minimum', 0, 'maximum', 1),
            'count_limit', jsonb_build_object('type', 'number', 'minimum', 1, 'maximum', 1000000)
          )
        )
      ),
      'thresholds', jsonb_build_object(
        'type', 'object',
        'additionalProperties', FALSE,
        'properties', jsonb_build_object(
          'good_min', jsonb_build_object('type', 'number', 'minimum', 0, 'maximum', 100),
          'attention_min', jsonb_build_object('type', 'number', 'minimum', 0, 'maximum', 100)
        )
      )
    )
  ),
  'Tenant health score policy. Global rows are complete defaults and tenant rows are partial deep-merge overrides.',
  jsonb_build_array(jsonb_build_object(
    'dimensions', jsonb_build_object(
      'access', jsonb_build_object('enabled', true, 'weight', 60, 'reason_code', 'tenant_access_blocked'),
      'volume', jsonb_build_object('enabled', true, 'weight', 20, 'ratio_min', 0.5, 'reason_code', 'shipment_volume_drop'),
      'failed_work', jsonb_build_object('enabled', true, 'weight', 10, 'count_limit', 10, 'reason_code', 'failed_work_high'),
      'exceptions', jsonb_build_object('enabled', true, 'weight', 10, 'count_limit', 10, 'reason_code', 'open_exceptions_high')
    ),
    'thresholds', jsonb_build_object('good_min', 80, 'attention_min', 50)
  )),
  TRUE
)
ON CONFLICT (category, version) DO UPDATE SET
  schema = EXCLUDED.schema,
  description = EXCLUDED.description,
  examples = EXCLUDED.examples,
  is_active = EXCLUDED.is_active,
  updated_at = now();

CREATE OR REPLACE FUNCTION public.validate_tenant_health_score_policy_v1()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_dimensions jsonb;
  v_thresholds jsonb;
  v_item record;
  v_weight numeric;
BEGIN
  IF NEW.category <> 'tenant_health_score_policy' THEN RETURN NEW; END IF;
  IF jsonb_typeof(NEW.value) <> 'object' THEN
    RAISE EXCEPTION 'tenant_health_score_policy must be an object' USING ERRCODE = '23514';
  END IF;
  v_dimensions := NEW.value -> 'dimensions';
  v_thresholds := NEW.value -> 'thresholds';
  IF v_dimensions IS NOT NULL AND jsonb_typeof(v_dimensions) <> 'object' THEN
    RAISE EXCEPTION 'tenant_health_score_policy.dimensions must be an object' USING ERRCODE = '23514';
  END IF;
  IF v_thresholds IS NOT NULL AND jsonb_typeof(v_thresholds) <> 'object' THEN
    RAISE EXCEPTION 'tenant_health_score_policy.thresholds must be an object' USING ERRCODE = '23514';
  END IF;
  IF NEW.scope_type = 'global' AND (
    NOT (v_dimensions ?& ARRAY['access','volume','failed_work','exceptions']) OR
    NOT (v_thresholds ?& ARRAY['good_min','attention_min'])
  ) THEN
    RAISE EXCEPTION 'global tenant_health_score_policy must define all dimensions and thresholds' USING ERRCODE = '23514';
  END IF;
  FOR v_item IN SELECT key, value FROM jsonb_each(COALESCE(v_dimensions, '{}'::jsonb)) LOOP
    IF v_item.key NOT IN ('access','volume','failed_work','exceptions')
       OR jsonb_typeof(v_item.value) <> 'object'
       OR (NEW.scope_type = 'global' AND (NOT (v_item.value ? 'weight') OR NOT (v_item.value ? 'reason_code'))) THEN
      RAISE EXCEPTION 'invalid tenant health dimension: %', v_item.key USING ERRCODE = '23514';
    END IF;
    IF v_item.value ? 'weight' THEN
      v_weight := NULLIF(v_item.value ->> 'weight', '')::numeric;
      IF v_weight < 0 OR v_weight > 100 THEN
        RAISE EXCEPTION 'invalid tenant health dimension weight: %', v_item.key USING ERRCODE = '23514';
      END IF;
    END IF;
    IF v_item.value ? 'reason_code' AND btrim(v_item.value ->> 'reason_code') = '' THEN
      RAISE EXCEPTION 'invalid tenant health dimension reason code: %', v_item.key USING ERRCODE = '23514';
    END IF;
  END LOOP;
  IF v_thresholds ? 'good_min' AND v_thresholds ? 'attention_min'
     AND (v_thresholds ->> 'good_min')::numeric < (v_thresholds ->> 'attention_min')::numeric THEN
    RAISE EXCEPTION 'good_min must be greater than or equal to attention_min' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS tenant_health_score_policy_guard ON public.settings_versions;
CREATE TRIGGER tenant_health_score_policy_guard
BEFORE INSERT OR UPDATE ON public.settings_versions
FOR EACH ROW EXECUTE FUNCTION public.validate_tenant_health_score_policy_v1();

WITH defaults AS (
  SELECT jsonb_build_object(
    'dimensions', jsonb_build_object(
      'access', jsonb_build_object('enabled', true, 'weight', 60, 'reason_code', 'tenant_access_blocked'),
      'volume', jsonb_build_object('enabled', true, 'weight', 20, 'ratio_min', 0.5, 'reason_code', 'shipment_volume_drop'),
      'failed_work', jsonb_build_object('enabled', true, 'weight', 10, 'count_limit', 10, 'reason_code', 'failed_work_high'),
      'exceptions', jsonb_build_object('enabled', true, 'weight', 10, 'count_limit', 10, 'reason_code', 'open_exceptions_high')
    ),
    'thresholds', jsonb_build_object('good_min', 80, 'attention_min', 50)
  ) AS value
), inserted AS (
  INSERT INTO public.settings_versions (category, scope_type, scope_id, version, value, schema_version, change_reason, approved_at)
  SELECT 'tenant_health_score_policy', 'global', NULL::uuid, 1, value, 1, 'seed tenant health score defaults', now()
  FROM defaults
  WHERE NOT EXISTS (
    SELECT 1 FROM public.settings_versions
    WHERE category = 'tenant_health_score_policy' AND scope_type = 'global' AND scope_id IS NULL
  )
  RETURNING id, value
)
INSERT INTO public.settings (category, scope_type, scope_id, settings_version_id, cached_value, last_updated)
SELECT 'tenant_health_score_policy', 'global', NULL::uuid, id, value, now() FROM inserted
WHERE NOT EXISTS (
  SELECT 1 FROM public.settings
  WHERE category = 'tenant_health_score_policy' AND scope_type = 'global' AND scope_id IS NULL
);

COMMIT;
