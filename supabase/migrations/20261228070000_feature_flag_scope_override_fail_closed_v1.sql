-- A matching feature-flag scope override with an invalid enabled value must
-- deny that scope instead of falling back to the flag's global rollout.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;

CREATE OR REPLACE FUNCTION public.feature_flag_matches_v1(
  p_flag public.feature_flags, p_org uuid, p_client uuid, p_sender uuid, p_user uuid
)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path TO public, extensions, pg_temp
AS $function$
  WITH override AS (
    SELECT COALESCE(s->'enabled' = 'true'::jsonb, false) AS enabled,
           COALESCE((s->>'rollout_pct')::numeric, 0) AS pct
      FROM jsonb_array_elements(
        CASE WHEN jsonb_typeof(p_flag.conditions->'scopes') = 'array' THEN p_flag.conditions->'scopes' ELSE '[]'::jsonb END
      ) s
     WHERE (s->>'scope_type' = 'sender' AND s->>'scope_id' = p_sender::text)
        OR (s->>'scope_type' = 'client' AND s->>'scope_id' = p_client::text)
        OR (s->>'scope_type' = 'tenant' AND s->>'scope_id' = p_org::text)
     ORDER BY array_position(ARRAY['sender', 'client', 'tenant'], s->>'scope_type')
     LIMIT 1
  ), bucket AS (
    SELECT ('x' || substr(md5(p_flag.name || ':' || COALESCE(p_org::text, '')), 1, 7))::bit(28)::int % 100 AS org,
           ('x' || substr(md5(p_flag.name || ':' || COALESCE(p_user::text, '')), 1, 7))::bit(28)::int % 100 AS person
  )
  SELECT COALESCE(p_flag.enabled, false)
    AND CASE p_flag.scope_type
      WHEN 'global' THEN true
      WHEN 'tenant' THEN p_flag.scope_id = p_org
      WHEN 'client' THEN p_flag.scope_id = p_client
      WHEN 'sender' THEN p_flag.scope_id = p_sender
      ELSE false
    END IS TRUE
    AND COALESCE(
      -- A matching override is authoritative. Invalid or missing enabled is off.
      (SELECT o.enabled AND CASE WHEN p_user IS NULL THEN o.pct >= 100 ELSE b.person < o.pct END
         FROM override o CROSS JOIN bucket b),
      (SELECT CASE WHEN p_org IS NULL THEN p_flag.rollout_percentage >= 100 ELSE b.org < p_flag.rollout_percentage END
         FROM bucket b)
    );
$function$;

COMMENT ON FUNCTION public.feature_flag_matches_v1(public.feature_flags, uuid, uuid, uuid, uuid) IS
  'Evaluates a feature flag with fail-closed scope overrides. A matching override with a missing or invalid enabled value is off.';

COMMIT;
