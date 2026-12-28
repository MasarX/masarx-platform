-- A workflow step finds a record by its id only in the organization of its run.
-- 20261227200000 settled the organization of a run and filtered the steps that share one shipment lookup. These steps have
-- their own lookups: geocoding, zone, basket and promise, which share a helper, the message about a new shipment, the label
-- job, the manual review steps, and the wait for another run.
--
-- The settings of a client, sender, source or resource count only for the organization that the context names. The two
-- functions that find settings for a step from a context follow this rule, and so do all their other callers. For a scope
-- of another organization they answer as for an id that names nothing. Scopes of the platform work for every organization.
-- A context without an organization and one of the platform organization work as before, and so does the refusal of
-- signed-in users.
--
-- workflow_run_record_id_v1 returns the id when the record belongs to the organization of the run, and nothing otherwise. A
-- record of another organization therefore gets the answer of a missing one. An id in a received document that names no
-- record of the organization counts as absent, so a run goes on after a document that carries the ids of its sender.
--
-- Bodies start from the live definitions. No signature, data or existing grant changes, so the prior release keeps
-- working. Effective grants: EXECUTE on the two new functions to their owner
-- and service_role.
BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE FUNCTION public.workflow_run_record_id_v1(p_run public.workflow_runs, p_table regclass, p_id text)
RETURNS uuid
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_run_org uuid;
  v_record_org uuid;
BEGIN
  IF NULLIF(p_id, '') IS NULL OR NOT pg_input_is_valid(p_id, 'uuid') THEN
    RETURN NULL;
  END IF;
  v_run_org := public.resolve_workflow_context_org_id(p_run.context, p_run.workflow_template_id);
  IF p_table IS NULL OR v_run_org IS NULL THEN
    RETURN NULL;
  END IF;
  IF p_table = 'public.workflow_runs'::regclass THEN
    SELECT public.resolve_workflow_context_org_id(r.context, r.workflow_template_id) INTO v_record_org FROM public.workflow_runs r WHERE r.id = p_id::uuid;
  ELSIF p_table = 'public.senders'::regclass THEN
    SELECT c.organization_id INTO v_record_org FROM public.senders s JOIN public.clients c ON c.id = s.client_id WHERE s.id = p_id::uuid;
  ELSE
    EXECUTE format('SELECT t.organization_id FROM %s t WHERE t.id = $1', p_table) INTO v_record_org USING p_id::uuid;
  END IF;
  -- Only the platform starts a run of the platform organization, and such a run may serve any organization.
  IF v_record_org = v_run_org OR v_record_org IS NOT NULL AND v_run_org = '00000000-0000-0000-0000-000000000000' THEN
    RETURN p_id::uuid;
  END IF;
  -- Staff of the platform works for every organization.
  IF p_table = 'public.users'::regclass AND EXISTS (SELECT 1 FROM public.users u WHERE u.id = p_id::uuid AND u.access_scope_type = 'platform') THEN
    RETURN p_id::uuid;
  END IF;
  RETURN NULL;
