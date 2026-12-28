-- A request sent for an integration plugin must satisfy both domain allowlists: the outbound policy and the plugin policy.
-- Only a missing list, null or [] means "no restriction". Two lists without a common domain, or a list that is not
-- written correctly, give an entry that no host can match. A wildcard on one side keeps the hosts it covers on the other.
-- Requests that no plugin manages go through the same check with the outbound list alone.
-- Release compatible: the policy keeps its shape, so the api-caller of the previous release enforces it as it is.
BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE FUNCTION public.outbound_domain_allowlist_v1(p_base jsonb, p_plugin jsonb)
RETURNS jsonb
LANGUAGE sql
IMMUTABLE
SET search_path TO pg_catalog, pg_temp
AS $function$
  WITH items AS (
    -- A value that is not a list counts as a list with an invalid entry. "blank" is what JavaScript trims, so an entry
    -- cannot look filled here and blank to the api-caller.
    SELECT side, blank, jsonb_typeof(item) AS kind, btrim(item #>> '{}', blank) AS entry
      FROM (VALUES ('base', p_base), ('plugin', p_plugin)) AS lists(side, list)
     CROSS JOIN (VALUES (E' \t\n\r\f\x0B\u00A0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF')) AS b(blank)
     CROSS JOIN LATERAL jsonb_array_elements(CASE
       WHEN list IS NULL OR jsonb_typeof(list) = 'null' THEN '[]'::jsonb
       WHEN jsonb_typeof(list) = 'array' THEN list
       ELSE '[null]'::jsonb END) AS e(item)
  ), entries AS (
    SELECT DISTINCT side, lower(rtrim(entry, blank || '.')) AS name FROM items
  ), kept AS (
    -- Keep the narrower entry of each pair. "*.example.com" covers its subdomains, not example.com itself.
    SELECT DISTINCT narrow.name
      FROM entries narrow
     WHERE NOT EXISTS (SELECT 1 FROM entries other WHERE other.side <> narrow.side)
        OR EXISTS (
          SELECT 1
            FROM entries wide
           WHERE wide.side <> narrow.side
             AND (wide.name IN ('*', narrow.name)
               OR (left(wide.name, 2) = '*.' AND left(narrow.name, 1) <> '.'
                 AND right(narrow.name, length(wide.name) - 1) = substr(wide.name, 2)))
        )
  )
  SELECT CASE
    -- Only "*" itself allows every host. Other entries made of dots, stars and brackets name no domain.
    WHEN EXISTS (SELECT 1 FROM items WHERE kind <> 'string' OR (entry <> '*' AND btrim(entry, blank || '.*[]') = ''))
      THEN '["no domain is in both allowlists"]'::jsonb
    WHEN EXISTS (SELECT 1 FROM kept) THEN (SELECT jsonb_agg(name ORDER BY name) FROM kept)
    WHEN EXISTS (SELECT 1 FROM entries) THEN '["no domain is in both allowlists"]'::jsonb
    ELSE '[]'::jsonb
  END;
$function$;

REVOKE ALL ON FUNCTION public.outbound_domain_allowlist_v1(jsonb, jsonb)
  FROM PUBLIC, anon, authenticated, service_role, ui_rpc_executor;

COMMENT ON FUNCTION public.outbound_domain_allowlist_v1(jsonb, jsonb) IS
  'Domains allowed by both allowlists. Only null or [] does not restrict; an invalid list, or lists without a common domain, allow no host.';

CREATE OR REPLACE FUNCTION public.resolve_effective_outbound_egress_policy_v1(p_job_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_job public.outbound_calls%ROWTYPE;
  v_org_id UUID;
  v_context JSONB;
  v_base_row RECORD;
  v_base_policy JSONB;
  v_plugin JSONB;
  v_plugin_policy JSONB;
  v_effective JSONB;
  v_settings_resolution_id UUID;
BEGIN
  SELECT *
    INTO v_job
    FROM public.outbound_calls
   WHERE id = p_job_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'resolve_effective_outbound_egress_policy_v1: outbound_call % not found', p_job_id
      USING ERRCODE = '23503';
  END IF;

  v_org_id := public.resolve_organization_id_strict('outbound_call', p_job_id);
  v_context := jsonb_strip_nulls(COALESCE(v_job.context, '{}'::jsonb) || jsonb_build_object(
    'organization_id', v_org_id,
    'call_type', v_job.call_type
  ));

  SELECT *
    INTO v_base_row
    FROM public.resolve_settings_row_from_context('outbound_egress_policy', v_context)
    LIMIT 1;

  IF NOT FOUND OR v_base_row.value IS NULL THEN
    RAISE EXCEPTION 'outbound_egress_policy_missing'
      USING ERRCODE = '23514';
  END IF;

  v_base_policy := COALESCE(v_base_row.value->'policy', '{}'::jsonb);

  v_settings_resolution_id := public.log_settings_resolution(
    p_organization_id := v_org_id,
    p_category := 'outbound_egress_policy',
    p_winning_scope_type := v_base_row.scope_type,
    p_winning_scope_id := v_base_row.scope_id,
    p_winning_settings_id := v_base_row.settings_id,
    p_winning_settings_version_id := v_base_row.settings_version_id,
    p_winning_version := v_base_row.version,
    p_scope_path := COALESCE(v_base_row.scope_path, '[]'::jsonb),
    p_inputs := jsonb_strip_nulls(jsonb_build_object(
      'call_type', v_job.call_type,
      'target_type', v_job.target_type,
      'target_id', v_job.target_id
    )),
    p_merge_notes := NULL
  );

  BEGIN
    SELECT public.resolve_integration_plugin_egress_policy_for_job_v1(p_job_id)
      INTO v_plugin;
  EXCEPTION
    WHEN undefined_function THEN
      v_plugin := NULL;
  END;

  v_plugin_policy := COALESCE(v_plugin->'policy', '{}'::jsonb);
  v_effective := v_base_policy;

  IF COALESCE((v_plugin->>'enforce')::BOOLEAN, FALSE) THEN
    v_effective := jsonb_strip_nulls(v_effective || jsonb_build_object(
      'enforce_https_only', COALESCE((v_base_policy->>'enforce_https_only')::BOOLEAN, TRUE)
        OR COALESCE((v_plugin_policy->>'enforce_https_only')::BOOLEAN, FALSE),
      'block_private_networks', COALESCE((v_base_policy->>'block_private_networks')::BOOLEAN, TRUE)
        OR COALESCE((v_plugin_policy->>'block_private_networks')::BOOLEAN, FALSE),
      'follow_redirects', COALESCE((v_base_policy->>'follow_redirects')::BOOLEAN, FALSE)
        AND COALESCE((v_plugin_policy->>'follow_redirects')::BOOLEAN, FALSE),
      'max_payload_bytes', LEAST(
        COALESCE(NULLIF(v_base_policy->>'max_payload_bytes', '')::INT, 262144),
        COALESCE(NULLIF(v_plugin_policy->>'max_payload_bytes', '')::INT, 262144)
      ),
      'max_timeout_seconds', LEAST(
        COALESCE(NULLIF(v_base_policy->>'max_timeout_seconds', '')::INT, 60),
        COALESCE(NULLIF(v_plugin_policy->>'max_timeout_seconds', '')::INT, 60)
      ),
      'domain_denylist', public.jsonb_text_array_union_v1(v_base_policy->'domain_denylist', v_plugin_policy->'domain_denylist'),
      'http_allowed_hosts', public.jsonb_text_array_union_v1(v_base_policy->'http_allowed_hosts', v_plugin_policy->'http_allowed_hosts')
    ));
    v_effective := jsonb_set(v_effective, '{allowed_methods}', public.jsonb_text_array_intersection_v1(v_base_policy->'allowed_methods', v_plugin_policy->'allowed_methods'), TRUE);
    v_effective := jsonb_set(v_effective, '{header_allowlist}', public.jsonb_text_array_intersection_v1(v_base_policy->'header_allowlist', v_plugin_policy->'header_allowlist'), TRUE);
  END IF;
  v_effective := jsonb_set(v_effective, '{domain_allowlist}', public.outbound_domain_allowlist_v1(
    v_base_policy->'domain_allowlist',
    CASE WHEN COALESCE((v_plugin->>'enforce')::BOOLEAN, FALSE) THEN v_plugin_policy->'domain_allowlist' END
  ), TRUE);

  RETURN jsonb_strip_nulls(jsonb_build_object(
    'enforce', TRUE,
    'managed_by', COALESCE(v_plugin->>'managed_by', v_job.context->>'managed_by'),
    'organization_id', v_org_id,
    'settings_resolution_id', v_settings_resolution_id,
    'policy', v_effective
  ));
END;
$function$;

REVOKE ALL ON FUNCTION public.resolve_effective_outbound_egress_policy_v1(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_effective_outbound_egress_policy_v1(uuid) TO service_role, edge_api_caller_role;

COMMIT;
