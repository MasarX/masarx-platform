-- Track 2 PR 2B / SYS-10: row-driven tenant health score policy.
-- The global row is the complete default. Tenant rows may deep-merge partial
-- dimension or threshold overrides through the existing settings ladder.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '10s';

INSERT INTO public.settings_category_registry (
  category, description, requires_schema, requires_global_default, side_effecting,
  safe_missing_behavior, allowed_scopes, request_capability
) VALUES (
  'tenant_health_score_policy',
  'Weighted tenant health dimensions, thresholds, and operator reason codes',
  TRUE, TRUE, FALSE, 'hard_fail', '["global","tenant"]'::jsonb, 'organizations.write'
)
ON CONFLICT (category) DO UPDATE SET
  description = EXCLUDED.description,
  requires_schema = EXCLUDED.requires_schema,
  side_effecting = EXCLUDED.side_effecting,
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
      -- Snapshot the existing threshold once. Only health settings drive subsequent reads.
      'failed_work', jsonb_build_object('enabled', true, 'weight', 20, 'reason_code', 'failed_work_high',
        'count_limit', public.tenant_lifecycle_policy_v1('attention_failed_work_7d')),
      'exceptions', jsonb_build_object('enabled', true, 'weight', 10, 'count_limit', 10, 'reason_code', 'open_exceptions_high')
    ),
    -- Either a volume drop or the failed-work limit alone scores round(9000/110) = 82.
    'thresholds', jsonb_build_object('good_min', 83, 'attention_min', 50)
  )),
  TRUE
)
ON CONFLICT (category, version) DO UPDATE SET
  schema = EXCLUDED.schema,
  description = EXCLUDED.description,
  examples = EXCLUDED.examples,
  is_active = EXCLUDED.is_active;

CREATE OR REPLACE FUNCTION public.validate_tenant_health_score_policy_v1()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO pg_catalog, public, pg_temp
AS $function$
DECLARE
  candidate jsonb;
  rules jsonb;
  defaults jsonb;
  dimension record;
  field record;
  spec jsonb;
  effective jsonb;