END;
$function$;
REVOKE ALL ON FUNCTION public.workflow_run_record_id_v1(public.workflow_runs, regclass, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.workflow_run_record_id_v1(public.workflow_runs, regclass, text) TO service_role;
COMMENT ON FUNCTION public.workflow_run_record_id_v1(public.workflow_runs, regclass, text) IS
  'The id, when it names a record of this table in the organization of the workflow run. Otherwise nothing.';

CREATE FUNCTION public.settings_scope_id_in_organization_v1(p_scope_type text, p_scope_id uuid, p_organization_id uuid)
RETURNS uuid
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  c_platform constant uuid := '00000000-0000-0000-0000-000000000000';
  v_owner uuid;
BEGIN
  IF p_scope_id IS NULL OR p_organization_id IS NULL OR p_organization_id = c_platform THEN
    RETURN p_scope_id;
  END IF;
  IF p_scope_type = 'client' THEN
    SELECT c.organization_id INTO v_owner FROM public.clients c WHERE c.id = p_scope_id;
  ELSIF p_scope_type = 'sender' THEN
    SELECT c.organization_id INTO v_owner FROM public.senders s JOIN public.clients c ON c.id = s.client_id WHERE s.id = p_scope_id;
  ELSIF p_scope_type = 'source' THEN
    SELECT w.organization_id INTO v_owner FROM public.webhook_sources w WHERE w.id = p_scope_id;
  ELSIF p_scope_type = 'resource' THEN
    v_owner := COALESCE((SELECT p.organization_id FROM public.providers p WHERE p.id = p_scope_id),
                        (SELECT b.organization_id FROM public.branches b WHERE b.id = p_scope_id));
  END IF;
  IF v_owner IS NULL OR v_owner IN (p_organization_id, c_platform) THEN
    RETURN p_scope_id;
  END IF;
  -- No settings can carry this id: settings_scope_id_no_sentinel refuses it.
  RETURN c_platform;
END;
$function$;
REVOKE ALL ON FUNCTION public.settings_scope_id_in_organization_v1(text, uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.settings_scope_id_in_organization_v1(text, uuid, uuid) TO service_role;
COMMENT ON FUNCTION public.settings_scope_id_in_organization_v1(text, uuid, uuid) IS
  'The scope id, or an id that names nothing when the scope belongs to another organization than the given one.';

CREATE OR REPLACE FUNCTION public.resolve_settings_row_from_context(p_category text, p_context jsonb)
 RETURNS TABLE(settings_id uuid, settings_version_id uuid, scope_type text, scope_id uuid, value jsonb, version integer, scope_path jsonb)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_scope_type TEXT;
  v_scope_id UUID;
BEGIN
  IF p_category IS NULL OR btrim(p_category) = '' THEN
    RETURN;
  END IF;

  SELECT r.scope_type, r.scope_id
    INTO v_scope_type, v_scope_id
    FROM public.resolve_scope_from_context(p_category, p_context) r
   LIMIT 1;

  PERFORM public.settings_policy_assert_context_scope_v1(
    p_category, p_context, public.resolve_scope_path_v1(v_scope_type, v_scope_id)
  );
  v_scope_id := public.settings_scope_id_in_organization_v1(v_scope_type, v_scope_id, public.mapping_studio_try_uuid_v1(p_context ->> 'organization_id'));

  RETURN QUERY
  SELECT * FROM public.resolve_settings_row(p_category, v_scope_type, v_scope_id) LIMIT 1;
END;
$function$;

CREATE OR REPLACE FUNCTION public.resolve_settings_row_from_bound_policy_context_v1(p_category text, p_context jsonb)
 RETURNS TABLE(settings_id uuid, settings_version_id uuid, scope_type text, scope_id uuid, value jsonb, version integer, scope_path jsonb)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_ctx JSONB := COALESCE(p_context, '{}'::jsonb);

  v_resource_id UUID := NULL;
  v_source_id UUID := NULL;
  v_sender_id UUID := NULL;
  v_client_id UUID := NULL;
  v_org_id UUID := NULL;

  v_allowed_scopes JSONB := NULL;
  v_resource_rel REGCLASS := NULL;
  v_safe_missing TEXT := NULL;

  v_allow_all BOOLEAN := TRUE;
  v_allow_resource BOOLEAN := TRUE;
  v_allow_source BOOLEAN := TRUE;
  v_allow_sender BOOLEAN := TRUE;
  v_allow_client BOOLEAN := TRUE;
  v_allow_tenant BOOLEAN := TRUE;

  v_scope_path JSONB := '[]'::jsonb;
BEGIN
  IF p_category IS NULL OR btrim(p_category) = '' THEN
    RETURN;
  END IF;

  IF jsonb_typeof(v_ctx) <> 'object' THEN
    v_ctx := '{}'::jsonb;
  END IF;

  SELECT scr.allowed_scopes,
         scr.resource_scope_rel,
         scr.safe_missing_behavior
    INTO v_allowed_scopes,
         v_resource_rel,
         v_safe_missing
    FROM public.settings_category_registry scr
   WHERE scr.category = p_category
   LIMIT 1;

  v_allow_all := (v_allowed_scopes IS NULL OR jsonb_typeof(v_allowed_scopes) <> 'array');
  v_allow_resource := v_allow_all OR (v_allowed_scopes ? 'resource');
  v_allow_source := v_allow_all OR (v_allowed_scopes ? 'source');
  v_allow_sender := v_allow_all OR (v_allowed_scopes ? 'sender');
  v_allow_client := v_allow_all OR (v_allowed_scopes ? 'client');
  v_allow_tenant := v_allow_all OR (v_allowed_scopes ? 'tenant');

  BEGIN v_resource_id := NULLIF(v_ctx->>'resource_id', '')::UUID; EXCEPTION WHEN others THEN v_resource_id := NULL; END;
  BEGIN v_source_id := NULLIF(v_ctx->>'webhook_source_id', '')::UUID; EXCEPTION WHEN others THEN v_source_id := NULL; END;
  BEGIN v_sender_id := NULLIF(v_ctx->>'sender_id', '')::UUID; EXCEPTION WHEN others THEN v_sender_id := NULL; END;
  BEGIN v_client_id := NULLIF(v_ctx->>'client_id', '')::UUID; EXCEPTION WHEN others THEN v_client_id := NULL; END;
  BEGIN v_org_id := NULLIF(v_ctx->>'organization_id', '')::UUID; EXCEPTION WHEN others THEN v_org_id := NULL; END;

  v_resource_id := public.settings_scope_id_in_organization_v1('resource', v_resource_id, v_org_id);
  v_source_id := public.settings_scope_id_in_organization_v1('source', v_source_id, v_org_id);
  v_sender_id := public.settings_scope_id_in_organization_v1('sender', v_sender_id, v_org_id);
  v_client_id := public.settings_scope_id_in_organization_v1('client', v_client_id, v_org_id);

  -- Derive chain when higher context is not provided (best-effort; no hardcoding).
  IF v_allow_source AND v_source_id IS NOT NULL AND (v_sender_id IS NULL OR v_org_id IS NULL) THEN
    SELECT ws.sender_id, ws.organization_id
      INTO v_sender_id, v_org_id
      FROM public.webhook_sources ws
     WHERE ws.id = v_source_id;
  END IF;

  IF v_allow_sender AND v_sender_id IS NOT NULL AND v_client_id IS NULL THEN
    SELECT s.client_id
      INTO v_client_id
      FROM public.senders s
     WHERE s.id = v_sender_id;
  END IF;

  IF v_allow_client AND v_client_id IS NOT NULL AND v_org_id IS NULL THEN
    SELECT c.organization_id
      INTO v_org_id
      FROM public.clients c
     WHERE c.id = v_client_id;
  END IF;

  IF v_allow_resource AND v_resource_id IS NOT NULL AND v_org_id IS NULL AND v_resource_rel IS NOT NULL THEN
    BEGIN
      EXECUTE format('SELECT organization_id FROM %s WHERE id = $1', v_resource_rel)
        INTO v_org_id
        USING v_resource_id;
    EXCEPTION
      WHEN others THEN
        -- Best-effort only: if a category declares a resource_scope_rel without organization_id,
        -- tenant fallback must be provided explicitly in context.
        v_org_id := v_org_id;
    END;
  END IF;

  -- Build evaluated scope path (highest precedence -> lowest).
  IF v_allow_resource AND v_resource_id IS NOT NULL THEN
    v_scope_path := v_scope_path || jsonb_build_array(jsonb_build_object('scope_type', 'resource', 'scope_id', v_resource_id));
  END IF;
  IF v_allow_source AND v_source_id IS NOT NULL THEN
    v_scope_path := v_scope_path || jsonb_build_array(jsonb_build_object('scope_type', 'source', 'scope_id', v_source_id));
  END IF;
  IF v_allow_sender AND v_sender_id IS NOT NULL THEN
    v_scope_path := v_scope_path || jsonb_build_array(jsonb_build_object('scope_type', 'sender', 'scope_id', v_sender_id));
  END IF;
  IF v_allow_client AND v_client_id IS NOT NULL THEN
    v_scope_path := v_scope_path || jsonb_build_array(jsonb_build_object('scope_type', 'client', 'scope_id', v_client_id));
  END IF;
  IF v_allow_tenant AND v_org_id IS NOT NULL THEN
    v_scope_path := v_scope_path || jsonb_build_array(jsonb_build_object('scope_type', 'tenant', 'scope_id', v_org_id));
  END IF;
  v_scope_path := v_scope_path || jsonb_build_array(jsonb_build_object('scope_type', 'global', 'scope_id', NULL));

  SELECT ranked.id,
         ranked.settings_version_id,
         ranked.scope_type,
         ranked.scope_id,
         ranked.cached_value,
         ranked.version
    INTO settings_id,
         settings_version_id,
         scope_type,
         scope_id,
         value,
         version
  FROM (
    SELECT s.id, s.settings_version_id, s.scope_type, s.scope_id, s.cached_value, sv.version, 1 AS priority
      FROM public.settings s
      JOIN public.settings_versions sv ON sv.id = s.settings_version_id
     WHERE v_allow_resource
       AND v_resource_id IS NOT NULL
       AND s.category = p_category
       AND s.scope_type = 'resource'
       AND s.scope_id = v_resource_id

    UNION ALL
    SELECT s.id, s.settings_version_id, s.scope_type, s.scope_id, s.cached_value, sv.version, 2 AS priority
      FROM public.settings s
      JOIN public.settings_versions sv ON sv.id = s.settings_version_id
     WHERE v_allow_source
       AND v_source_id IS NOT NULL
       AND s.category = p_category
       AND s.scope_type = 'source'
       AND s.scope_id = v_source_id

    UNION ALL
    SELECT s.id, s.settings_version_id, s.scope_type, s.scope_id, s.cached_value, sv.version, 3 AS priority
      FROM public.settings s
      JOIN public.settings_versions sv ON sv.id = s.settings_version_id
     WHERE v_allow_sender
       AND v_sender_id IS NOT NULL
       AND s.category = p_category
       AND s.scope_type = 'sender'
       AND s.scope_id = v_sender_id

    UNION ALL
    SELECT s.id, s.settings_version_id, s.scope_type, s.scope_id, s.cached_value, sv.version, 4 AS priority
      FROM public.settings s
      JOIN public.settings_versions sv ON sv.id = s.settings_version_id
     WHERE v_allow_client
       AND v_client_id IS NOT NULL
       AND s.category = p_category
       AND s.scope_type = 'client'
       AND s.scope_id = v_client_id

    UNION ALL
    SELECT s.id, s.settings_version_id, s.scope_type, s.scope_id, s.cached_value, sv.version, 5 AS priority
      FROM public.settings s
      JOIN public.settings_versions sv ON sv.id = s.settings_version_id
     WHERE v_allow_tenant
       AND v_org_id IS NOT NULL
       AND s.category = p_category
       AND s.scope_type = 'tenant'
       AND s.scope_id = v_org_id

    UNION ALL
    SELECT s.id, s.settings_version_id, s.scope_type, s.scope_id, s.cached_value, sv.version, 6 AS priority
      FROM public.settings s
      JOIN public.settings_versions sv ON sv.id = s.settings_version_id
     WHERE s.category = p_category
       AND s.scope_type = 'global'
       AND s.scope_id IS NULL
  ) ranked
  ORDER BY ranked.priority, ranked.id
  LIMIT 1;

  scope_path := v_scope_path;

  IF NOT FOUND THEN
    IF v_safe_missing = 'hard_fail' THEN
      RAISE EXCEPTION 'Missing required settings for category: %', p_category USING ERRCODE = '23514';
    END IF;
    RETURN;
  END IF;

  RETURN NEXT;
END;
$function$;

CREATE OR REPLACE FUNCTION public.geocoding_extract_context(p_run workflow_runs)
 RETURNS TABLE(organization_id uuid, client_id uuid, sender_id uuid, shipment_id uuid, address_id uuid)
 LANGUAGE plpgsql
AS $function$
DECLARE
    v_context JSONB := COALESCE(p_run.context, '{}'::jsonb);
    v_shipment_id UUID;
    v_address_id UUID;
    v_org UUID;
    v_client UUID;
    v_sender UUID;
    v_addr UUID;
    v_context_org UUID;
    v_context_client UUID;
    v_context_sender UUID;
BEGIN
    v_shipment_id := COALESCE(
        public.workflow_run_record_id_v1(p_run, 'public.shipments', v_context->>'shipment_id'),
        public.workflow_run_record_id_v1(p_run, 'public.shipments', v_context->'shipment'->>'id'),
        public.workflow_run_record_id_v1(p_run, 'public.shipments', v_context->'transformed_payload'->>'shipment_id'),
        public.workflow_run_record_id_v1(p_run, 'public.shipments', v_context->'transformed_payload'->'shipment'->>'id')
    );

    v_address_id := COALESCE(
        public.workflow_run_record_id_v1(p_run, 'public.addresses', v_context->>'address_id'),
        public.workflow_run_record_id_v1(p_run, 'public.addresses', v_context->'shipment'->>'destination_address_id'),
        public.workflow_run_record_id_v1(p_run, 'public.addresses', v_context->'shipment'->>'address_id'),
        public.workflow_run_record_id_v1(p_run, 'public.addresses', v_context->'transformed_payload'->'shipment'->>'destination_address_id'),
        public.workflow_run_record_id_v1(p_run, 'public.addresses', v_context->'transformed_payload'->'shipment'->>'address_id')
    );

    v_context_org := NULLIF(v_context->>'organization_id', '')::UUID;
    v_context_client := public.workflow_run_record_id_v1(p_run, 'public.clients', v_context->>'client_id');
    v_context_sender := public.workflow_run_record_id_v1(p_run, 'public.senders', v_context->>'sender_id');

    IF v_shipment_id IS NOT NULL THEN
        SELECT
            s.organization_id,
            s.client_id,
            s.sender_id,
            s.destination_address_id
        INTO v_org, v_client, v_sender, v_addr
        FROM public.shipments s
        WHERE s.id = v_shipment_id;
    ELSIF v_address_id IS NOT NULL THEN
        SELECT
            s.id,
            s.organization_id,
            s.client_id,
            s.sender_id,
            s.destination_address_id
        INTO v_shipment_id, v_org, v_client, v_sender, v_addr
        FROM public.shipments s
        WHERE s.destination_address_id = v_address_id
          AND (v_context_client IS NULL OR s.client_id = v_context_client)
        ORDER BY s.created_at DESC NULLS LAST
        LIMIT 1;
    END IF;

    v_org := COALESCE(v_org, v_context_org);
    v_client := COALESCE(v_client, v_context_client);
    v_sender := COALESCE(v_sender, v_context_sender);
    v_addr := COALESCE(v_addr, v_address_id);

    RETURN QUERY
    SELECT
        v_org,
        v_client,
        v_sender,
        v_shipment_id,
        v_addr;
END;
$function$;

CREATE OR REPLACE FUNCTION public.geocoding_extract_policy_context_v1(p_run workflow_runs)
 RETURNS TABLE(organization_id uuid, client_id uuid, sender_id uuid, shipment_id uuid, address_id uuid, webhook_source_id uuid)
 LANGUAGE plpgsql
AS $function$
DECLARE
    v_context JSONB := COALESCE(p_run.context, '{}'::jsonb);
    v_shipment_id UUID;
    v_address_id UUID;
    v_source_id UUID;
    v_org UUID;
    v_client UUID;
    v_sender UUID;
    v_addr UUID;
    v_context_org UUID;
    v_context_client UUID;
    v_context_sender UUID;
    v_source_org UUID;
    v_source_client UUID;
    v_source_sender UUID;
BEGIN
    v_shipment_id := COALESCE(
        public.workflow_run_record_id_v1(p_run, 'public.shipments', v_context->>'shipment_id'),
        public.workflow_run_record_id_v1(p_run, 'public.shipments', v_context->'shipment'->>'id'),
        public.workflow_run_record_id_v1(p_run, 'public.shipments', v_context->'transformed_payload'->>'shipment_id'),
        public.workflow_run_record_id_v1(p_run, 'public.shipments', v_context->'transformed_payload'->'shipment'->>'id')
    );

    v_address_id := COALESCE(
        public.workflow_run_record_id_v1(p_run, 'public.addresses', v_context->>'address_id'),
        public.workflow_run_record_id_v1(p_run, 'public.addresses', v_context->'shipment'->>'destination_address_id'),
        public.workflow_run_record_id_v1(p_run, 'public.addresses', v_context->'shipment'->>'address_id'),
        public.workflow_run_record_id_v1(p_run, 'public.addresses', v_context->'transformed_payload'->'shipment'->>'destination_address_id'),
        public.workflow_run_record_id_v1(p_run, 'public.addresses', v_context->'transformed_payload'->'shipment'->>'address_id')
    );

    v_source_id := COALESCE(
        public.mapping_studio_try_uuid_v1(v_context->>'webhook_source_id'),
        public.mapping_studio_try_uuid_v1(v_context->>'source_id'),
        public.mapping_studio_try_uuid_v1(v_context->'webhook'->>'source_id'),
        public.workflow_run_record_id_v1(p_run, 'public.webhook_sources', v_context->'transformed_payload'->>'webhook_source_id'),
        public.workflow_run_record_id_v1(p_run, 'public.webhook_sources', v_context->'transformed_payload'->>'source_id')
    );

    v_context_org := NULLIF(v_context->>'organization_id', '')::UUID;
    v_context_client := public.workflow_run_record_id_v1(p_run, 'public.clients', v_context->>'client_id');
    v_context_sender := public.workflow_run_record_id_v1(p_run, 'public.senders', v_context->>'sender_id');

    IF v_shipment_id IS NOT NULL THEN
        SELECT
            s.organization_id,
            s.client_id,
            s.sender_id,
            s.destination_address_id
        INTO v_org, v_client, v_sender, v_addr
        FROM public.shipments s
        WHERE s.id = v_shipment_id;
    ELSIF v_address_id IS NOT NULL THEN
        SELECT
            s.id,
            s.organization_id,
            s.client_id,
            s.sender_id,
            s.destination_address_id
        INTO v_shipment_id, v_org, v_client, v_sender, v_addr
        FROM public.shipments s
        WHERE s.destination_address_id = v_address_id
          AND (v_context_client IS NULL OR s.client_id = v_context_client)
        ORDER BY s.created_at DESC NULLS LAST
        LIMIT 1;
    END IF;

    IF v_source_id IS NOT NULL THEN
        SELECT
            ws.organization_id,
            s.client_id,
            ws.sender_id
        INTO v_source_org, v_source_client, v_source_sender
        FROM public.webhook_sources ws
        LEFT JOIN public.senders s ON s.id = ws.sender_id
        WHERE ws.id = public.workflow_run_record_id_v1(p_run, 'public.webhook_sources', v_source_id::text);

        IF v_source_org IS NULL THEN
            RAISE EXCEPTION 'geocoding_extract_context: webhook_source_id % not found', v_source_id
                USING ERRCODE = '23503';
        END IF;

        IF v_org IS NOT NULL AND v_source_org <> v_org THEN
            RAISE EXCEPTION 'geocoding_extract_context: source organization does not match workflow context'
                USING ERRCODE = '23514';
        END IF;
        IF v_sender IS NOT NULL AND v_source_sender IS NOT NULL AND v_source_sender <> v_sender THEN
            RAISE EXCEPTION 'geocoding_extract_context: source sender does not match shipment sender'
                USING ERRCODE = '23514';
        END IF;
        IF v_client IS NOT NULL AND v_source_client IS NOT NULL AND v_source_client <> v_client THEN
            RAISE EXCEPTION 'geocoding_extract_context: source client does not match shipment client'
                USING ERRCODE = '23514';
        END IF;
    END IF;

    v_org := COALESCE(v_org, v_context_org, v_source_org);
    v_client := COALESCE(v_client, v_context_client, v_source_client);
    v_sender := COALESCE(v_sender, v_context_sender, v_source_sender);
    v_addr := COALESCE(v_addr, v_address_id);

    RETURN QUERY
    SELECT
        v_org,
        v_client,
        v_sender,
        v_shipment_id,
        v_addr,
        v_source_id;
END;
$function$;

CREATE OR REPLACE FUNCTION workflow_handlers.execute_shipment_created_notification_v1(p_step workflow_run_steps, p_run workflow_runs, p_operation_result jsonb DEFAULT '{}'::jsonb)
 RETURNS workflow_handler_response
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'workflow_handlers', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_ctx JSONB := COALESCE(p_run.context, '{}'::jsonb);
  v_meta JSONB := COALESCE(v_ctx->'payload'->'resource'->'metadata', '{}'::jsonb);
  v_shipment_id UUID := COALESCE(
    public.workflow_run_record_id_v1(p_run, 'public.shipments', v_ctx#>>'{shipment,id}'),
    public.workflow_run_record_id_v1(p_run, 'public.shipments', v_ctx->>'shipment_id'),
    public.workflow_run_record_id_v1(p_run, 'public.shipments', v_ctx->>'planned_shipment_id'),
    public.workflow_run_record_id_v1(p_run, 'public.shipments', v_ctx#>>'{workflow,context_patch,shipment,id}')
  );
  v_org_id UUID := NULL;
  v_client_id UUID := NULL;
  v_sender_id UUID := NULL;
  v_recipient_id UUID := NULL;
  v_settings RECORD;
  v_settings_resolution_id UUID := NULL;
  v_scope_path JSONB := '[]'::jsonb;
  v_shipment RECORD;
  v_recipient RECORD;
  v_policy JSONB := '{}'::jsonb;
  v_render_context JSONB := '{}'::jsonb;
  v_tracking_link_base TEXT := 'https://nzxmhryhtqlzoshjkyozkpup.example.invalid';
  v_tracking_link_path TEXT := '/track/';
  v_tracking_link TEXT := NULL;
  v_message_template TEXT := 'Your shipment {{tracking_number}} is ready. Track it here: {{tracking_link}}';
  v_message TEXT := NULL;
  v_priority INT := 80;
  v_max_retries INT := 3;
  v_enabled BOOLEAN := TRUE;
  v_channel TEXT := 'sms';
  v_outbound_id UUID := NULL;
  v_decision_outcome TEXT := 'skipped';
  v_decision_reason TEXT := NULL;
  v_corr UUID := NULL;
  v_response public.workflow_handler_response;
BEGIN
  BEGIN
    v_corr := NULLIF(v_ctx->>'correlation_id', '')::UUID;
  EXCEPTION
    WHEN others THEN
      v_corr := NULL;
  END;

  IF v_shipment_id IS NULL THEN
    v_response.status := 'completed';
    v_response.operation_result := jsonb_build_object('queued', FALSE, 'reason', 'shipment_missing');
    RETURN v_response;
  END IF;

  SELECT s.id, s.organization_id, s.client_id, s.sender_id, s.tracking_number, s.recipient_id, s.metadata
    INTO v_shipment
    FROM public.shipments s
   WHERE s.id = v_shipment_id
   LIMIT 1;

  IF v_shipment.id IS NULL THEN
    v_response.status := 'completed';
    v_response.operation_result := jsonb_build_object('queued', FALSE, 'reason', 'shipment_not_found');
    RETURN v_response;
  END IF;

  v_org_id := v_shipment.organization_id;
  v_client_id := v_shipment.client_id;
  v_sender_id := v_shipment.sender_id;
  v_recipient_id := COALESCE(
    v_shipment.recipient_id,
    public.workflow_run_record_id_v1(p_run, 'public.recipients', v_meta->>'recipient_id'),
    public.workflow_run_record_id_v1(p_run, 'public.recipients', v_ctx->>'recipient_id'),
    public.workflow_run_record_id_v1(p_run, 'public.recipients', v_ctx#>>'{workflow,context_patch,shipment,recipient_id}')
  );

  IF v_shipment.recipient_id IS NULL AND v_recipient_id IS NOT NULL THEN
    UPDATE public.shipments
       SET recipient_id = v_recipient_id,
           updated_at = now()
     WHERE id = v_shipment_id
       AND recipient_id IS NULL;
  END IF;

  SELECT r.id, NULLIF(btrim(r.name), '') AS name, NULLIF(btrim(r.email), '') AS email, NULLIF(btrim(r.phone_number), '') AS phone_number
    INTO v_recipient
    FROM public.recipients r
   WHERE r.id = v_recipient_id
   LIMIT 1;

  v_render_context := jsonb_strip_nulls(jsonb_build_object(
    'shipment_id', v_shipment_id,
    'tracking_number', v_shipment.tracking_number,
    'tracking_link', NULL,
    'recipient_id', v_recipient_id,
    'recipient_name', v_recipient.name,
    'organization_id', v_org_id,
    'client_id', v_client_id,
    'sender_id', v_sender_id
  ));

  SELECT *
    INTO v_settings
    FROM public.resolve_settings_row_from_context(
      'shipment_created_notification_policy',
      jsonb_strip_nulls(jsonb_build_object(
        'organization_id', v_org_id,
        'client_id', v_client_id,
        'sender_id', v_sender_id
      ))
    )
   LIMIT 1;

  IF v_settings.settings_id IS NOT NULL THEN
    v_scope_path := COALESCE(v_settings.scope_path, '[]'::jsonb);
    v_settings_resolution_id := public.log_settings_resolution(
      p_organization_id := v_org_id,
      p_category := 'shipment_created_notification_policy',
      p_winning_scope_type := v_settings.scope_type,
      p_winning_scope_id := v_settings.scope_id,
      p_winning_settings_id := v_settings.settings_id,
      p_winning_settings_version_id := v_settings.settings_version_id,
      p_winning_version := v_settings.version,
      p_scope_path := v_scope_path,
      p_inputs := jsonb_strip_nulls(jsonb_build_object(
        'organization_id', v_org_id,
        'client_id', v_client_id,
        'sender_id', v_sender_id,
        'shipment_id', v_shipment_id
      )),
      p_merge_notes := NULL
    );

    v_policy := COALESCE(v_settings.value, '{}'::jsonb);
    BEGIN
      v_enabled := COALESCE(NULLIF(v_policy->>'enabled', '')::BOOLEAN, TRUE);
    EXCEPTION
      WHEN others THEN
        v_enabled := TRUE;
    END;
    BEGIN
      v_priority := COALESCE(NULLIF(v_policy->>'priority', '')::INT, v_priority);
    EXCEPTION
      WHEN others THEN
        v_priority := 80;
    END;
    BEGIN
      v_max_retries := COALESCE(NULLIF(v_policy->>'max_retries', '')::INT, v_max_retries);
    EXCEPTION
      WHEN others THEN
        v_max_retries := 3;
    END;

    v_channel := lower(COALESCE(NULLIF(btrim(v_policy->>'channel'), ''), 'sms'));
    v_tracking_link_base := COALESCE(NULLIF(btrim(v_policy->>'tracking_link_base_url'), ''), v_tracking_link_base);
    v_tracking_link_path := COALESCE(NULLIF(btrim(v_policy->>'tracking_link_path'), ''), v_tracking_link_path);
    v_message_template := COALESCE(NULLIF(v_policy->>'message_template', ''), v_message_template);
  END IF;

  IF NOT v_enabled THEN
    v_decision_outcome := 'skipped';
    v_decision_reason := 'policy_disabled';
  ELSIF v_channel <> 'sms' THEN
    v_decision_outcome := 'skipped';
    v_decision_reason := 'unsupported_channel';
  ELSIF v_recipient_id IS NULL THEN
    v_decision_outcome := 'skipped';
    v_decision_reason := 'recipient_missing';
  ELSIF v_recipient.id IS NULL THEN
    v_decision_outcome := 'skipped';
    v_decision_reason := 'recipient_not_found';
  ELSIF v_recipient.phone_number IS NULL THEN
    v_decision_outcome := 'skipped';
    v_decision_reason := 'recipient_phone_missing';
  ELSE
    v_tracking_link := rtrim(v_tracking_link_base, '/') || '/' || ltrim(v_tracking_link_path, '/');
    v_render_context := jsonb_strip_nulls(v_render_context || jsonb_build_object('tracking_link', v_tracking_link));
    v_message := trim(both '"' FROM public.render_template(to_jsonb(v_message_template), v_render_context)::text);
    IF v_message IS NULL OR btrim(v_message) = '' THEN
      v_decision_outcome := 'skipped';
      v_decision_reason := 'message_template_empty';
    ELSE
      BEGIN
        INSERT INTO public.outbound_calls (
          call_type,
          target_type,
          target_id,
          method,
          url,
          headers,
          body,
          priority,
          max_retries,
          context,
          correlation_id,
          shipment_id
        )
        VALUES (
          'comms_sms',
          'recipient',
          v_recipient_id,
          'POST',
          'comms://sms',
          '{}'::jsonb,
          jsonb_strip_nulls(jsonb_build_object(
            'stage', 'shipment_created',
            'message', v_message,
            'tracking_number', v_shipment.tracking_number,
            'tracking_link', v_tracking_link,
            'shipment_id', v_shipment_id,
            'recipient_id', v_recipient_id,
            'payload', jsonb_strip_nulls(jsonb_build_object(
              'shipment_id', v_shipment_id,
              'tracking_number', v_shipment.tracking_number,
              'tracking_link', v_tracking_link
            ))
          )),
          GREATEST(COALESCE(v_priority, 80), 0),
          GREATEST(COALESCE(v_max_retries, 3), 0),
          jsonb_strip_nulls(jsonb_build_object(
            'source', 'shipment_created_notification',
            'workflow_run_id', p_run.id,
            'workflow_run_step_id', p_step.id,
            'settings_resolution_id', v_settings_resolution_id
          )),
          v_corr,
          v_shipment_id
        )
        RETURNING id INTO v_outbound_id;

        v_decision_outcome := 'queued';
        v_decision_reason := 'shipment_created_notification_enqueued';
      EXCEPTION
        WHEN others THEN
          v_decision_outcome := 'failed';
          v_decision_reason := SQLERRM;
      END;
    END IF;
  END IF;

  BEGIN
    PERFORM public.log_decision(
      p_organization_id := v_org_id,
      p_decision_category := 'outbound_call',
      p_resource_type := 'shipment',
      p_resource_id := v_shipment_id,
      p_decision_point := 'shipment_created_notification',
      p_decision_outcome := v_decision_outcome,
      p_performed_by_system := 'workflow_handlers.execute_shipment_created_notification_v1',
      p_correlation_id := v_corr,
      p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
        'shipment_id', v_shipment_id,
        'tracking_number', v_shipment.tracking_number,
        'tracking_link', v_tracking_link,
        'recipient_id', v_recipient_id,
        'channel', 'sms',
        'outbound_call_id', v_outbound_id,
        'settings_resolution_id', v_settings_resolution_id
      )),
      p_decision_reason := v_decision_reason,
      p_settings_resolution_id := v_settings_resolution_id
    );
  EXCEPTION
    WHEN others THEN
      NULL;
  END;

  v_response.status := 'completed';
  v_response.operation_result := jsonb_strip_nulls(jsonb_build_object(
    'queued', v_decision_outcome = 'queued',
    'channel', 'sms',
    'outbound_call_id', v_outbound_id,
    'tracking_number', v_shipment.tracking_number,
    'tracking_link', v_tracking_link,
    'recipient_id', v_recipient_id,
    'reason', CASE WHEN v_decision_outcome = 'queued' THEN NULL ELSE v_decision_reason END
  ));
  v_response.context_patch := jsonb_build_object('shipment_created_notification', v_response.operation_result);
  RETURN v_response;
END;
$function$;

CREATE OR REPLACE FUNCTION workflow_handlers.execute_label_job_v1(p_step workflow_run_steps, p_run workflow_runs, p_operation_result jsonb DEFAULT '{}'::jsonb)
 RETURNS workflow_handler_response
 LANGUAGE plpgsql
AS $function$
DECLARE
    v_metadata JSONB := COALESCE(p_step.metadata, '{}'::jsonb);
    v_action TEXT := COALESCE(NULLIF(v_metadata->>'action', ''), CASE
        WHEN p_step.operation_name = 'wait_for_label_job' THEN 'wait'
        ELSE 'enqueue'
    END);
    v_label_type TEXT;
    v_shipment_id UUID;
    v_shipment_box_id UUID;
    v_label_job_id UUID;
    v_label_record label_jobs%ROWTYPE;
    v_poll_seconds INT;
    v_max_wait_seconds INT;
    v_total_wait INT;
    v_now TIMESTAMPTZ := now();
    v_context JSONB;
    v_response public.workflow_handler_response;
    v_label_jobs JSONB;
    v_defaults JSONB;
    v_policy_ctx JSONB;
    v_default_poll INT;
    v_default_max_wait INT;
BEGIN
    IF v_action = 'enqueue' THEN
        v_label_type := COALESCE(NULLIF(v_metadata->>'label_type', ''), 'shipping');

        v_shipment_id := COALESCE(
            public.workflow_run_record_id_v1(p_run, 'public.shipments', p_run.context->>'shipment_id'),
            public.workflow_run_record_id_v1(p_run, 'public.shipments', p_run.context->'transformed_payload'->>'shipment_id'),
            public.workflow_run_record_id_v1(p_run, 'public.shipments', p_run.context->'transformed_payload'->'shipment'->>'id'),
            public.workflow_run_record_id_v1(p_run, 'public.shipments', p_run.context->'shipment'->>'id')
        );

        v_shipment_box_id := COALESCE(
            public.workflow_run_record_id_v1(p_run, 'public.shipment_boxes', p_run.context->>'shipment_box_id'),
            public.workflow_run_record_id_v1(p_run, 'public.shipment_boxes', p_run.context->'transformed_payload'->>'shipment_box_id'),
            public.workflow_run_record_id_v1(p_run, 'public.shipment_boxes', p_run.context->'transformed_payload'->'box'->>'id'),
            public.workflow_run_record_id_v1(p_run, 'public.shipment_boxes', p_run.context->'shipment_box'->>'id')
        );

        IF v_shipment_id IS NULL THEN
            RAISE EXCEPTION 'execute_label_job_v1: shipment_id not available in workflow context for run %', p_step.workflow_run_id;
        END IF;

        v_label_job_id := request_label_generation(
            v_shipment_id,
            v_label_type,
            NULL,
            COALESCE(NULLIF(v_metadata->>'requested_source', ''), 'workflow'),
            v_shipment_box_id,
            COALESCE(NULLIF(v_metadata->>'job_purpose', ''), 'primary')
        );

        v_label_jobs := COALESCE(p_run.context->'label_jobs', '[]'::jsonb)
            || jsonb_build_object(
                'label_job_id', v_label_job_id,
                'label_type', v_label_type,
                'workflow_step_id', p_step.workflow_template_step_id,
                'created_at', v_now
            );

        v_context := jsonb_set(
            COALESCE(p_run.context, '{}'::jsonb),
            '{label_jobs}',
            v_label_jobs,
            TRUE
        );

        v_response.status := 'completed';
        v_response.operation_result := jsonb_build_object(
            'status', 'queued',
            'label_job_id', v_label_job_id,
            'label_type', v_label_type,
            'shipment_id', v_shipment_id,
            'shipment_box_id', v_shipment_box_id
        );
        v_response.context_patch := v_context;

        RETURN v_response;
    END IF;

    IF v_action <> 'wait' THEN
        RAISE EXCEPTION 'execute_label_job_v1: unsupported action %', v_action;
    END IF;

    SELECT (operation_result->>'label_job_id')::UUID
    INTO v_label_job_id
    FROM workflow_run_steps
    WHERE workflow_run_id = p_step.workflow_run_id
      AND sequence_order < p_step.sequence_order
      AND operation_name = 'generate_label_job'
    ORDER BY sequence_order DESC
    LIMIT 1;

    IF v_label_job_id IS NULL THEN
        v_label_job_id := NULLIF(v_metadata->>'label_job_id', '')::UUID;
    END IF;

    IF v_label_job_id IS NULL THEN
        RAISE EXCEPTION 'execute_label_job_v1: label_job_id not found for run %', p_step.workflow_run_id;
    END IF;

    SELECT *
    INTO v_label_record
    FROM label_jobs
    WHERE id = public.workflow_run_record_id_v1(p_run, 'public.label_jobs', v_label_job_id::text);

    IF NOT FOUND THEN
        RAISE EXCEPTION 'execute_label_job_v1: label job % missing for workflow run %', v_label_job_id, p_step.workflow_run_id;
    END IF;

    v_policy_ctx := jsonb_strip_nulls(jsonb_build_object(
        'organization_id', v_label_record.organization_id,
        'client_id', v_label_record.client_id,
        'sender_id', COALESCE(p_run.context->>'sender_id', NULL),
        'webhook_source_id', COALESCE(p_run.context->>'webhook_source_id', NULL)
    ));

    SELECT value
      INTO v_defaults
      FROM public.resolve_settings_row_from_context('workflow_defaults', v_policy_ctx)
     LIMIT 1;

    IF v_defaults IS NULL THEN
        v_defaults := public.resolve_settings('workflow_defaults', 'global', NULL);
    END IF;

    BEGIN
      v_default_poll := NULLIF(v_defaults->>'poll_seconds', '')::INT;
    EXCEPTION
      WHEN others THEN
        v_default_poll := NULL;
    END;

    BEGIN
      v_default_max_wait := NULLIF(v_defaults->>'max_wait_seconds', '')::INT;
    EXCEPTION
      WHEN others THEN
        v_default_max_wait := NULL;
    END;

    IF v_default_poll IS NULL OR v_default_max_wait IS NULL THEN
        RAISE EXCEPTION 'execute_label_job_v1: workflow_defaults poll/max_wait missing';
    END IF;

    v_poll_seconds := COALESCE(NULLIF(v_metadata->>'poll_interval_seconds', '')::INT, v_default_poll);
    v_max_wait_seconds := COALESCE(NULLIF(v_metadata->>'max_wait_seconds', '')::INT, v_default_max_wait);
    v_total_wait := GREATEST(0, (extract(epoch FROM (v_now - p_step.enqueued_at)))::INT);

    IF v_label_record.status = 'succeeded' THEN
        v_response.status := 'completed';
        v_response.operation_result := jsonb_build_object(
            'status', v_label_record.status,
            'label_job_id', v_label_record.id,
            'file_url', v_label_record.output_file_url,
            'renderer_metadata', v_label_record.renderer_metadata
        );
        RETURN v_response;
    ELSIF v_label_record.status = 'failed' THEN
        v_response.status := 'failed';
        v_response.workflow_status := 'failed';
        v_response.last_error := COALESCE(v_label_record.error_reason, 'label_generation_failed');
        v_response.operation_result := jsonb_build_object(
            'status', v_label_record.status,
            'label_job_id', v_label_record.id,
            'error_reason', v_label_record.error_reason
        );
        RETURN v_response;
    ELSIF v_total_wait >= v_max_wait_seconds THEN
        v_response.status := 'failed';
        v_response.workflow_status := 'failed';
        v_response.last_error := 'label_generation_timeout';
        v_response.operation_result := jsonb_build_object(
            'status', v_label_record.status,
            'label_job_id', v_label_record.id,
            'error_reason', 'timeout'
        );
        RETURN v_response;
    ELSE
        v_response.status := 'pending';
        v_response.next_run_at := v_now + make_interval(secs => GREATEST(v_poll_seconds, 15));
        v_response.retry_attempt := LEAST(p_step.retry_attempt + 1, p_step.max_retries);
        v_response.operation_result := jsonb_build_object(
            'status', v_label_record.status,
            'label_job_id', v_label_record.id,
            'next_poll_seconds', GREATEST(v_poll_seconds, 15)
        );
        RETURN v_response;
    END IF;
END;
$function$;

CREATE OR REPLACE FUNCTION workflow_handlers.execute_manual_review_assign_v1(p_step workflow_run_steps, p_run workflow_runs, p_operation_result jsonb DEFAULT '{}'::jsonb)
 RETURNS workflow_handler_response
 LANGUAGE plpgsql
 SET search_path TO 'public', 'workflow_handlers', 'pg_temp'
AS $function$
DECLARE
    v_ctx JSONB := COALESCE(p_run.context, '{}'::jsonb);
    v_org UUID := COALESCE(NULLIF(v_ctx->>'organization_id', '')::UUID, current_user_org_id());
    v_task_id UUID;
    v_task_id_text TEXT := COALESCE(
        p_operation_result->>'manual_review_task_id',
        p_step.operation_result->>'manual_review_task_id',
        v_ctx->>'manual_review_task_id'
    );
    v_assigned_to UUID;
    v_assigned_to_text TEXT := COALESCE(p_operation_result->>'assigned_to', p_step.metadata->>'assigned_to');
    v_policy_row RECORD;
    v_defaults JSONB;
    v_poll_seconds INT := NULL;
    v_poll_min INT := NULL;
    v_poll_max INT := NULL;
    v_resp workflow_handler_response;
BEGIN
    PERFORM set_config('search_path', 'public, workflow_handlers, pg_temp', true);

    IF v_task_id_text IS NOT NULL AND btrim(v_task_id_text) <> '' THEN
        v_task_id := v_task_id_text::UUID;
    END IF;
    IF v_task_id IS NULL THEN
        RAISE EXCEPTION 'manual_review_assign: manual_review_task_id missing';
    END IF;

    IF v_assigned_to_text IS NOT NULL AND btrim(v_assigned_to_text) <> '' THEN
        v_assigned_to := public.workflow_run_record_id_v1(p_run, 'public.users', v_assigned_to_text);
    ELSE
        v_assigned_to := NULL;
    END IF;

    IF v_assigned_to IS NULL THEN
        SELECT *
          INTO v_policy_row
          FROM public.resolve_settings_row_from_context('workflow_defaults', v_ctx)
         LIMIT 1;
        v_defaults := v_policy_row.value;
        IF v_defaults IS NULL THEN
          v_defaults := public.resolve_settings('workflow_defaults', 'global', NULL);
        END IF;
        IF v_defaults IS NULL THEN
          RAISE EXCEPTION 'workflow_defaults_missing';
        END IF;

        BEGIN
          v_poll_seconds := NULLIF(v_defaults->>'poll_seconds', '')::INT;
        EXCEPTION
          WHEN others THEN
            v_poll_seconds := NULL;
        END;
        IF v_poll_seconds IS NULL THEN
          RAISE EXCEPTION 'workflow_defaults.poll_seconds missing';
        END IF;

        BEGIN
          v_poll_min := NULLIF(v_defaults->>'poll_seconds_min', '')::INT;
        EXCEPTION
          WHEN others THEN
            v_poll_min := NULL;
        END;
        BEGIN
          v_poll_max := NULLIF(v_defaults->>'poll_seconds_max', '')::INT;
        EXCEPTION
          WHEN others THEN
            v_poll_max := NULL;
        END;

        v_poll_min := COALESCE(v_poll_min, v_poll_seconds);
        v_poll_max := COALESCE(v_poll_max, v_poll_seconds);
        v_poll_seconds := LEAST(GREATEST(v_poll_seconds, v_poll_min), v_poll_max);

        v_resp.status := 'pending';
        v_resp.retry_attempt := LEAST(p_step.retry_attempt + 1, p_step.max_retries);
        v_resp.next_run_at := now() + make_interval(secs => v_poll_seconds);
        v_resp.operation_result := jsonb_strip_nulls(jsonb_build_object(
          'assigned', FALSE,
          'reason', 'assigned_to_missing',
          'next_poll_seconds', v_poll_seconds
        ));
        RETURN v_resp;
    END IF;

    UPDATE manual_review_tasks
    SET status = 'assigned',
        assigned_to = v_assigned_to,
        updated_at = now()
    WHERE id = public.workflow_run_record_id_v1(p_run, 'public.manual_review_tasks', v_task_id::text);

    PERFORM log_decision(
        p_organization_id := v_org,
        p_decision_category := 'manual_review',
        p_resource_type := 'manual_review_task',
        p_resource_id := v_task_id,
        p_decision_point := 'assign_task',
        p_decision_outcome := 'assigned',
        p_performed_by_system := 'workflow_engine',
        p_correlation_id := NULL,
        p_decision_inputs := jsonb_build_object('assigned_to', v_assigned_to),
        p_decision_reason := NULL
    );

    v_resp.status := 'completed';
    v_resp.operation_result := jsonb_build_object('manual_review_task_id', v_task_id, 'assigned_to', v_assigned_to);
    RETURN v_resp;
END;
$function$;

CREATE OR REPLACE FUNCTION workflow_handlers.execute_basket_assign_v1(p_step workflow_run_steps, p_run workflow_runs, p_operation_result jsonb DEFAULT '{}'::jsonb)
 RETURNS workflow_handler_response
 LANGUAGE plpgsql
 SET search_path TO 'workflow_handlers', 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_ctx RECORD;
  v_context JSONB := COALESCE(p_run.context, '{}'::jsonb);
  v_policy_ctx JSONB := '{}'::jsonb;
  v_webhook_id UUID;
  v_webhook_source_id UUID;
  v_policy_row RECORD;
  v_has_policy_row BOOLEAN := FALSE;
  v_policy JSONB := '{}'::jsonb;
  v_enabled BOOLEAN := FALSE;
  v_require_zone BOOLEAN := TRUE;
  v_create_if_missing BOOLEAN := TRUE;
  v_group_by_branch BOOLEAN := FALSE;
  v_group_by_service BOOLEAN := FALSE;
  v_group_by_route BOOLEAN := FALSE;
  v_group_by_priority BOOLEAN := FALSE;
  v_service_match_field TEXT := 'service_level_or_type';
  v_route_key_paths TEXT := NULL;
  v_priority_bands JSONB := '[]'::jsonb;
  v_basket_type TEXT;
  v_default_basket_type TEXT;
  v_default_state TEXT;
  v_open_states TEXT[];
  v_zone_id UUID;
  v_shipment_zone_id UUID;
  v_sort_branch_id UUID := NULL;
  v_sort_service_key TEXT := NULL;
  v_sort_route_key TEXT := NULL;
  v_sort_priority_key TEXT := NULL;
  v_existing_basket_id UUID;
  v_basket_id UUID;
  v_capacity_override INT;
  v_expires_minutes INT;
  v_expires_at TIMESTAMPTZ;
  v_assigned BOOLEAN := FALSE;
  v_reason TEXT := NULL;
  v_settings_resolution_id UUID := NULL;
  v_now TIMESTAMPTZ := now();
  v_response public.workflow_handler_response;
  v_step_decision JSONB;
  v_ship_service_type TEXT := NULL;
  v_ship_service_level TEXT := NULL;
  v_ship_priority_score NUMERIC := NULL;
  v_ship_metadata JSONB := '{}'::jsonb;
  v_service_level_id UUID := NULL;
  v_has_service_offering BOOLEAN := FALSE;
  v_priority_band JSONB;
  v_priority_min NUMERIC;
  v_priority_max NUMERIC;
  v_candidate_priority_key TEXT;
BEGIN
  PERFORM set_config('search_path', 'public, workflow_handlers, extensions, pg_temp', true);

  SELECT * INTO v_ctx FROM public.geocoding_extract_context(p_run);

  IF v_ctx.organization_id IS NULL THEN
    v_response.status := 'completed';
    v_response.operation_result := jsonb_build_object('assigned', FALSE, 'reason', 'organization_missing');
    RETURN v_response;
  END IF;

  IF v_ctx.shipment_id IS NULL OR v_ctx.client_id IS NULL THEN
    v_response.status := 'completed';
    v_response.operation_result := jsonb_build_object('assigned', FALSE, 'reason', 'shipment_missing');
    RETURN v_response;
  END IF;

  -- Best-effort: include webhook_source_id (top of ladder) when available.
  v_webhook_id := NULL;
  BEGIN
    v_webhook_id := NULLIF(v_context->>'webhook_id', '')::UUID;
  EXCEPTION
    WHEN others THEN
      v_webhook_id := NULL;
  END;

  IF v_webhook_id IS NOT NULL THEN
    SELECT wi.webhook_source_id
    INTO v_webhook_source_id
    FROM public.webhook_inbox wi
    WHERE wi.id = v_webhook_id;
  END IF;

  v_policy_ctx := jsonb_strip_nulls(jsonb_build_object(
    'organization_id', v_ctx.organization_id,
    'client_id', v_ctx.client_id,
    'sender_id', v_ctx.sender_id,
    'webhook_source_id', v_webhook_source_id
  ));

  SELECT *
  INTO v_policy_row
  FROM public.resolve_settings_row_from_context('basket_policy', v_policy_ctx)
  LIMIT 1;

  v_has_policy_row := FOUND;

  IF v_has_policy_row AND v_policy_row.value IS NOT NULL THEN
    v_policy := v_policy_row.value;
  END IF;

  BEGIN
    v_enabled := COALESCE((v_policy->>'enabled')::BOOLEAN, FALSE);
  EXCEPTION
    WHEN others THEN
      v_enabled := FALSE;
  END;

  BEGIN
    v_require_zone := COALESCE((v_policy->>'require_zone')::BOOLEAN, TRUE);
  EXCEPTION
    WHEN others THEN
      v_require_zone := TRUE;
  END;

  BEGIN
    v_create_if_missing := COALESCE((v_policy->>'create_if_missing')::BOOLEAN, TRUE);
  EXCEPTION
    WHEN others THEN
      v_create_if_missing := TRUE;
  END;

  BEGIN
    v_group_by_branch := COALESCE((v_policy->>'group_by_branch')::BOOLEAN, FALSE);
  EXCEPTION
    WHEN others THEN
      v_group_by_branch := FALSE;
  END;

  BEGIN
    v_group_by_service := COALESCE((v_policy->>'group_by_service')::BOOLEAN, FALSE);
  EXCEPTION
    WHEN others THEN
      v_group_by_service := FALSE;
  END;

  BEGIN
    v_group_by_route := COALESCE((v_policy->>'group_by_route')::BOOLEAN, FALSE);
  EXCEPTION
    WHEN others THEN
      v_group_by_route := FALSE;
  END;

  BEGIN
    v_group_by_priority := COALESCE((v_policy->>'group_by_priority')::BOOLEAN, FALSE);
  EXCEPTION
    WHEN others THEN
      v_group_by_priority := FALSE;
  END;

  v_service_match_field := lower(COALESCE(NULLIF(v_policy->>'service_match_field', ''), 'service_level_or_type'));
  IF v_service_match_field NOT IN ('service_level', 'service_type', 'service_level_or_type') THEN
    v_service_match_field := 'service_level_or_type';
  END IF;

  v_route_key_paths := NULLIF(btrim(COALESCE(v_policy->>'route_key_paths', '')), '');

  IF jsonb_typeof(v_policy->'priority_bands') = 'array' THEN
    v_priority_bands := v_policy->'priority_bands';
  END IF;

  BEGIN
    v_expires_minutes := NULLIF(v_policy->>'expires_in_minutes', '')::INT;
  EXCEPTION
    WHEN others THEN
      v_expires_minutes := NULL;
  END;

  BEGIN
    v_capacity_override := NULLIF(v_policy->>'capacity_count', '')::INT;
  EXCEPTION
    WHEN others THEN
      v_capacity_override := NULL;
  END;

  v_basket_type := NULLIF(v_policy->>'basket_type', '');

  -- Default basket_type from lookup when policy doesn't specify.
  IF v_basket_type IS NULL THEN
    SELECT lv.value
    INTO v_default_basket_type
    FROM public.lookup_definitions ld
    JOIN public.lookup_values lv ON lv.lookup_definition_id = ld.id
    WHERE ld.category = 'basket_type'
      AND lv.status = 'active'
      AND lv.is_default = TRUE
      AND (lv.effective_from IS NULL OR lv.effective_from <= now())
      AND (lv.effective_until IS NULL OR lv.effective_until > now())
    ORDER BY lv.sort_order NULLS LAST, lv.value
    LIMIT 1;

    IF v_default_basket_type IS NOT NULL THEN
      v_basket_type := v_default_basket_type;
    END IF;
  END IF;

  -- Open states (policy array) else default state from lookup.
  IF v_policy ? 'open_states' AND jsonb_typeof(v_policy->'open_states') = 'array' THEN
    SELECT array_agg(btrim(value))
    INTO v_open_states
    FROM jsonb_array_elements_text(v_policy->'open_states') AS value
    WHERE btrim(value) <> '';
  END IF;

  IF v_open_states IS NULL OR array_length(v_open_states, 1) IS NULL THEN
    SELECT lv.value
    INTO v_default_state
    FROM public.lookup_definitions ld
    JOIN public.lookup_values lv ON lv.lookup_definition_id = ld.id
    WHERE ld.category = 'basket_state'
      AND lv.status = 'active'
      AND lv.is_default = TRUE
      AND (lv.effective_from IS NULL OR lv.effective_from <= now())
      AND (lv.effective_until IS NULL OR lv.effective_until > now())
    ORDER BY lv.sort_order NULLS LAST, lv.value
    LIMIT 1;

    IF v_default_state IS NULL THEN
      SELECT lv.value
      INTO v_default_state
      FROM public.lookup_definitions ld
      JOIN public.lookup_values lv ON lv.lookup_definition_id = ld.id
      WHERE ld.category = 'basket_state'
        AND lv.status = 'active'
        AND (lv.effective_from IS NULL OR lv.effective_from <= now())
        AND (lv.effective_until IS NULL OR lv.effective_until > now())
      ORDER BY lv.sort_order NULLS LAST, lv.value
      LIMIT 1;
    END IF;

    IF v_default_state IS NOT NULL THEN
      v_open_states := ARRAY[v_default_state];
    END IF;
  END IF;

  SELECT s.zone_id,
         NULLIF(btrim(s.service_type), ''),
         NULLIF(btrim(s.service_level), ''),
         s.priority_score,
         COALESCE(s.metadata, '{}'::jsonb)
    INTO v_shipment_zone_id,
         v_ship_service_type,
         v_ship_service_level,
         v_ship_priority_score,
         v_ship_metadata
    FROM public.shipments s
   WHERE s.id = v_ctx.shipment_id
     AND s.client_id = v_ctx.client_id
   LIMIT 1;

  -- Determine zone_id: prefer context patch, fallback to shipment row.
  BEGIN
    v_zone_id := public.workflow_run_record_id_v1(p_run, 'public.zones', v_context #>> '{routing,zone_id}');
  EXCEPTION
    WHEN others THEN
      v_zone_id := NULL;
  END;

  IF v_zone_id IS NULL THEN
    BEGIN
      v_zone_id := public.workflow_run_record_id_v1(p_run, 'public.zones', v_context #>> '{shipment,zone_id}');
    EXCEPTION
      WHEN others THEN
        v_zone_id := NULL;
    END;
  END IF;

  IF v_zone_id IS NULL THEN
    v_zone_id := v_shipment_zone_id;
  END IF;

  IF NOT v_enabled THEN
    v_reason := 'policy_disabled';
    v_response.status := 'completed';
    v_response.operation_result := jsonb_strip_nulls(jsonb_build_object('assigned', FALSE, 'reason', v_reason));
    RETURN v_response;
  END IF;

  -- Record settings provenance when available.
  IF v_has_policy_row AND v_policy_row.settings_id IS NOT NULL THEN
    v_settings_resolution_id := public.log_settings_resolution(
      p_organization_id := v_ctx.organization_id,
      p_category := 'basket_policy',
      p_winning_scope_type := COALESCE(v_policy_row.scope_type, 'global'),
      p_winning_scope_id := v_policy_row.scope_id,
      p_winning_settings_id := v_policy_row.settings_id,
      p_winning_settings_version_id := v_policy_row.settings_version_id,
      p_winning_version := COALESCE(v_policy_row.version, 1),
      p_scope_path := COALESCE(v_policy_row.scope_path, '[]'::jsonb),
      p_inputs := jsonb_strip_nulls(jsonb_build_object(
        'workflow_run_id', p_step.workflow_run_id,
        'workflow_step_id', p_step.id,
        'shipment_id', v_ctx.shipment_id,
        'shipment_client_id', v_ctx.client_id,
        'zone_id', v_zone_id,
        'service_type', v_ship_service_type,
        'service_level', v_ship_service_level,
        'priority_score', v_ship_priority_score,
        'policy_context', v_policy_ctx
      )),
      p_merge_notes := NULL
    );
  END IF;

  IF v_require_zone AND v_zone_id IS NULL THEN
    v_reason := 'zone_missing';
  END IF;

  IF v_reason IS NULL AND v_group_by_branch THEN
    v_sort_branch_id := public.resolve_branch_id_for_zone(v_zone_id);
    IF v_sort_branch_id IS NULL THEN
      v_reason := 'branch_missing';
    END IF;
  END IF;

  IF v_reason IS NULL AND v_group_by_service THEN
    v_sort_service_key := CASE v_service_match_field
      WHEN 'service_level' THEN v_ship_service_level
      WHEN 'service_type' THEN v_ship_service_type
      ELSE COALESCE(v_ship_service_level, v_ship_service_type)
    END;

    IF v_sort_service_key IS NULL THEN
      v_reason := 'service_missing';
    ELSIF v_sort_branch_id IS NOT NULL AND v_service_match_field <> 'service_type' THEN
      SELECT sl.id
        INTO v_service_level_id
        FROM public.service_levels sl
       WHERE sl.organization_id = v_ctx.organization_id
         AND sl.is_active IS TRUE
         AND sl.key = v_sort_service_key
       ORDER BY sl.created_at DESC, sl.id
       LIMIT 1;

      IF v_service_level_id IS NOT NULL THEN
        SELECT EXISTS (
          SELECT 1
            FROM public.service_offerings so
           WHERE so.branch_id = v_sort_branch_id
             AND so.service_level_id = v_service_level_id
             AND so.is_active IS TRUE
             AND so.effective_from <= v_now
             AND (so.effective_to IS NULL OR so.effective_to > v_now)
             AND (so.zone_id IS NULL OR so.zone_id = v_zone_id)
        )
          INTO v_has_service_offering;

        IF NOT v_has_service_offering THEN
          v_reason := 'branch_service_unavailable';
        END IF;
      END IF;
    END IF;
  END IF;

  IF v_reason IS NULL AND v_group_by_route THEN
    IF v_route_key_paths IS NULL THEN
      v_reason := 'route_policy_missing';
    ELSE
      v_sort_route_key := NULLIF(btrim(COALESCE(workflow_handlers.resolve_path_text(v_context, v_route_key_paths), '')), '');
      IF v_sort_route_key IS NULL THEN
        v_reason := 'route_missing';
      END IF;
    END IF;
  END IF;

  IF v_reason IS NULL AND v_group_by_priority THEN
    IF v_ship_priority_score IS NULL THEN
      v_reason := 'priority_missing';
    ELSIF jsonb_typeof(v_priority_bands) IS DISTINCT FROM 'array'
       OR jsonb_array_length(v_priority_bands) = 0 THEN
      v_reason := 'priority_policy_missing';
    ELSE
      FOR v_priority_band IN
        SELECT value FROM jsonb_array_elements(v_priority_bands)
      LOOP
        v_candidate_priority_key := NULLIF(btrim(COALESCE(v_priority_band->>'key', '')), '');
        IF v_candidate_priority_key IS NULL THEN
          CONTINUE;
        END IF;

        BEGIN
          v_priority_min := NULLIF(v_priority_band->>'min_score', '')::NUMERIC;
        EXCEPTION
          WHEN others THEN
            v_priority_min := NULL;
        END;

        BEGIN
          v_priority_max := NULLIF(v_priority_band->>'max_score', '')::NUMERIC;
        EXCEPTION
          WHEN others THEN
            v_priority_max := NULL;
        END;

        IF (v_priority_min IS NULL OR v_ship_priority_score >= v_priority_min)
           AND (v_priority_max IS NULL OR v_ship_priority_score <= v_priority_max) THEN
          v_sort_priority_key := v_candidate_priority_key;
          EXIT;
        END IF;
      END LOOP;

      IF v_sort_priority_key IS NULL THEN
        v_reason := 'priority_bucket_missing';
      END IF;
    END IF;
  END IF;

  IF v_reason IS NOT NULL THEN
    PERFORM public.log_decision(
      p_organization_id := v_ctx.organization_id,
      p_decision_category := 'settings_resolution',
      p_resource_type := 'shipment',
      p_resource_id := v_ctx.shipment_id,
      p_decision_point := 'basket_assign',
      p_decision_outcome := 'skipped',
      p_performed_by_system := 'workflow_engine',
      p_correlation_id := NULL,
      p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
        'reason', v_reason,
        'policy', v_policy,
        'zone_id', v_zone_id,
        'sort_branch_id', v_sort_branch_id,
        'sort_service_key', v_sort_service_key,
        'sort_route_key', v_sort_route_key,
        'sort_priority_key', v_sort_priority_key,
        'settings_resolution_id', v_settings_resolution_id
      )),
      p_decision_reason := v_reason,
      p_settings_resolution_id := v_settings_resolution_id
    );

    v_response.status := 'completed';
    v_response.operation_result := jsonb_strip_nulls(jsonb_build_object(
      'assigned', FALSE,
      'reason', v_reason,
      'zone_id', v_zone_id,
      'sort_branch_id', v_sort_branch_id,
      'sort_service_key', v_sort_service_key,
      'sort_route_key', v_sort_route_key,
      'sort_priority_key', v_sort_priority_key,
      'settings_resolution_id', v_settings_resolution_id
    ));
    RETURN v_response;
  END IF;

  -- Idempotency: already assigned (active membership).
  SELECT bi.basket_id
  INTO v_existing_basket_id
  FROM public.basket_items bi
  JOIN public.baskets b ON b.id = bi.basket_id
  WHERE bi.shipment_id = v_ctx.shipment_id
    AND bi.shipment_client_id = v_ctx.client_id
    AND bi.removed_at IS NULL
    AND b.organization_id = v_ctx.organization_id
  ORDER BY bi.added_at DESC
  LIMIT 1;

  IF v_existing_basket_id IS NOT NULL THEN
    v_reason := 'already_assigned';
    v_response.status := 'completed';
    v_response.operation_result := jsonb_strip_nulls(jsonb_build_object(
      'assigned', TRUE,
      'basket_id', v_existing_basket_id,
      'reason', v_reason,
      'sort_branch_id', v_sort_branch_id,
      'sort_service_key', v_sort_service_key,
      'sort_route_key', v_sort_route_key,
      'sort_priority_key', v_sort_priority_key,
      'settings_resolution_id', v_settings_resolution_id
    ));
    v_response.context_patch := jsonb_strip_nulls(jsonb_build_object(
      'basket', jsonb_strip_nulls(jsonb_build_object(
        'basket_id', v_existing_basket_id,
        'sort_branch_id', v_sort_branch_id,
        'sort_service_key', v_sort_service_key,
        'sort_route_key', v_sort_route_key,
        'sort_priority_key', v_sort_priority_key
      ))
    ));
    RETURN v_response;
  END IF;

  v_expires_at := CASE
    WHEN v_expires_minutes IS NOT NULL AND v_expires_minutes > 0 THEN v_now + make_interval(mins => v_expires_minutes)
    ELSE NULL
  END;

  -- Prefer an open basket with the same resolved sort dimensions, otherwise create one.
  SELECT b.id
  INTO v_basket_id
  FROM public.baskets b
  WHERE b.organization_id = v_ctx.organization_id
    AND (v_zone_id IS NULL OR b.zone_id = v_zone_id)
    AND (v_basket_type IS NULL OR b.basket_type = v_basket_type)
    AND (v_open_states IS NULL OR b.state = ANY(v_open_states))
    AND (b.expires_at IS NULL OR b.expires_at > v_now)
    AND (b.capacity_count IS NULL OR b.current_count < b.capacity_count)
    AND b.sort_branch_id IS NOT DISTINCT FROM v_sort_branch_id
    AND b.sort_service_key IS NOT DISTINCT FROM v_sort_service_key
    AND b.sort_route_key IS NOT DISTINCT FROM v_sort_route_key
    AND b.sort_priority_key IS NOT DISTINCT FROM v_sort_priority_key
  ORDER BY b.updated_at DESC NULLS LAST, b.created_at DESC, b.id
  LIMIT 1;

  IF v_basket_id IS NULL AND v_create_if_missing THEN
    INSERT INTO public.baskets (
      organization_id,
      zone_id,
      basket_type,
      capacity_count,
      expires_at,
      sort_branch_id,
      sort_service_key,
      sort_route_key,
      sort_priority_key
    )
    VALUES (
      v_ctx.organization_id,
      v_zone_id,
      v_basket_type,
      v_capacity_override,
      v_expires_at,
      v_sort_branch_id,
      v_sort_service_key,
      v_sort_route_key,
      v_sort_priority_key
    )
    RETURNING id INTO v_basket_id;
  END IF;

  IF v_basket_id IS NULL THEN
    v_reason := 'no_basket_available';
    v_response.status := 'completed';
    v_response.operation_result := jsonb_strip_nulls(jsonb_build_object(
      'assigned', FALSE,
      'reason', v_reason,
      'zone_id', v_zone_id,
      'sort_branch_id', v_sort_branch_id,
      'sort_service_key', v_sort_service_key,
      'sort_route_key', v_sort_route_key,
      'sort_priority_key', v_sort_priority_key,
      'settings_resolution_id', v_settings_resolution_id
    ));
    RETURN v_response;
  END IF;

  BEGIN
    INSERT INTO public.basket_items (basket_id, shipment_id, shipment_client_id)
    VALUES (v_basket_id, v_ctx.shipment_id, v_ctx.client_id);

    v_assigned := TRUE;
    v_reason := 'assigned';
  EXCEPTION
    WHEN unique_violation THEN
      -- Concurrent insert: resolve to existing assignment.
      SELECT bi.basket_id
      INTO v_existing_basket_id
      FROM public.basket_items bi
      WHERE bi.shipment_id = v_ctx.shipment_id
        AND bi.shipment_client_id = v_ctx.client_id
        AND bi.removed_at IS NULL
      ORDER BY bi.added_at DESC
      LIMIT 1;

      v_basket_id := COALESCE(v_existing_basket_id, v_basket_id);
      v_assigned := v_existing_basket_id IS NOT NULL;
      v_reason := CASE WHEN v_assigned THEN 'already_assigned' ELSE 'unique_violation' END;
    WHEN raise_exception THEN
      v_assigned := FALSE;
      v_reason := SQLERRM;
    WHEN others THEN
      v_assigned := FALSE;
      v_reason := SQLERRM;
  END;

  IF v_assigned THEN
    INSERT INTO public.shipment_actions (
      id,
      shipment_id,
      organization_id,
      client_id,
      action_type,
      action_category,
      action_data,
      timestamp,
      created_at,
      performed_by_system
    )
    VALUES (
      gen_random_uuid(),
      v_ctx.shipment_id,
      v_ctx.organization_id,
      v_ctx.client_id,
      'basket_assigned',
      'operational',
      jsonb_strip_nulls(jsonb_build_object(
        'basket_id', v_basket_id,
        'zone_id', v_zone_id,
        'sort_branch_id', v_sort_branch_id,
        'sort_service_key', v_sort_service_key,
        'sort_route_key', v_sort_route_key,
        'sort_priority_key', v_sort_priority_key,
        'workflow_run_id', p_step.workflow_run_id
      )),
      v_now,
      v_now,
      'workflow_engine'
    );
  END IF;

  v_step_decision := jsonb_strip_nulls(jsonb_build_object(
    'assigned', v_assigned,
    'basket_id', CASE WHEN v_assigned THEN v_basket_id ELSE NULL END,
    'zone_id', v_zone_id,
    'basket_type', v_basket_type,
    'open_states', v_open_states,
    'sort_branch_id', v_sort_branch_id,
    'sort_service_key', v_sort_service_key,
    'sort_route_key', v_sort_route_key,
    'sort_priority_key', v_sort_priority_key,
    'reason', v_reason
  ));

  PERFORM public.log_decision(
    p_organization_id := v_ctx.organization_id,
    p_decision_category := 'settings_resolution',
    p_resource_type := 'shipment',
    p_resource_id := v_ctx.shipment_id,
    p_decision_point := 'basket_assign',
    p_decision_outcome := CASE WHEN v_assigned THEN 'assigned' ELSE 'failed' END,
    p_performed_by_system := 'workflow_engine',
    p_correlation_id := NULL,
    p_decision_inputs := v_step_decision,
    p_decision_reason := v_reason,
    p_settings_resolution_id := v_settings_resolution_id
  );

  v_response.status := 'completed';
  v_response.operation_result := jsonb_strip_nulls(jsonb_build_object(
    'assigned', v_assigned,
    'basket_id', CASE WHEN v_assigned THEN v_basket_id ELSE NULL END,
    'zone_id', v_zone_id,
    'sort_branch_id', v_sort_branch_id,
    'sort_service_key', v_sort_service_key,
    'sort_route_key', v_sort_route_key,
    'sort_priority_key', v_sort_priority_key,
    'reason', v_reason,
    'settings_resolution_id', v_settings_resolution_id
  ));

  v_response.context_patch := jsonb_strip_nulls(jsonb_build_object(
    'basket', jsonb_strip_nulls(jsonb_build_object(
      'basket_id', CASE WHEN v_assigned THEN v_basket_id ELSE NULL END,
      'zone_id', v_zone_id,
      'sort_branch_id', v_sort_branch_id,
      'sort_service_key', v_sort_service_key,
      'sort_route_key', v_sort_route_key,
      'sort_priority_key', v_sort_priority_key
    ))
  ));

  RETURN v_response;
END;
$function$;

CREATE OR REPLACE FUNCTION workflow_handlers.execute_manual_review_resolve_v1(p_step workflow_run_steps, p_run workflow_runs, p_operation_result jsonb DEFAULT '{}'::jsonb)
 RETURNS workflow_handler_response
 LANGUAGE plpgsql
 SET search_path TO 'public', 'workflow_handlers', 'pg_temp'
AS $function$
DECLARE
    v_ctx JSONB := COALESCE(p_run.context, '{}'::jsonb);
    v_org UUID := COALESCE(NULLIF(v_ctx->>'organization_id', '')::UUID, current_user_org_id());
    v_task_id UUID;
    v_task_id_text TEXT := COALESCE(
        p_operation_result->>'manual_review_task_id',
        p_step.operation_result->>'manual_review_task_id',
        v_ctx->>'manual_review_task_id'
    );
    v_resolution TEXT := COALESCE(NULLIF(p_operation_result->>'resolution_notes', ''), p_step.metadata->>'resolution_notes');
    v_assigned_to UUID;
    v_policy_row RECORD;
    v_defaults JSONB;
    v_poll_seconds INT := NULL;
    v_poll_min INT := NULL;
    v_poll_max INT := NULL;
    v_resp workflow_handler_response;
BEGIN
    PERFORM set_config('search_path', 'public, workflow_handlers, pg_temp', true);

    IF v_task_id_text IS NOT NULL AND btrim(v_task_id_text) <> '' THEN
        v_task_id := v_task_id_text::UUID;
    END IF;
    IF v_task_id IS NULL THEN
        RAISE EXCEPTION 'manual_review_resolve: manual_review_task_id missing';
    END IF;

    SELECT assigned_to
    INTO v_assigned_to
    FROM manual_review_tasks
    WHERE id = public.workflow_run_record_id_v1(p_run, 'public.manual_review_tasks', v_task_id::text);

    IF v_assigned_to IS NULL THEN
        SELECT *
          INTO v_policy_row
          FROM public.resolve_settings_row_from_context('workflow_defaults', v_ctx)
         LIMIT 1;
        v_defaults := v_policy_row.value;
        IF v_defaults IS NULL THEN
          v_defaults := public.resolve_settings('workflow_defaults', 'global', NULL);
        END IF;
        IF v_defaults IS NULL THEN
          RAISE EXCEPTION 'workflow_defaults_missing';
        END IF;

        BEGIN
          v_poll_seconds := NULLIF(v_defaults->>'poll_seconds', '')::INT;
        EXCEPTION
          WHEN others THEN
            v_poll_seconds := NULL;
        END;
        IF v_poll_seconds IS NULL THEN
          RAISE EXCEPTION 'workflow_defaults.poll_seconds missing';
        END IF;

        BEGIN
          v_poll_min := NULLIF(v_defaults->>'poll_seconds_min', '')::INT;
        EXCEPTION
          WHEN others THEN
            v_poll_min := NULL;
        END;
        BEGIN
          v_poll_max := NULLIF(v_defaults->>'poll_seconds_max', '')::INT;
        EXCEPTION
          WHEN others THEN
            v_poll_max := NULL;
        END;

        v_poll_min := COALESCE(v_poll_min, v_poll_seconds);
        v_poll_max := COALESCE(v_poll_max, v_poll_seconds);
        v_poll_seconds := LEAST(GREATEST(v_poll_seconds, v_poll_min), v_poll_max);

        v_resp.status := 'pending';
        v_resp.retry_attempt := LEAST(p_step.retry_attempt + 1, p_step.max_retries);
        v_resp.next_run_at := now() + make_interval(secs => v_poll_seconds);
        v_resp.operation_result := jsonb_strip_nulls(jsonb_build_object(
          'resolved', FALSE,
          'reason', 'assigned_to_missing',
          'next_poll_seconds', v_poll_seconds
        ));
        RETURN v_resp;
    END IF;

    UPDATE manual_review_tasks
    SET status = 'resolved',
        resolution_notes = COALESCE(v_resolution, resolution_notes),
        resolved_at = now(),
        updated_at = now()
    WHERE id = public.workflow_run_record_id_v1(p_run, 'public.manual_review_tasks', v_task_id::text);

    PERFORM log_decision(
        p_organization_id := v_org,
        p_decision_category := 'manual_review',
        p_resource_type := 'manual_review_task',
        p_resource_id := v_task_id,
        p_decision_point := 'resolve_task',
        p_decision_outcome := 'resolved',
        p_performed_by_system := 'workflow_engine',
        p_correlation_id := NULL,
        p_decision_inputs := jsonb_build_object('resolution_notes', v_resolution),
        p_decision_reason := NULL
    );

    v_resp.status := 'completed';
    v_resp.operation_result := jsonb_build_object('manual_review_task_id', v_task_id, 'resolution_notes', v_resolution);
    RETURN v_resp;
END;
$function$;

CREATE OR REPLACE FUNCTION workflow_handlers.execute_manual_review_wait_v1(p_step workflow_run_steps, p_run workflow_runs, p_operation_result jsonb DEFAULT '{}'::jsonb)
 RETURNS workflow_handler_response
 LANGUAGE plpgsql
AS $function$
DECLARE
    v_ctx JSONB := COALESCE(p_run.context, '{}'::jsonb);
    v_task_id_text TEXT := COALESCE(
      p_operation_result->>'manual_review_task_id',
      p_step.operation_result->>'manual_review_task_id',
      v_ctx->>'manual_review_task_id'
    );
    v_task_id UUID;
    v_poll_seconds INT := COALESCE(NULLIF(p_step.metadata->>'poll_interval_seconds', '')::INT, 60);
    v_task public.manual_review_tasks%ROWTYPE;
    v_resp workflow_handler_response;
BEGIN
    IF v_task_id_text IS NOT NULL AND btrim(v_task_id_text) <> '' THEN
        v_task_id := v_task_id_text::UUID;
    END IF;
    IF v_task_id IS NULL THEN
        RAISE EXCEPTION 'manual_review_wait: manual_review_task_id missing (workflow_run_id=% step_id=%)', p_run.id, p_step.id;
    END IF;

    SELECT * INTO v_task FROM public.manual_review_tasks mrt WHERE mrt.id = public.workflow_run_record_id_v1(p_run, 'public.manual_review_tasks', v_task_id::text);
    IF NOT FOUND THEN
        RAISE EXCEPTION 'manual_review_wait: manual_review_task_id % not found', v_task_id;
    END IF;

    IF v_task.metadata ? 'workflow_run_id'
       AND NULLIF(v_task.metadata->>'workflow_run_id', '')::UUID IS DISTINCT FROM p_run.id THEN
        RAISE EXCEPTION 'manual_review_wait: task % does not belong to workflow_run_id=%', v_task_id, p_run.id;
    END IF;

    IF v_poll_seconds < 0 THEN
      v_poll_seconds := 60;
    END IF;

    IF v_task.status <> 'resolved' THEN
        v_resp.status := 'pending';
        v_resp.next_run_at := now() + make_interval(secs => v_poll_seconds);
        v_resp.operation_result := jsonb_build_object('manual_review_task_id', v_task_id);
        RETURN v_resp;
    END IF;

    IF v_task.resolution_outcome IS NULL OR v_task.resolution_outcome NOT IN ('approved', 'rejected') THEN
        v_resp.status := 'failed';
        v_resp.last_error := 'manual_review_wait: resolved without supported resolution_outcome';
        v_resp.operation_result := jsonb_strip_nulls(jsonb_build_object(
          'manual_review_task_id', v_task_id,
          'resolution_outcome', v_task.resolution_outcome,
          'resolution_notes', v_task.resolution_notes
        ));
        RETURN v_resp;
    END IF;

    IF v_task.resolution_outcome = 'rejected'
       AND NOT COALESCE(p_step.metadata @> '{"complete_on_rejected":true}'::jsonb, false) THEN
        v_resp.status := 'failed';
        v_resp.last_error := COALESCE(v_task.resolution_notes, 'manual_review rejected');
        v_resp.operation_result := jsonb_strip_nulls(jsonb_build_object(
          'manual_review_task_id', v_task_id,
          'resolution_outcome', v_task.resolution_outcome,
          'resolution_notes', v_task.resolution_notes,
          'resolved_by', v_task.resolved_by,
          'resolved_at', v_task.resolved_at
        ));
        RETURN v_resp;
    END IF;

    v_resp.status := 'completed';
    v_resp.operation_result := jsonb_strip_nulls(jsonb_build_object(
      'manual_review_task_id', v_task_id,
      'resolution_outcome', v_task.resolution_outcome,
      'resolution_notes', v_task.resolution_notes,
      'resolved_by', v_task.resolved_by,
      'resolved_at', v_task.resolved_at
    ));
    v_resp.context_patch := jsonb_strip_nulls(jsonb_build_object(
      'manual_review', jsonb_build_object(
        'task_id', v_task_id,
        'outcome', v_task.resolution_outcome,
        'resolved_by', v_task.resolved_by,
        'resolved_at', v_task.resolved_at,
        'resolution_notes', v_task.resolution_notes
      )
    ));
    RETURN v_resp;
END;
$function$;

CREATE OR REPLACE FUNCTION workflow_handlers.execute_wait_for_workflow_v1(p_step workflow_run_steps, p_run workflow_runs, p_operation_result jsonb DEFAULT '{}'::jsonb)
 RETURNS workflow_handler_response
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'workflow_handlers', 'extensions', 'pg_temp'
AS $function$
DECLARE
    v_metadata JSONB := COALESCE(p_step.metadata, '{}'::jsonb);
    v_child_run_id UUID;
    v_child_run_id_metadata UUID;
    v_child_run workflow_runs%ROWTYPE;
    v_poll_seconds INT := NULL;
    v_poll_default INT := NULL;
    v_poll_min INT := NULL;
    v_poll_max INT := NULL;
    v_max_wait_seconds INT := COALESCE(NULLIF(v_metadata->>'max_wait_seconds', '')::INT, 900);
    v_elapsed_seconds INT := 0;
    v_policy_row RECORD;
    v_defaults JSONB;
    v_response workflow_handler_response;
    v_now TIMESTAMPTZ := now();
BEGIN
    PERFORM set_config('search_path', 'public, pg_temp', true);

    SELECT *
      INTO v_policy_row
      FROM public.resolve_settings_row_from_context('workflow_defaults', COALESCE(p_run.context, '{}'::jsonb))
     LIMIT 1;
    v_defaults := v_policy_row.value;
    IF v_defaults IS NULL THEN
      v_defaults := public.resolve_settings('workflow_defaults', 'global', NULL);
    END IF;

    BEGIN
      v_poll_seconds := NULLIF(v_metadata->>'poll_interval_seconds', '')::INT;
    EXCEPTION
      WHEN others THEN
        v_poll_seconds := NULL;
    END;
    BEGIN
      v_poll_default := NULLIF(v_defaults->>'poll_seconds', '')::INT;
    EXCEPTION
      WHEN others THEN
        v_poll_default := NULL;
    END;
    BEGIN
      v_poll_min := NULLIF(v_defaults->>'poll_seconds_min', '')::INT;
    EXCEPTION
      WHEN others THEN
        v_poll_min := NULL;
    END;
    BEGIN
      v_poll_max := NULLIF(v_defaults->>'poll_seconds_max', '')::INT;
    EXCEPTION
      WHEN others THEN
        v_poll_max := NULL;
    END;

    IF v_poll_seconds IS NULL THEN
      v_poll_seconds := COALESCE(v_poll_min, v_poll_default, 30);
    END IF;
    v_poll_min := COALESCE(v_poll_min, v_poll_seconds);
    v_poll_max := COALESCE(v_poll_max, v_poll_seconds);
    v_poll_seconds := LEAST(GREATEST(v_poll_seconds, v_poll_min), v_poll_max);

    SELECT
        (operation_result->>'child_workflow_run_id')::UUID,
        (metadata->>'child_workflow_run_id')::UUID
    INTO v_child_run_id, v_child_run_id_metadata
    FROM workflow_run_steps
    WHERE workflow_run_id = p_step.workflow_run_id
      AND sequence_order < p_step.sequence_order
      AND handler_key = 'start_workflow'
    ORDER BY sequence_order DESC
    LIMIT 1;

    IF v_child_run_id IS NULL THEN
        v_child_run_id := COALESCE(
            NULLIF(v_metadata->>'child_workflow_run_id', '')::UUID,
            NULLIF(p_operation_result->>'child_workflow_run_id', '')::UUID,
            NULLIF(p_run.context->>'latest_child_workflow_run_id', '')::UUID
        );
    END IF;

    IF v_child_run_id IS NULL THEN
        v_child_run_id := v_child_run_id_metadata;
    END IF;

    IF v_child_run_id IS NULL THEN
        SELECT id
        INTO v_child_run_id
        FROM workflow_runs
        WHERE metadata->>'started_by_run_id' = p_step.workflow_run_id::TEXT
          AND metadata->>'started_by_step_id' = p_step.workflow_template_step_id::TEXT
        ORDER BY created_at DESC
        LIMIT 1;
    END IF;

    IF v_child_run_id IS NULL THEN
        RAISE EXCEPTION 'execute_wait_for_workflow_v1: child workflow run id missing for step %', p_step.id;
    END IF;

    SELECT * INTO v_child_run FROM workflow_runs WHERE id = public.workflow_run_record_id_v1(p_run, 'public.workflow_runs', v_child_run_id::text);

    IF NOT FOUND THEN
        RAISE EXCEPTION 'execute_wait_for_workflow_v1: child workflow run % not found', v_child_run_id;
    END IF;

    IF p_step.operation_started_at IS NOT NULL THEN
        v_elapsed_seconds := GREATEST(0, (extract(epoch FROM (v_now - p_step.operation_started_at)))::INT);
    END IF;

    IF v_child_run.workflow_status = 'completed' THEN
        v_response.status := 'completed';
        v_response.operation_result := jsonb_build_object(
            'child_workflow_run_id', v_child_run_id,
            'status', v_child_run.workflow_status,
            'completed_at', v_child_run.completed_at
        );
        v_response.context_patch := jsonb_build_object(
            'latest_child_workflow_status', jsonb_build_object(
                'workflow_run_id', v_child_run_id,
                'status', v_child_run.workflow_status,
                'completed_at', v_child_run.completed_at
            )
        );
        RETURN v_response;
    ELSIF v_child_run.workflow_status IN ('failed', 'cancelled') THEN
        v_response.status := 'failed';
        v_response.workflow_status := 'failed';
        v_response.last_error := COALESCE(v_child_run.failure_reason, 'child_workflow_failed');
        v_response.operation_result := jsonb_build_object(
            'child_workflow_run_id', v_child_run_id,
            'status', v_child_run.workflow_status,
            'failure_reason', v_child_run.failure_reason
        );
        RETURN v_response;
    ELSIF v_elapsed_seconds >= v_max_wait_seconds THEN
        v_response.status := 'failed';
        v_response.workflow_status := 'failed';
        v_response.last_error := 'child_workflow_timeout';
        v_response.operation_result := jsonb_build_object(
            'child_workflow_run_id', v_child_run_id,
            'status', v_child_run.workflow_status,
            'timeout_seconds', v_max_wait_seconds
        );
        RETURN v_response;
    ELSE
        v_response.status := 'pending';
        v_response.retry_attempt := LEAST(p_step.retry_attempt + 1, p_step.max_retries);
        v_response.next_run_at := v_now + make_interval(secs => v_poll_seconds);
        v_response.operation_result := jsonb_build_object(
            'child_workflow_run_id', v_child_run_id,
            'status', v_child_run.workflow_status,
            'next_poll_seconds', v_poll_seconds
        );
        RETURN v_response;
    END IF;
END;
$function$;

COMMIT;
