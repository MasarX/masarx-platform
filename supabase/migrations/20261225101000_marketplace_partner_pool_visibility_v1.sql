-- A partner reads only its own place in a private pool, never who else was invited,
-- and does not read a private request it was not invited to. The two sides of an
-- offer, contract or invitation can read each other's display name.
BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE FUNCTION public.marketplace_visible_private_pool_v1(p_requester_organization_id uuid, p_private_pool jsonb)
RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
  SELECT CASE
    WHEN public.marketplace_org_match_v1(p_requester_organization_id) OR COALESCE(
        NULLIF(current_setting('request.jwt.claims', TRUE), '')::jsonb->>'role',
        current_setting('request.jwt.claim.role', TRUE)
      ) = 'service_role'
      THEN COALESCE(p_private_pool, '[]'::jsonb)
    WHEN public.marketplace_private_pool_contains_v1(p_private_pool, public.current_user_org_id())
      THEN jsonb_build_array(public.current_user_org_id())
    ELSE '[]'::jsonb
  END;
$function$;
REVOKE ALL ON FUNCTION public.marketplace_visible_private_pool_v1(uuid, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.marketplace_visible_private_pool_v1(uuid, jsonb) TO authenticated, service_role;

-- Names only for organizations the caller already works with.
CREATE FUNCTION public.marketplace_organization_names_v1(p_organization_ids uuid[])
RETURNS jsonb
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_org_id UUID := public.current_user_org_id();
  v_is_platform BOOLEAN := public.is_platform_user();
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'authenticated_user_required' USING ERRCODE = '42501';
  END IF;

  IF NOT (
    public.user_has_resource_capability_v1('marketplace_requests', 'read')
    OR public.user_has_resource_capability_v1('marketplace_contracts', 'read')
    OR public.user_has_resource_capability_v1('marketplace_offers', 'read')
  ) THEN
    RAISE EXCEPTION 'marketplace read capability required' USING ERRCODE = '42501';
  END IF;

  RETURN COALESCE((
    SELECT jsonb_object_agg(o.id, COALESCE(NULLIF(btrim(profile.display_name), ''), o.name))
      FROM public.organizations o
      LEFT JOIN LATERAL (
        SELECT p.display_name
          FROM public.marketplace_participant_profiles p
         WHERE p.organization_id = o.id
         ORDER BY p.created_at
         LIMIT 1
      ) profile ON TRUE
     WHERE o.id = ANY (p_organization_ids[1:200])
       AND (
         v_is_platform
         OR o.id = v_org_id
         OR EXISTS (
           SELECT 1
             FROM public.marketplace_contracts c
            WHERE (c.requester_organization_id = o.id AND c.supplier_organization_id = v_org_id)
               OR (c.supplier_organization_id = o.id AND c.requester_organization_id = v_org_id)
         )
         OR EXISTS (
           SELECT 1
             FROM public.marketplace_offers f
             JOIN public.marketplace_requests r ON r.id = f.request_id
            WHERE (r.requester_organization_id = o.id AND f.supplier_organization_id = v_org_id)
               OR (f.supplier_organization_id = o.id AND r.requester_organization_id = v_org_id)
         )
         OR EXISTS (
           SELECT 1
             FROM public.marketplace_requests r
            WHERE (
                r.requester_organization_id = o.id
                AND public.marketplace_private_pool_contains_v1(r.private_pool, v_org_id)
                AND public.marketplace_can_read_request_v1(r.id)
              )
              OR (
                r.requester_organization_id = v_org_id
                AND public.marketplace_private_pool_contains_v1(r.private_pool, o.id)
              )
         )
       )
  ), '{}'::jsonb);
END;
$function$;
REVOKE ALL ON FUNCTION public.marketplace_organization_names_v1(uuid[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.marketplace_organization_names_v1(uuid[]) TO authenticated, service_role;

CREATE FUNCTION api.marketplace_organization_names_v1(p_organization_ids uuid[])
RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$ SELECT public.marketplace_organization_names_v1($1); $function$;
REVOKE ALL ON FUNCTION api.marketplace_organization_names_v1(uuid[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION api.marketplace_organization_names_v1(uuid[]) TO authenticated, service_role;

-- The same rule as marketplace_can_read_request_v1(uuid), without a read of the request for every row.
-- The pool check of marketplace_private_pool_contains_v1 is written out here, so the server role that runs
-- the lists needs no new permission.
ALTER POLICY marketplace_requests_read_policy ON public.marketplace_requests USING (
  (SELECT public.user_has_resource_capability_v1('marketplace_requests', 'read'))
  AND public.marketplace_can_read_request_v1(requester_organization_id, status)
  AND (
    COALESCE(release_state, 'private_pool') <> 'private_pool'
    OR public.marketplace_org_match_v1(requester_organization_id)
    OR EXISTS (
      SELECT 1
        FROM jsonb_array_elements_text(
               CASE WHEN jsonb_typeof(private_pool) = 'array' THEN private_pool ELSE '[]'::jsonb END
             ) AS pool(value)
       WHERE lower(btrim(pool.value)) = (SELECT public.current_user_org_id())::text
    )
  )
);

CREATE OR REPLACE VIEW api.marketplace_requests
WITH (security_invoker = true) AS
SELECT
  id, created_at, updated_at, requester_organization_id, request_kind_key, status, release_state,
  title, summary, request_details,
  public.marketplace_visible_private_pool_v1(requester_organization_id, private_pool) AS private_pool,
  visibility_mode_key, pricing_mode_key, negotiation_mode_key, ownership_mode_key, settlement_mode_key,
  tracking_display_mode_key, materializer_key, published_at, expires_at, closed_at, awarded_offer_id,
  metadata, decision_metadata
FROM public.marketplace_requests;

CREATE OR REPLACE FUNCTION public.marketplace_request_workspace_v1(p_request_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_org_id UUID := public.current_user_org_id();
  v_is_platform BOOLEAN := public.is_platform_user();
  v_request public.marketplace_requests%ROWTYPE;
  v_offers JSONB;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'authenticated_user_required' USING ERRCODE = '42501';
  END IF;

  IF NOT public.user_has_resource_capability_v1('marketplace_requests', 'read') THEN
    RAISE EXCEPTION 'marketplace_requests.read capability required' USING ERRCODE = '42501';
  END IF;

  SELECT *
    INTO v_request
    FROM public.marketplace_requests r
   WHERE r.id = p_request_id
     AND (
       v_is_platform
       OR public.marketplace_can_read_request_v1(r.id)
     )
   LIMIT 1;

  IF v_request.id IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'request_not_found'));
  END IF;

  v_request.private_pool := public.marketplace_visible_private_pool_v1(
    v_request.requester_organization_id, v_request.private_pool
  );

  SELECT COALESCE(jsonb_agg(to_jsonb(o) ORDER BY o.submitted_at DESC, o.created_at DESC), '[]'::jsonb)
    INTO v_offers
    FROM public.marketplace_offers o
   WHERE o.request_id = v_request.id
     AND (
       v_is_platform
       OR v_request.requester_organization_id = v_org_id
       OR o.supplier_organization_id = v_org_id
     );

  RETURN jsonb_build_object(
    'ok', TRUE,
    'organization_names', public.marketplace_organization_names_v1(ARRAY(
      SELECT v_request.requester_organization_id
      UNION SELECT (offer->>'supplier_organization_id')::uuid FROM jsonb_array_elements(v_offers) AS offer
      UNION SELECT pool.value::uuid FROM jsonb_array_elements_text(v_request.private_pool) AS pool(value)
    )),
    'request', to_jsonb(v_request),
    'request_kind', (
      SELECT to_jsonb(rk)
        FROM public.marketplace_request_kinds rk
       WHERE rk.kind_key = v_request.request_kind_key
       LIMIT 1
    ),
    'offers', v_offers,
    'awards', COALESCE((
      SELECT jsonb_agg(to_jsonb(a) ORDER BY a.created_at DESC)
        FROM public.marketplace_awards a
       WHERE a.request_id = v_request.id
         AND (
           v_is_platform
           OR a.requester_organization_id = v_org_id
           OR a.supplier_organization_id = v_org_id
         )
    ), '[]'::jsonb),
    'contracts', COALESCE((
      SELECT jsonb_agg(to_jsonb(c) ORDER BY c.created_at DESC)
        FROM public.marketplace_contracts c
       WHERE c.request_id = v_request.id
         AND (
           v_is_platform
           OR c.requester_organization_id = v_org_id
           OR c.supplier_organization_id = v_org_id
         )
    ), '[]'::jsonb),
    'work_packages', COALESCE((
      SELECT jsonb_agg(to_jsonb(wp) ORDER BY wp.created_at DESC)
        FROM public.marketplace_work_packages wp
       WHERE wp.request_id = v_request.id
         AND (
           v_is_platform
           OR wp.requester_organization_id = v_org_id
           OR wp.supplier_organization_id = v_org_id
         )
    ), '[]'::jsonb),
    'disputes', COALESCE((
      SELECT jsonb_agg(to_jsonb(d) ORDER BY d.created_at DESC)
        FROM public.marketplace_disputes d
       WHERE d.request_id = v_request.id
         AND (
           v_is_platform
           OR d.opened_by_organization_id = v_org_id
           OR d.counterparty_organization_id = v_org_id
         )
    ), '[]'::jsonb),
    'private_pool_memberships', COALESCE((
      SELECT jsonb_agg(
               jsonb_build_object(
                 'request_id', v_request.id,
                 'supplier_organization_id', pool.value,
                 'requester_organization_id', v_request.requester_organization_id
               )
               ORDER BY pool.value
             )
        FROM jsonb_array_elements_text(v_request.private_pool) AS pool(value)
    ), '[]'::jsonb)
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.marketplace_contract_room_v1(p_contract_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_org_id UUID := public.current_user_org_id();
  v_is_platform BOOLEAN := public.is_platform_user();
  v_contract public.marketplace_contracts%ROWTYPE;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'authenticated_user_required' USING ERRCODE = '42501';
  END IF;

  IF NOT public.user_has_resource_capability_v1('marketplace_contracts', 'read') THEN
    RAISE EXCEPTION 'marketplace_contracts.read capability required' USING ERRCODE = '42501';
  END IF;

  SELECT *
    INTO v_contract
    FROM public.marketplace_contracts c
   WHERE c.id = p_contract_id
     AND (
       v_is_platform
       OR c.requester_organization_id = v_org_id
       OR c.supplier_organization_id = v_org_id
     )
   LIMIT 1;

  IF v_contract.id IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'contract_not_found'));
  END IF;

  RETURN jsonb_build_object(
    'ok', TRUE,
    'organization_names', public.marketplace_organization_names_v1(
      ARRAY[v_contract.requester_organization_id, v_contract.supplier_organization_id]
    ),
    'contract', to_jsonb(v_contract),
    'request', (
      SELECT to_jsonb(r) || jsonb_build_object(
        'private_pool', public.marketplace_visible_private_pool_v1(r.requester_organization_id, r.private_pool)
      )
        FROM public.marketplace_requests r
       WHERE r.id = v_contract.request_id
       LIMIT 1
    ),
    'award', (
      SELECT to_jsonb(a)
        FROM public.marketplace_awards a
       WHERE a.id = v_contract.award_id
       LIMIT 1
    ),
    'offer', (
      SELECT to_jsonb(o)
        FROM public.marketplace_offers o
       WHERE o.id = (
         SELECT a.offer_id
           FROM public.marketplace_awards a
          WHERE a.id = v_contract.award_id
          LIMIT 1
       )
       LIMIT 1
    ),
    'work_packages', COALESCE((
      SELECT jsonb_agg(to_jsonb(wp) ORDER BY wp.created_at DESC)
        FROM public.marketplace_work_packages wp
       WHERE wp.contract_id = v_contract.id
    ), '[]'::jsonb),
    'disputes', COALESCE((
      SELECT jsonb_agg(to_jsonb(d) ORDER BY d.created_at DESC)
        FROM public.marketplace_disputes d
       WHERE d.contract_id = v_contract.id
          OR d.work_package_id IN (
            SELECT wp.id
              FROM public.marketplace_work_packages wp
             WHERE wp.contract_id = v_contract.id
          )
    ), '[]'::jsonb),
    'settlements', COALESCE((
      SELECT jsonb_agg(to_jsonb(sb) ORDER BY sb.created_at DESC)
        FROM public.settlement_batches sb
       WHERE sb.scope_type = 'marketplace_contract'
         AND (
           sb.subject_id = v_contract.id
           OR sb.metadata->>'marketplace_contract_id' = v_contract.id::text
         )
         AND (
           v_is_platform
           OR sb.organization_id IN (v_contract.requester_organization_id, v_contract.supplier_organization_id)
         )
    ), '[]'::jsonb),
    'finance_events', COALESCE((
      SELECT jsonb_agg(to_jsonb(fe) ORDER BY fe.occurred_at DESC)
        FROM public.finance_events fe
       WHERE fe.subject_type = 'marketplace_contract'
         AND fe.subject_id = v_contract.id
         AND (
           v_is_platform
           OR fe.organization_id IN (v_contract.requester_organization_id, v_contract.supplier_organization_id)
         )
    ), '[]'::jsonb)
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.marketplace_dispute_workspace_v1(p_dispute_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_org_id UUID := public.current_user_org_id();
  v_is_platform BOOLEAN := public.is_platform_user();
  v_dispute public.marketplace_disputes%ROWTYPE;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'authenticated_user_required' USING ERRCODE = '42501';
  END IF;

  IF NOT public.user_has_resource_capability_v1('marketplace_disputes', 'read') THEN
    RAISE EXCEPTION 'marketplace_disputes.read capability required' USING ERRCODE = '42501';
  END IF;

  SELECT *
    INTO v_dispute
    FROM public.marketplace_disputes d
   WHERE d.id = p_dispute_id
     AND (
       v_is_platform
       OR d.opened_by_organization_id = v_org_id
       OR d.counterparty_organization_id = v_org_id
     )
   LIMIT 1;

  IF v_dispute.id IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'dispute_not_found'));
  END IF;

  RETURN jsonb_build_object(
    'ok', TRUE,
    'dispute', to_jsonb(v_dispute),
    'contract', (
      SELECT to_jsonb(c)
        FROM public.marketplace_contracts c
       WHERE c.id = v_dispute.contract_id
       LIMIT 1
    ),
    'work_package', (
      SELECT to_jsonb(wp)
        FROM public.marketplace_work_packages wp
       WHERE wp.id = v_dispute.work_package_id
       LIMIT 1
    ),
    'request', (
      SELECT to_jsonb(r) || jsonb_build_object(
        'private_pool', public.marketplace_visible_private_pool_v1(r.requester_organization_id, r.private_pool)
      )
        FROM public.marketplace_requests r
       WHERE r.id = v_dispute.request_id
       LIMIT 1
    )
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.marketplace_provider_workboard_v1(p_include_closed boolean DEFAULT false)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_org_id UUID := public.current_user_org_id();
  v_profile public.marketplace_participant_profiles%ROWTYPE;
BEGIN
  IF auth.uid() IS NULL OR v_org_id IS NULL THEN
    RAISE EXCEPTION 'authenticated_participant_required' USING ERRCODE = '42501';
  END IF;

  IF NOT public.user_has_resource_capability_v1('marketplace_offers', 'read') THEN
    RAISE EXCEPTION 'marketplace_offers.read capability required' USING ERRCODE = '42501';
  END IF;

  SELECT *
    INTO v_profile
    FROM public.marketplace_participant_profiles p
   WHERE p.organization_id = v_org_id
   ORDER BY p.created_at ASC
   LIMIT 1;

  IF v_profile.id IS NULL THEN
    RETURN jsonb_build_object(
      'ok', TRUE,
      'participant_profile', NULL,
      'visible_requests', '[]'::jsonb,
      'offers', '[]'::jsonb,
      'awards', '[]'::jsonb,
      'contracts', '[]'::jsonb,
      'work_packages', '[]'::jsonb,
      'availability_windows', '[]'::jsonb
    );
  END IF;

  RETURN jsonb_build_object(
    'ok', TRUE,
    'participant_profile', to_jsonb(v_profile),
    'visible_requests', COALESCE((
      SELECT jsonb_agg(to_jsonb(r) || jsonb_build_object(
        'private_pool', public.marketplace_visible_private_pool_v1(r.requester_organization_id, r.private_pool)
      ) ORDER BY r.published_at DESC NULLS LAST, r.created_at DESC)
        FROM public.marketplace_requests r
       WHERE public.marketplace_can_read_request_v1(r.id)
         AND (
           p_include_closed
           OR r.status NOT IN ('cancelled', 'expired', 'completed', 'settled')
         )
    ), '[]'::jsonb),
    'offers', COALESCE((
      SELECT jsonb_agg(to_jsonb(o) ORDER BY o.submitted_at DESC, o.created_at DESC)
        FROM public.marketplace_offers o
       WHERE o.supplier_organization_id = v_org_id
    ), '[]'::jsonb),
    'awards', COALESCE((
      SELECT jsonb_agg(to_jsonb(a) ORDER BY a.created_at DESC)
        FROM public.marketplace_awards a
       WHERE a.supplier_organization_id = v_org_id
    ), '[]'::jsonb),
    'contracts', COALESCE((
      SELECT jsonb_agg(to_jsonb(c) ORDER BY c.created_at DESC)
        FROM public.marketplace_contracts c
       WHERE c.supplier_organization_id = v_org_id
    ), '[]'::jsonb),
    'work_packages', COALESCE((
      SELECT jsonb_agg(to_jsonb(wp) ORDER BY wp.created_at DESC)
        FROM public.marketplace_work_packages wp
       WHERE wp.supplier_organization_id = v_org_id
    ), '[]'::jsonb),
    'availability_windows', COALESCE((
      SELECT jsonb_agg(to_jsonb(aw) ORDER BY aw.starts_at DESC)
        FROM public.marketplace_availability_windows aw
       WHERE aw.participant_profile_id = v_profile.id
    ), '[]'::jsonb)
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.marketplace_private_pools_workspace_v1(p_requester_organization_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_org_id UUID := public.current_user_org_id();
  v_is_platform BOOLEAN := public.is_platform_user();
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'authenticated_user_required' USING ERRCODE = '42501';
  END IF;

  IF NOT public.user_has_resource_capability_v1('marketplace_requests', 'read') THEN
    RAISE EXCEPTION 'marketplace_requests.read capability required' USING ERRCODE = '42501';
  END IF;

  RETURN jsonb_build_object(
    'ok', TRUE,
    'summary', jsonb_build_object(
      'request_count',
      COALESCE((
        SELECT count(DISTINCT r.id)
          FROM public.marketplace_requests r
         WHERE jsonb_array_length(COALESCE(r.private_pool, '[]'::jsonb)) > 0
           AND (
             p_requester_organization_id IS NULL
             OR r.requester_organization_id = p_requester_organization_id
           )
           AND (
             v_is_platform
             OR r.requester_organization_id = v_org_id
             OR (
               public.marketplace_can_read_request_v1(r.id)
               AND public.marketplace_private_pool_contains_v1(r.private_pool, v_org_id)
             )
           )
      ), 0),
      'membership_count',
      COALESCE((
        SELECT count(*)
          FROM public.marketplace_requests r
          JOIN LATERAL jsonb_array_elements_text(COALESCE(r.private_pool, '[]'::jsonb)) AS pool(value)
            ON TRUE
         WHERE jsonb_array_length(COALESCE(r.private_pool, '[]'::jsonb)) > 0
           AND (
             p_requester_organization_id IS NULL
             OR r.requester_organization_id = p_requester_organization_id
           )
           AND (
             v_is_platform
             OR r.requester_organization_id = v_org_id
             OR (
               public.marketplace_can_read_request_v1(r.id)
               AND lower(btrim(pool.value)) = v_org_id::text
             )
           )
      ), 0)
    ),
    'private_pools', COALESCE((
      SELECT jsonb_agg(
               jsonb_build_object(
                 'request_id', r.id,
                 'request_title', r.title,
                 'request_kind_key', r.request_kind_key,
                 'status', r.status,
                 'release_state', r.release_state,
                 'requester_organization_id', r.requester_organization_id,
                 'requester_organization_name', requester.name,
                 'supplier_organization_id', supplier.id,
                 'supplier_organization_name', supplier.name,
                 'created_at', r.created_at,
                 'updated_at', r.updated_at
               )
               ORDER BY r.updated_at DESC, r.created_at DESC, supplier.name NULLS LAST, supplier.id
             )
        FROM public.marketplace_requests r
        LEFT JOIN public.organizations requester
          ON requester.id = r.requester_organization_id
        JOIN LATERAL (
          SELECT value::uuid AS supplier_organization_id
            FROM jsonb_array_elements_text(COALESCE(r.private_pool, '[]'::jsonb))
        ) AS pool
          ON TRUE
        LEFT JOIN public.organizations supplier
          ON supplier.id = pool.supplier_organization_id
       WHERE jsonb_array_length(COALESCE(r.private_pool, '[]'::jsonb)) > 0
         AND (
           p_requester_organization_id IS NULL
           OR r.requester_organization_id = p_requester_organization_id
         )
         AND (
           v_is_platform
           OR r.requester_organization_id = v_org_id
           OR (
             public.marketplace_can_read_request_v1(r.id)
             AND pool.supplier_organization_id = v_org_id
           )
         )
    ), '[]'::jsonb)
  );
END;
$function$;

COMMIT;
