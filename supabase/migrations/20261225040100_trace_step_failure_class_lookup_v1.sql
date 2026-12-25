-- Console V2 webhook tester trace step failure-class lookup.
--
-- Canonical database backing for `trace_step_failure_class` so live Console V2
-- derives HTTP response codes solely from database lookup metadata
-- (`metadata.http_status`) instead of client-only seed data or step-name
-- substring guessing (Issue #628).

BEGIN;

SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';
SELECT pg_advisory_xact_lock(hashtext('20261225040100_trace_step_failure_class_lookup_v1'));

INSERT INTO public.lookup_definitions (
  category,
  description,
  owner_role,
  approval_policy,
  is_mutable,
  scope_type
)
VALUES (
  'trace_step_failure_class',
  'Webhook trace step failure-class taxonomy (parse_error/verify_error/mapping_error/validate_error/downstream_error). metadata.http_status maps each class to its HTTP status projection consumed by webhook-tester.',
  'engineering',
  'tier_1',
  false,
  'global'
)
ON CONFLICT (category) DO UPDATE
SET description = EXCLUDED.description,
    owner_role = EXCLUDED.owner_role,
    approval_policy = EXCLUDED.approval_policy,
    is_mutable = EXCLUDED.is_mutable,
    scope_type = EXCLUDED.scope_type,
    updated_at = now();

WITH definition AS (
  SELECT id
    FROM public.lookup_definitions
   WHERE category = 'trace_step_failure_class'
   LIMIT 1
),
rows(value, label, tone, sort_order, is_default, metadata) AS (
  VALUES
    ('parse_error',      'Parse error',      'warn',   10, false, '{"http_status":400}'::jsonb),
    ('verify_error',     'Verify error',     'warn',   20, false, '{"http_status":400}'::jsonb),
    ('mapping_error',    'Mapping error',    'warn',   30, false, '{"http_status":422}'::jsonb),
    ('validate_error',   'Validate error',   'warn',   40, false, '{"http_status":422}'::jsonb),
    ('downstream_error', 'Downstream error', 'danger', 50, false, '{"http_status":500}'::jsonb)
)
INSERT INTO public.lookup_values (
  lookup_definition_id,
  value,
  label,
  description,
  sort_order,
  is_default,
  status,
  metadata,
  effective_from,
  created_at,
  updated_at
)
SELECT
  definition.id,
  rows.value,
  rows.label,
  'Webhook trace step failure class: ' || rows.label,
  rows.sort_order,
  rows.is_default,
  'active',
  rows.metadata || jsonb_build_object('tone', rows.tone),
  now(),
  now(),
  now()
FROM definition
CROSS JOIN rows
ON CONFLICT (lookup_definition_id, value) DO UPDATE
SET label = EXCLUDED.label,
    description = EXCLUDED.description,
    sort_order = EXCLUDED.sort_order,
    is_default = EXCLUDED.is_default,
    status = 'active',
    metadata = EXCLUDED.metadata,
    effective_from = COALESCE(public.lookup_values.effective_from, EXCLUDED.effective_from),
    retired_at = NULL,
    updated_at = now();

COMMIT;