BEGIN
  IF TG_ARGV[0] = 'value' THEN
    candidate := NEW.value;
  ELSE
    candidate := NEW.cached_value;
  END IF;
  IF NEW.scope_type NOT IN ('global', 'tenant')
     OR jsonb_typeof(candidate) IS DISTINCT FROM 'object'
     OR candidate - ARRAY['dimensions','thresholds'] <> '{}'
     OR (candidate ? 'dimensions' AND jsonb_typeof(candidate->'dimensions') <> 'object')
     OR (candidate ? 'thresholds' AND jsonb_typeof(candidate->'thresholds') <> 'object') THEN
    RAISE EXCEPTION 'invalid tenant health policy structure' USING ERRCODE = '23514';
  END IF;

  SELECT schema->'properties' INTO STRICT rules FROM public.schema_registry
  WHERE category = NEW.category AND version = 1 AND is_active;
  FOR dimension IN SELECT * FROM jsonb_each(candidate->'dimensions') LOOP
    IF NOT (rules #> '{dimensions,propertyNames,enum}' ? dimension.key)
       OR jsonb_typeof(dimension.value) <> 'object' THEN
      RAISE EXCEPTION 'invalid health dimension: %', dimension.key USING ERRCODE = '23514';
    END IF;
  END LOOP;

  -- Validate the partial document before merging. Unknown fields and JSON nulls
  -- must never replace a typed default or be interpreted as merge directives.
  FOR field IN
    SELECT d.key AS section, f.key, f.value, rules #> '{dimensions,additionalProperties,properties}' AS properties
    FROM jsonb_each(candidate->'dimensions') d CROSS JOIN LATERAL jsonb_each(d.value) f
    UNION ALL
    SELECT 'thresholds', f.key, f.value, rules #> '{thresholds,properties}'
    FROM jsonb_each(candidate->'thresholds') f
  LOOP
    spec := field.properties -> field.key;
    IF spec IS NULL OR jsonb_typeof(field.value) IS DISTINCT FROM spec->>'type'
       OR (spec->>'type' = 'number' AND field.value NOT BETWEEN spec->'minimum' AND spec->'maximum')
       OR (spec->>'type' = 'string' AND (
         field.value #>> '{}' !~ '[^[:space:]]' OR length(field.value #>> '{}') > (spec->>'maxLength')::int
       )) THEN
      RAISE EXCEPTION 'invalid health policy %.%', field.section, field.key USING ERRCODE = '23514';
    END IF;
  END LOOP;

  -- Tenant writes can proceed in parallel, but not across a change of defaults.
  IF NEW.scope_type = 'global' THEN
    PERFORM pg_advisory_xact_lock(hashtextextended(NEW.category, 0));
    defaults := candidate;
    IF (defaults->'thresholds' ?& ARRAY['good_min','attention_min']) IS NOT TRUE
       OR (defaults #> '{dimensions,volume}' ? 'ratio_min') IS NOT TRUE
       OR (defaults #> '{dimensions,failed_work}' ? 'count_limit') IS NOT TRUE
       OR (defaults #> '{dimensions,exceptions}' ? 'count_limit') IS NOT TRUE
       OR EXISTS (
         SELECT FROM jsonb_array_elements_text(rules #> '{dimensions,propertyNames,enum}') AS d(key)
         WHERE (defaults->'dimensions'->d.key ?& ARRAY['enabled','weight','reason_code']) IS NOT TRUE
       ) THEN
      RAISE EXCEPTION 'incomplete global tenant health policy' USING ERRCODE = '23514';
    END IF;
  ELSE
    PERFORM pg_advisory_xact_lock_shared(hashtextextended(NEW.category, 0));
    SELECT cached_value INTO STRICT defaults FROM public.settings
    WHERE category = NEW.category AND scope_type = 'global' AND scope_id IS NULL;
  END IF;

  -- Recheck every active override when the default changes, including at
  -- activation of a version that may have been proposed against older defaults.
  FOR effective IN
    SELECT CASE WHEN NEW.scope_type = 'global' THEN defaults ELSE public.deep_merge_jsonb(defaults, candidate) END
    UNION ALL
    SELECT public.deep_merge_jsonb(defaults, s.cached_value)
    FROM public.settings s
    WHERE NEW.scope_type = 'global' AND s.category = NEW.category AND s.scope_type = 'tenant'
  LOOP
    IF (effective #> '{thresholds,good_min}' >= effective #> '{thresholds,attention_min}') IS NOT TRUE THEN
      RAISE EXCEPTION 'good_min must be at least attention_min' USING ERRCODE = '23514';
    END IF;
    IF NOT EXISTS (
      SELECT FROM jsonb_each(effective->'dimensions') d
      WHERE d.value->'enabled' = 'true' AND d.value->'weight' > '0'::jsonb
    ) THEN
      RAISE EXCEPTION 'tenant health requires a positive enabled weight' USING ERRCODE = '23514';
    END IF;
  END LOOP;
  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.validate_tenant_health_score_policy_v1() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.validate_tenant_health_score_policy_v1() TO postgres;

CREATE OR REPLACE TRIGGER tenant_health_score_policy_guard
BEFORE INSERT OR UPDATE OF category, scope_type, scope_id, value ON public.settings_versions
FOR EACH ROW WHEN (NEW.category = 'tenant_health_score_policy')
EXECUTE FUNCTION public.validate_tenant_health_score_policy_v1('value');

CREATE OR REPLACE TRIGGER tenant_health_score_current_guard
BEFORE INSERT OR UPDATE OF category, scope_type, scope_id, cached_value ON public.settings
FOR EACH ROW WHEN (NEW.category = 'tenant_health_score_policy')
EXECUTE FUNCTION public.validate_tenant_health_score_policy_v1('cached_value');

-- Use the registered example as the initial policy only on first install.
SELECT public.upsert_settings_value_v1(sr.category, 'global', NULL, sr.examples->0,
  'migration:20261230112102_tenant_health_score_policy_v1.sql', sr.version, 'Seed tenant health score defaults')
FROM public.schema_registry sr
WHERE sr.category = 'tenant_health_score_policy' AND sr.version = 1
  AND NOT EXISTS (
    SELECT FROM public.settings s
    WHERE s.category = sr.category AND s.scope_type = 'global' AND s.scope_id IS NULL
  );

COMMIT;
