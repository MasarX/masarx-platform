BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SELECT plan(3);

SELECT is_empty(
  $$SELECT category FROM public.lookup_definitions
    WHERE category IN ('address_component', 'address_type', 'incident_type')$$,
  'fresh replay retires all three unused lookup categories'
);

INSERT INTO public.lookup_definitions (category)
VALUES ('address_component'), ('address_type'), ('incident_type');

-- Archived values must also block retirement.
INSERT INTO public.lookup_values (lookup_definition_id, value, label, status)
SELECT id, 'retirement_guard_fixture', 'Retirement guard fixture', 'archived'
FROM public.lookup_definitions
WHERE category = 'incident_type';

\ir ../../migrations/20261210091707_retire_unused_lookup_categories.sql

SELECT results_eq(
  $$SELECT category FROM public.lookup_definitions
    WHERE category IN ('address_component', 'address_type', 'incident_type')$$,
  $$VALUES ('incident_type'::text)$$,
  'reapplying retirement keeps the populated category and removes the empty ones'
);

SELECT results_eq(
  $$SELECT lv.value, lv.status
    FROM public.lookup_values lv
    JOIN public.lookup_definitions ld ON ld.id = lv.lookup_definition_id
    WHERE ld.category = 'incident_type'$$,
  $$VALUES ('retirement_guard_fixture'::text, 'archived'::text)$$,
  'retirement preserves the archived value'
);

SELECT finish();
ROLLBACK;
