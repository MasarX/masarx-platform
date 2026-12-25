-- Within one organization, a client or sender account reaches only its own rows and settings. Until now several label,
-- geocode and settings reads compared the organization alone, so a client could read or change another client's data
-- and a sender could read another sender's.
--
-- Organization and platform accounts keep the access they have. A client also reaches its senders. A sender also
-- reaches its parent client's settings and templates, because it inherits them. No column, signature or return shape
-- changes, and no existing grant changes, so the prior release keeps working.
BEGIN;
SET LOCAL lock_timeout = '10s';

-- Settings lookups. Every scope a client or sender names must be its own, or one it inherits from.
CREATE OR REPLACE FUNCTION public.settings_policy_assert_context_scope_v1(p_category text, p_context jsonb, p_scope_path jsonb DEFAULT NULL::jsonb, p_bound_org uuid DEFAULT NULL::uuid)
 RETURNS void
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_context JSONB := COALESCE(p_context, '{}'::jsonb);
  v_map_context BOOLEAN := p_category = 'map_policy' AND p_scope_path IS NULL;
  v_claims JSONB := COALESCE(auth.jwt(), '{}'::jsonb);
  v_subject TEXT := COALESCE(NULLIF(current_setting('request.jwt.claim.sub', TRUE), ''),
                             NULLIF(v_claims ->> 'sub', ''));
  v_claim_role TEXT := COALESCE(NULLIF(v_claims ->> 'role', ''),
                                NULLIF(current_setting('request.jwt.claim.role', TRUE), ''));
  v_sql_role TEXT := COALESCE(NULLIF(current_setting('role', TRUE), 'none'), session_user);
  v_has_jwt BOOLEAN := v_claim_role IS NOT NULL OR v_subject IS NOT NULL OR v_claims <> '{}'::jsonb;
  v_role TEXT := CASE WHEN v_has_jwt THEN v_claim_role ELSE v_sql_role END;
  v_has_uuid_subject BOOLEAN := public.mapping_studio_try_uuid_v1(v_subject) IS NOT NULL
    AND (v_claims ->> 'sub' IS NULL OR public.mapping_studio_try_uuid_v1(v_claims ->> 'sub') IS NOT NULL);
  v_has_privileged_scope BOOLEAN := FALSE;
  v_target_org UUID;
  v_scope_org UUID;
  v_allowed_org UUID;
  v_resource_rel REGCLASS;
  v_scope RECORD;
  v_caller_scope_type TEXT;
  v_caller_scope_id UUID;
  v_caller_client_id UUID;
  v_check_caller BOOLEAN := FALSE;
