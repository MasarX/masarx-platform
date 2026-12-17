-- The geocoding seed (202601030100) predates provider health enforcement.
-- Preserve unobserved health without treating a provider as healthy or down.
BEGIN;

INSERT INTO public.lookup_values (lookup_definition_id, value, label, description, sort_order)
SELECT id, 'unknown', 'Unknown', 'Health has not yet been observed.', 40
FROM public.lookup_definitions
WHERE category = 'component_health_status'
ON CONFLICT (lookup_definition_id, value) DO NOTHING;

COMMIT;