BEGIN
  IF jsonb_typeof(v_context) IS DISTINCT FROM 'object' THEN
    IF v_map_context THEN
      RAISE EXCEPTION 'map_policy context must be a JSON object' USING ERRCODE = '22023';
    END IF;
    v_context := '{}'::jsonb;
  END IF;

  -- A request retains its SQL role inside a definer. Edge lookups are limited to their workflow categories.
  v_has_privileged_scope := COALESCE(v_role = 'service_role', FALSE);
  IF v_role = v_sql_role THEN
    IF p_scope_path IS NOT NULL THEN
      v_has_privileged_scope := v_has_privileged_scope OR COALESCE(
        (v_role IN ('edge_api_gateway_role', 'edge_webhook_role', 'edge_api_caller_role', 'edge_label_renderer_role')
          AND p_category IN ('workflow_defaults', 'worker_cadence', 'outbound_retry_policy',
                             'provider_failover_policy', 'provider_usage_policy'))
        OR (v_role = 'edge_label_renderer_role'
          AND p_category IN ('label_design', 'label_print_policy', 'shipment_reference_policy'))
        OR (v_role = 'edge_api_caller_role' AND p_category = 'outbound_egress_policy')
        OR (v_role IN ('edge_api_gateway_role', 'edge_webhook_role') AND p_category = 'shipment_operation_policy'),
        FALSE
      );
      IF p_bound_org IS NULL AND NOT v_has_privileged_scope AND v_role = 'edge_api_gateway_role'
          AND v_context ? 'webhook_source_id' THEN
        -- Bind configured account lookups to the source's organization.
        SELECT s.organization_id INTO p_bound_org
        FROM public.webhook_sources s
        WHERE s.id = public.mapping_studio_try_uuid_v1(v_context ->> 'webhook_source_id')
          AND s.enabled
          AND EXISTS (
            SELECT 1 FROM public.api_routes r
            JOIN public.api_route_packs p ON p.id = r.pack_id
            WHERE r.enabled AND p.enabled
              AND COALESCE(NULLIF(r.policy #>> '{provider_account,category}', ''),
                           NULLIF(r.policy #>> '{auth,binding_category}', '')) = p_category
          );
      END IF;
    ELSIF v_role = 'edge_api_gateway_role' THEN
      v_has_privileged_scope := COALESCE(p_category IN ('public_tracking_policy', 'shipment_promise_policy'), FALSE);
    END IF;
  END IF;
  IF NOT v_has_privileged_scope AND v_has_uuid_subject THEN
    v_has_privileged_scope := COALESCE(public.is_platform_user(), FALSE);
  END IF;

  IF p_bound_org IS NULL AND NOT v_map_context AND (v_has_privileged_scope
      OR (NOT v_has_jwt AND session_user IN ('postgres', 'supabase_admin') AND v_sql_role = session_user)) THEN
    RETURN;
  END IF;

  -- A signed-in user names only clients, senders and sources it may see, also inside a definer. Edge roles keep the
  -- organization rule below.
  IF v_has_uuid_subject AND NOT v_has_privileged_scope
     AND COALESCE(v_role, '') NOT LIKE 'edge\_%' THEN
    v_check_caller := TRUE;
    SELECT u.access_scope_type, u.access_scope_id,
           CASE u.access_scope_type WHEN 'client' THEN u.access_scope_id WHEN 'sender' THEN s.client_id END
      INTO v_caller_scope_type, v_caller_scope_id, v_caller_client_id
      FROM public.users u
      LEFT JOIN public.senders s ON u.access_scope_type = 'sender' AND s.id = u.access_scope_id
     WHERE u.id = public.mapping_studio_try_uuid_v1(v_subject);
  END IF;

  FOR v_scope IN
    SELECT selector.scope_type,
           CASE WHEN v_map_context THEN public.map_policy_context_uuid_v1(v_context, selector.context_key)
                ELSE public.mapping_studio_try_uuid_v1(v_context ->> selector.context_key)
           END AS scope_id
      FROM (VALUES ('tenant', 'organization_id'), ('client', 'client_id'), ('sender', 'sender_id'),
                   ('source', 'webhook_source_id'), ('resource', 'resource_id')) selector(scope_type, context_key)
     WHERE p_scope_path IS NULL AND v_context ? selector.context_key
    UNION
    SELECT r.scope_type, public.mapping_studio_try_uuid_v1(v_context ->> k.context_key)
      FROM public.scope_type_registry r
      CROSS JOIN LATERAL jsonb_array_elements_text(r.context_keys) k(context_key)
     WHERE p_scope_path IS NOT NULL AND r.is_enabled AND r.entity_table IS NOT NULL
       AND v_context ? k.context_key
    UNION
    SELECT entry ->> 'scope_type', public.mapping_studio_try_uuid_v1(entry ->> 'scope_id')
      FROM jsonb_array_elements(p_scope_path) AS path(entry)
  LOOP
    CONTINUE WHEN v_scope.scope_id IS NULL;

    IF v_scope.scope_type = 'tenant' THEN
      SELECT id INTO v_scope_org FROM public.organizations WHERE id = v_scope.scope_id;
    ELSIF p_scope_path IS NOT NULL THEN
      v_scope_org := public.resolve_organization_id_for_scope_v1(v_scope.scope_type, v_scope.scope_id);
    ELSIF v_scope.scope_type = 'client' THEN
      SELECT organization_id INTO v_scope_org FROM public.clients WHERE id = v_scope.scope_id;
    ELSIF v_scope.scope_type = 'sender' THEN
      SELECT c.organization_id INTO v_scope_org
        FROM public.senders s JOIN public.clients c ON c.id = s.client_id
       WHERE s.id = v_scope.scope_id;
    ELSIF v_scope.scope_type = 'source' THEN
      SELECT ws.organization_id INTO v_scope_org
        FROM public.webhook_sources ws
        LEFT JOIN public.senders s ON s.id = ws.sender_id
        LEFT JOIN public.clients c ON c.id = s.client_id
       WHERE ws.id = v_scope.scope_id
         AND (ws.sender_id IS NULL OR c.organization_id = ws.organization_id);
    ELSE
      SELECT resource_scope_rel INTO v_resource_rel
        FROM public.settings_category_registry WHERE category = p_category;
      v_scope_org := NULL;
      IF v_resource_rel IS NOT NULL THEN
        BEGIN
          EXECUTE format('SELECT organization_id FROM %s WHERE id = $1', v_resource_rel)
            INTO v_scope_org USING v_scope.scope_id;
        EXCEPTION WHEN undefined_column OR undefined_table THEN
          v_scope_org := NULL;
        END;
      END IF;
    END IF;

    IF v_scope_org IS NULL OR (v_target_org IS NOT NULL AND v_target_org <> v_scope_org) THEN
      RAISE EXCEPTION 'Policy context is outside the permitted organization scope' USING ERRCODE = '42501';
    END IF;
    v_target_org := v_scope_org;

    -- A client reaches itself and its senders. A sender reaches itself and its parent client. A source without a
    -- sender belongs to the organization.
    IF v_check_caller AND v_caller_scope_type IS DISTINCT FROM 'tenant'
       AND (CASE v_scope.scope_type
         WHEN 'client' THEN v_scope.scope_id IS DISTINCT FROM v_caller_client_id
         WHEN 'sender' THEN NOT EXISTS (
           SELECT 1 FROM public.senders s
            WHERE s.id = v_scope.scope_id AND s.client_id = v_caller_client_id
              AND (v_caller_scope_type = 'client' OR s.id = v_caller_scope_id))
         WHEN 'source' THEN EXISTS (
           SELECT 1 FROM public.webhook_sources ws
             JOIN public.senders s ON s.id = ws.sender_id
            WHERE ws.id = v_scope.scope_id
              AND (s.client_id IS DISTINCT FROM v_caller_client_id
                OR (v_caller_scope_type IS DISTINCT FROM 'client' AND s.id IS DISTINCT FROM v_caller_scope_id)))
         ELSE FALSE
       END) THEN
      RAISE EXCEPTION 'Policy context is outside the permitted organization scope' USING ERRCODE = '42501';
    END IF;
  END LOOP;

  IF v_target_org IS NULL OR (p_bound_org IS NULL AND v_has_privileged_scope) THEN
    RETURN;
  END IF;

  IF p_bound_org IS NOT NULL THEN
    v_allowed_org := p_bound_org;
  ELSIF v_has_uuid_subject THEN
    v_allowed_org := public.current_user_org_id();
  END IF;
  IF v_allowed_org IS DISTINCT FROM v_target_org THEN
    RAISE EXCEPTION 'Policy context is outside the permitted organization scope' USING ERRCODE = '42501';
  END IF;
END;
$function$;

REVOKE ALL ON FUNCTION public.settings_policy_assert_context_scope_v1(text, jsonb, jsonb, uuid)
  FROM PUBLIC, anon, authenticated, service_role;

-- A geocode follows its address. api.ui_geocodes_with_latlng_v1 reads with the caller's rights, so this covers it.
ALTER POLICY geocodes_select_authenticated ON public.geocodes
USING (
  organization_id = (SELECT public.current_user_org_id())
  AND (
    (SELECT public.current_user_scope_type()) IN ('tenant', 'platform')
    OR (
      client_id = (SELECT public.current_user_client_id())
      AND EXISTS (SELECT 1 FROM public.addresses a WHERE a.id = geocodes.address_id AND a.client_id = geocodes.client_id)
    )
  )
);

-- Labels. A sender's label is the label of one of its shipments.
ALTER POLICY label_jobs_select_authenticated ON public.label_jobs
USING (
  organization_id = (SELECT public.current_user_org_id())
  AND (
    (SELECT public.current_user_scope_type()) IN ('tenant', 'platform')
    OR (
      client_id = (SELECT public.current_user_client_id())
      AND (
        (SELECT public.current_user_scope_type()) = 'client'
        OR EXISTS (
          SELECT 1 FROM public.shipments s
          WHERE s.id = label_jobs.shipment_id AND s.sender_id = (SELECT public.current_user_sender_id())
        )
      )
    )
  )
);

ALTER POLICY label_versions_tenant_select ON public.label_versions
USING (
  organization_id = (SELECT public.current_user_org_id())
  AND (
    (SELECT public.current_user_scope_type()) IN ('tenant', 'platform')
    OR (
      client_id = (SELECT public.current_user_client_id())
      AND (
        (SELECT public.current_user_scope_type()) = 'client'
        OR EXISTS (
          SELECT 1 FROM public.shipments s
          WHERE s.id = label_versions.shipment_id AND s.sender_id = (SELECT public.current_user_sender_id())
        )
      )
    )
  )
);

-- An artifact is the label of a route, a handling unit or a warehouse transfer. None of them belongs to a sender.
ALTER POLICY label_artifacts_select_authenticated ON public.label_artifacts
USING (
  organization_id = (SELECT public.current_user_org_id())
  AND (
    (SELECT public.current_user_scope_type()) IN ('tenant', 'platform')
    OR (
      (SELECT public.current_user_scope_type()) = 'client'
      AND client_id = (SELECT public.current_user_client_id())
    )
  )
);

-- Label templates. The template carries the scope; its sections, tokens, validation and directory row follow it.
ALTER POLICY label_template_specs_select_authenticated ON public.label_template_specs
USING (
  organization_id = (SELECT public.current_user_org_id())
  AND (
    (SELECT public.current_user_scope_type()) IN ('tenant', 'platform')
    OR template_scope_type IN ('global', 'tenant')
    OR (template_scope_type = 'client' AND template_scope_id = (SELECT public.current_user_client_id()))
    OR (
      template_scope_type = 'sender'
      AND CASE (SELECT public.current_user_scope_type())
        WHEN 'sender' THEN template_scope_id = (SELECT public.current_user_sender_id())
        WHEN 'client' THEN template_scope_id IN (
          SELECT s.id FROM public.senders s WHERE s.client_id = (SELECT public.current_user_client_id()))
      END
    )
  )
);

ALTER POLICY label_template_validation_select ON public.label_template_validation
USING (
  (SELECT public.user_has_resource_capability_v1('label_template_validation', 'read'))
  AND (
    (SELECT public.is_platform_user())
    OR (
      organization_id = (SELECT public.current_user_org_id())
      AND (
        (SELECT public.current_user_scope_type()) = 'tenant'
        OR EXISTS (
          SELECT 1 FROM public.label_template_specs t
          WHERE t.id = label_template_validation.template_id AND t.organization_id = label_template_validation.organization_id
        )
      )
    )
  )
);

ALTER POLICY label_sections_select ON public.label_sections
USING (
  (SELECT public.user_has_resource_capability_v1('label_sections', 'read'))
  AND (
    (SELECT public.is_platform_user())
    OR (
      organization_id = (SELECT public.current_user_org_id())
      AND (
        (SELECT public.current_user_scope_type()) = 'tenant'
        OR EXISTS (
          SELECT 1 FROM public.label_template_specs t
          WHERE t.id = label_sections.template_id AND t.organization_id = label_sections.organization_id
        )
      )
    )
  )
);

-- An inherited template is read-only: only its own client or sender changes it.
ALTER POLICY label_sections_insert ON public.label_sections
WITH CHECK (
  (SELECT public.user_has_resource_capability_v1('label_sections', 'write'))
  AND (
    (SELECT public.is_platform_user())
    OR (
      organization_id = (SELECT public.current_user_org_id())
      AND (
        (SELECT public.current_user_scope_type()) = 'tenant'
        OR EXISTS (
          SELECT 1 FROM public.label_template_specs t
          WHERE t.id = label_sections.template_id AND t.organization_id = label_sections.organization_id
            AND (
              (t.template_scope_type = 'sender' AND EXISTS (
                SELECT 1 FROM public.senders s
                WHERE s.id = t.template_scope_id AND s.client_id = (SELECT public.current_user_client_id())
              ))
              OR (
                t.template_scope_type = 'client'
                AND (SELECT public.current_user_scope_type()) = 'client'
                AND t.template_scope_id = (SELECT public.current_user_client_id())
              )
            )
        )
      )
    )
  )
);

ALTER POLICY label_sections_update ON public.label_sections
USING (
  (SELECT public.user_has_resource_capability_v1('label_sections', 'write'))
  AND (
    (SELECT public.is_platform_user())
    OR (
      organization_id = (SELECT public.current_user_org_id())
      AND (
        (SELECT public.current_user_scope_type()) = 'tenant'
        OR EXISTS (
          SELECT 1 FROM public.label_template_specs t
          WHERE t.id = label_sections.template_id AND t.organization_id = label_sections.organization_id
            AND (
              (t.template_scope_type = 'sender' AND EXISTS (
                SELECT 1 FROM public.senders s
                WHERE s.id = t.template_scope_id AND s.client_id = (SELECT public.current_user_client_id())
              ))
              OR (
                t.template_scope_type = 'client'
                AND (SELECT public.current_user_scope_type()) = 'client'
                AND t.template_scope_id = (SELECT public.current_user_client_id())
              )
            )
        )
      )
    )
  )
)
WITH CHECK (
  (SELECT public.user_has_resource_capability_v1('label_sections', 'write'))
  AND (
    (SELECT public.is_platform_user())
    OR (
      organization_id = (SELECT public.current_user_org_id())
      AND (
        (SELECT public.current_user_scope_type()) = 'tenant'
        OR EXISTS (
          SELECT 1 FROM public.label_template_specs t
          WHERE t.id = label_sections.template_id AND t.organization_id = label_sections.organization_id
            AND (
              (t.template_scope_type = 'sender' AND EXISTS (
                SELECT 1 FROM public.senders s
                WHERE s.id = t.template_scope_id AND s.client_id = (SELECT public.current_user_client_id())
              ))
              OR (
                t.template_scope_type = 'client'
                AND (SELECT public.current_user_scope_type()) = 'client'
                AND t.template_scope_id = (SELECT public.current_user_client_id())
              )
            )
        )
      )
    )
  )
);

ALTER POLICY label_sections_delete ON public.label_sections
USING (
  (SELECT public.user_has_resource_capability_v1('label_sections', 'write'))
  AND (
    (SELECT public.is_platform_user())
    OR (
      organization_id = (SELECT public.current_user_org_id())
      AND (
        (SELECT public.current_user_scope_type()) = 'tenant'
        OR EXISTS (
          SELECT 1 FROM public.label_template_specs t
          WHERE t.id = label_sections.template_id AND t.organization_id = label_sections.organization_id
            AND (
              (t.template_scope_type = 'sender' AND EXISTS (
                SELECT 1 FROM public.senders s
                WHERE s.id = t.template_scope_id AND s.client_id = (SELECT public.current_user_client_id())
              ))
              OR (
                t.template_scope_type = 'client'
                AND (SELECT public.current_user_scope_type()) = 'client'
                AND t.template_scope_id = (SELECT public.current_user_client_id())
              )
            )
        )
      )
    )
  )
);

ALTER POLICY label_design_tokens_select ON public.label_design_tokens
USING (
  (SELECT public.user_has_resource_capability_v1('label_design_tokens', 'read'))
  AND (
    (SELECT public.is_platform_user())
    OR (
      organization_id = (SELECT public.current_user_org_id())
      AND (
        (SELECT public.current_user_scope_type()) = 'tenant'
        OR EXISTS (
          SELECT 1 FROM public.label_template_specs t
          WHERE t.id = label_design_tokens.template_id AND t.organization_id = label_design_tokens.organization_id
        )
      )
    )
  )
);

-- An inherited template is read-only: only its own client or sender changes it.
ALTER POLICY label_design_tokens_insert ON public.label_design_tokens
WITH CHECK (
  (SELECT public.user_has_resource_capability_v1('label_design_tokens', 'write'))
  AND (
    (SELECT public.is_platform_user())
    OR (
      organization_id = (SELECT public.current_user_org_id())
      AND (
        (SELECT public.current_user_scope_type()) = 'tenant'
        OR EXISTS (
          SELECT 1 FROM public.label_template_specs t
          WHERE t.id = label_design_tokens.template_id AND t.organization_id = label_design_tokens.organization_id
            AND (
              (t.template_scope_type = 'sender' AND EXISTS (
                SELECT 1 FROM public.senders s
                WHERE s.id = t.template_scope_id AND s.client_id = (SELECT public.current_user_client_id())
              ))
              OR (
                t.template_scope_type = 'client'
                AND (SELECT public.current_user_scope_type()) = 'client'
                AND t.template_scope_id = (SELECT public.current_user_client_id())
              )
            )
        )
      )
    )
  )
);

ALTER POLICY label_design_tokens_update ON public.label_design_tokens
USING (
  (SELECT public.user_has_resource_capability_v1('label_design_tokens', 'write'))
  AND (
    (SELECT public.is_platform_user())
    OR (
      organization_id = (SELECT public.current_user_org_id())
      AND (
        (SELECT public.current_user_scope_type()) = 'tenant'
        OR EXISTS (
          SELECT 1 FROM public.label_template_specs t
          WHERE t.id = label_design_tokens.template_id AND t.organization_id = label_design_tokens.organization_id
            AND (
              (t.template_scope_type = 'sender' AND EXISTS (
                SELECT 1 FROM public.senders s
                WHERE s.id = t.template_scope_id AND s.client_id = (SELECT public.current_user_client_id())
              ))
              OR (
                t.template_scope_type = 'client'
                AND (SELECT public.current_user_scope_type()) = 'client'
                AND t.template_scope_id = (SELECT public.current_user_client_id())
              )
            )
        )
      )
    )
  )
)
WITH CHECK (
  (SELECT public.user_has_resource_capability_v1('label_design_tokens', 'write'))
  AND (
    (SELECT public.is_platform_user())
    OR (
      organization_id = (SELECT public.current_user_org_id())
      AND (
        (SELECT public.current_user_scope_type()) = 'tenant'
        OR EXISTS (
          SELECT 1 FROM public.label_template_specs t
          WHERE t.id = label_design_tokens.template_id AND t.organization_id = label_design_tokens.organization_id
            AND (
              (t.template_scope_type = 'sender' AND EXISTS (
                SELECT 1 FROM public.senders s
                WHERE s.id = t.template_scope_id AND s.client_id = (SELECT public.current_user_client_id())
              ))
              OR (
                t.template_scope_type = 'client'
                AND (SELECT public.current_user_scope_type()) = 'client'
                AND t.template_scope_id = (SELECT public.current_user_client_id())
              )
            )
        )
      )
    )
  )
);

ALTER POLICY label_design_tokens_delete ON public.label_design_tokens
USING (
  (SELECT public.user_has_resource_capability_v1('label_design_tokens', 'write'))
  AND (
    (SELECT public.is_platform_user())
    OR (
      organization_id = (SELECT public.current_user_org_id())
      AND (
        (SELECT public.current_user_scope_type()) = 'tenant'
        OR EXISTS (
          SELECT 1 FROM public.label_template_specs t
          WHERE t.id = label_design_tokens.template_id AND t.organization_id = label_design_tokens.organization_id
            AND (
              (t.template_scope_type = 'sender' AND EXISTS (
                SELECT 1 FROM public.senders s
                WHERE s.id = t.template_scope_id AND s.client_id = (SELECT public.current_user_client_id())
              ))
              OR (
                t.template_scope_type = 'client'
                AND (SELECT public.current_user_scope_type()) = 'client'
                AND t.template_scope_id = (SELECT public.current_user_client_id())
              )
            )
        )
      )
    )
  )
);

-- Decision logs. A row belongs to the client or sender the decision was made for.
ALTER POLICY settings_resolution_log_authenticated_read ON public.settings_resolution_log
USING (
  (SELECT public.user_has_capability_v1('settings.read'))
  AND (
    (SELECT public.is_platform_user())
    OR (
      organization_id = (SELECT public.current_user_org_id())
      AND CASE (SELECT public.current_user_scope_type())
        WHEN 'tenant' THEN TRUE
        WHEN 'client' THEN
          scope_path @> (SELECT jsonb_build_array(jsonb_build_object('scope_type', 'client', 'scope_id', public.current_user_client_id())))
          OR inputs ->> 'client_id' = (SELECT public.current_user_client_id())::text
        WHEN 'sender' THEN
          scope_path @> (SELECT jsonb_build_array(jsonb_build_object('scope_type', 'sender', 'scope_id', public.current_user_sender_id())))
          OR inputs ->> 'sender_id' = (SELECT public.current_user_sender_id())::text
        ELSE FALSE
      END
    )
  )
);

ALTER POLICY workflow_binding_dispatches_authenticated_select ON public.workflow_binding_dispatches
USING (
  (SELECT public.is_platform_user())
  OR (
    organization_id = (SELECT public.current_user_org_id())
    AND CASE (SELECT public.current_user_scope_type())
      WHEN 'tenant' THEN TRUE
      WHEN 'client' THEN
        client_id = (SELECT public.current_user_client_id())
        OR (client_id IS NULL AND sender_id IN (
          SELECT s.id FROM public.senders s WHERE s.client_id = (SELECT public.current_user_client_id())))
      WHEN 'sender' THEN sender_id = (SELECT public.current_user_sender_id())
      ELSE FALSE
    END
  )
);

COMMIT;
