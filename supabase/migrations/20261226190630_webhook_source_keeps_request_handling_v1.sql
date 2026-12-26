-- Saving a webhook source keeps how it replies, where it finds the request ID and which create workflow it starts.
--
-- Every save of an enabled source rebuilt its ingest policy, so changing only the name put "accepted_async",
-- "Idempotency-Key" and "event.id" back over what a person had chosen under Request handling, and the same for the
-- workflow of a create request. Both functions that rebuild the policy now keep those parts when the source already
-- has a policy of its own. A source without one still gets the defaults, a missing or retired workflow is still
-- replaced, and cancel and reschedule requests still use the built-in workflows. So is one the source may not use
-- (workflow_template_available_v1) and one that does not create shipments: normalize_settings_value_v1 checks that on
-- every save of this policy (workflow_template_supports_shipment_intent_v1), the Request handling form included.
--
-- Bodies start from the live definitions of 20261130203609 and 202606042055. No signature changes.
-- Effective grants: ensure_webhook_source_plugin_binding_v1 is for service_role, as before.
-- repair_integration_plugin_webhook_policy_v1 keeps the grants it has (anon, authenticated, service_role; the
-- browser cannot reach the public schema). webhook_source_keep_policy_v1 is for postgres alone.
BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE FUNCTION public.webhook_source_keep_policy_v1(p_webhook_source_id uuid, p_policy jsonb, p_intent text)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_own jsonb;
  v_policy jsonb := p_policy;
  v_source public.webhook_sources%ROWTYPE;
  v_entry uuid;
  v_followup uuid;
BEGIN
  SELECT public.normalize_webhook_policy_workflow_v1(s.cached_value) INTO v_own
    FROM public.settings s
   WHERE s.category = 'webhook_ingest_policy' AND s.scope_type = 'source' AND s.scope_id = p_webhook_source_id;
  IF v_own IS NULL THEN
    RETURN v_policy;
  END IF;

  IF NULLIF(v_own#>>'{ack,mode}', '') IS NOT NULL THEN
    v_policy := jsonb_set(v_policy, '{ack}', v_own->'ack'
      || jsonb_strip_nulls(jsonb_build_object('response_mapping_id', v_policy#>'{ack,response_mapping_id}')));
  END IF;
  IF jsonb_typeof(v_own#>'{validation,idempotency}') = 'object' THEN
    v_policy := jsonb_set(v_policy, '{validation,idempotency}', v_own#>'{validation,idempotency}');
  END IF;
  IF p_intent = 'shipment.create' AND v_own#>>'{workflow,intent}' = p_intent THEN
    SELECT * INTO v_source FROM public.webhook_sources ws WHERE ws.id = p_webhook_source_id;
    v_entry := public.resolve_active_workflow_template_ref_v1(COALESCE(
      NULLIF(v_own#>>'{workflow,template_id}', ''), v_own#>>'{workflow,template_name}'));
    v_followup := public.resolve_active_workflow_template_ref_v1(COALESCE(
      NULLIF(v_own#>>ARRAY['workflow', 'templates_by_intent', p_intent, 'template_id'], ''),
      v_own#>>ARRAY['workflow', 'templates_by_intent', p_intent, 'template_name']));
  END IF;
  IF public.workflow_template_available_v1(v_entry, v_source.organization_id, NULL, v_source.sender_id)
     AND public.workflow_template_available_v1(v_followup, v_source.organization_id, NULL, v_source.sender_id) THEN
    v_policy := jsonb_set(v_policy, '{workflow}',
      v_own->'workflow' || jsonb_build_object('notes', v_policy#>'{workflow,notes}'));
  END IF;
  RETURN v_policy;
END;
$function$;
REVOKE ALL ON FUNCTION public.webhook_source_keep_policy_v1(uuid, jsonb, text)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.webhook_source_keep_policy_v1(uuid, jsonb, text) TO postgres;

CREATE OR REPLACE FUNCTION public.repair_integration_plugin_webhook_policy_v1(p_webhook_source_id uuid, p_plugin_version_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_source public.webhook_sources%ROWTYPE;
  v_version public.integration_plugin_versions%ROWTYPE;
  v_plugin public.integration_plugins%ROWTYPE;
  v_target TEXT;
  v_intent TEXT;
  v_target_metadata JSONB := '{}'::jsonb;
  v_entry_template_ref TEXT;
  v_followup_template_ref TEXT;
  v_entry_template_id UUID;
  v_followup_template_id UUID;
  v_policy JSONB;
  v_existing_policy JSONB := '{}'::jsonb;
  v_existing_hmac JSONB := NULL;
BEGIN
  IF p_webhook_source_id IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'reason', 'missing_webhook_source_id');
  END IF;

  SELECT * INTO v_source
    FROM public.webhook_sources
   WHERE id = p_webhook_source_id
   LIMIT 1;

  IF v_source.id IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'reason', 'webhook_source_not_found');
  END IF;

  BEGIN
    SELECT public.normalize_webhook_policy_workflow_v1(COALESCE(policy, '{}'::jsonb))
      INTO v_existing_policy
      FROM public.resolve_webhook_ingest_policy(p_webhook_source_id := p_webhook_source_id)
     LIMIT 1;
  EXCEPTION
    WHEN others THEN
      v_existing_policy := '{}'::jsonb;
  END;

  IF jsonb_typeof(v_existing_policy#>'{validation,hmac}') = 'object' THEN
    v_existing_hmac := v_existing_policy#>'{validation,hmac}';
  END IF;

  IF p_plugin_version_id IS NOT NULL THEN
    SELECT * INTO v_version
      FROM public.integration_plugin_versions
     WHERE id = p_plugin_version_id
     LIMIT 1;
  END IF;

  IF v_version.id IS NULL THEN
    SELECT v.* INTO v_version
      FROM public.integration_plugin_bindings b
      JOIN public.integration_plugin_versions v ON v.id = b.plugin_version_id
     WHERE b.runtime_resource_type = 'webhook_sources'
       AND b.runtime_resource_id = p_webhook_source_id
     ORDER BY b.enabled DESC, b.created_at DESC
     LIMIT 1;
  END IF;

  IF v_version.id IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'reason', 'plugin_version_not_found');
  END IF;

  SELECT * INTO v_plugin
    FROM public.integration_plugins
   WHERE id = v_version.plugin_id
   LIMIT 1;

  -- The default onboarding source keeps the general intake policy until an explicit shipment binding exists.
  IF v_plugin.plugin_key = 'default-shipment-webhook-intake'
     AND v_version.workflow_binding = '{"template_name":"webhook_intake_v1"}'::jsonb THEN
    RETURN jsonb_build_object('ok', TRUE, 'skipped', TRUE, 'reason', 'general_onboarding_intake');
  END IF;

  v_target := lower(COALESCE(
    NULLIF(v_version.workflow_binding->>'intent', ''),
    NULLIF(v_version.mapping_config->>'target', ''),
    NULLIF(v_version.mapping_config#>>'{metadata,target}', '')
  ));
  v_intent := public.normalize_shipment_intent_v1(v_target, NULL);

  SELECT COALESCE(lv.metadata, '{}'::jsonb)
    INTO v_target_metadata
    FROM public.lookup_values lv
    JOIN public.lookup_definitions ld
      ON ld.id = lv.lookup_definition_id
   WHERE ld.category = 'mapping_target'
     AND COALESCE(lv.status, 'active') = 'active'
     AND (
       lower(lv.value) = v_target
       OR lower(COALESCE(lv.metadata->>'canonical_intent', '')) = v_intent
     )
     AND COALESCE(lv.metadata->'allowed_mapping_types', '[]'::jsonb) ? 'webhook_inbound'
   ORDER BY CASE WHEN lower(lv.value) = v_target THEN 0 ELSE 1 END,
            lv.sort_order NULLS LAST
   LIMIT 1;

  IF v_intent NOT IN ('shipment.create', 'shipment.delete', 'shipment.reschedule')
     OR COALESCE(v_target_metadata, '{}'::jsonb) = '{}'::jsonb THEN
    RETURN jsonb_build_object(
      'ok', TRUE,
      'skipped', TRUE,
      'reason', 'non_supported_webhook_mapping_target',
      'plugin_key', v_plugin.plugin_key,
      'target', v_target
    );
  END IF;

  v_followup_template_ref := NULLIF(v_target_metadata->>'workflow_template_name', '');
  IF v_followup_template_ref IS NULL THEN
    RAISE EXCEPTION 'repair_integration_plugin_webhook_policy_v1 missing mapping_target workflow_template_name for %', v_target;
  END IF;

  v_entry_template_ref := CASE
    WHEN v_intent = 'shipment.create' THEN v_followup_template_ref
    ELSE COALESCE(
      NULLIF(v_existing_policy#>>'{workflow,template_id}', ''),
      NULLIF(v_existing_policy#>>'{workflow,template_name}', ''),
      NULLIF(v_version.workflow_binding->>'template_id', ''),
      NULLIF(v_version.workflow_binding->>'template_name', ''),
      'async_provider_dispatch_v1'
    )
  END;

  v_entry_template_id := public.resolve_active_workflow_template_ref_v1(v_entry_template_ref);
  IF v_entry_template_id IS NULL
     OR NOT public.workflow_template_available_v1(
       v_entry_template_id, v_source.organization_id, NULL, v_source.sender_id) THEN
    RAISE EXCEPTION 'repair_integration_plugin_webhook_policy_v1 could not resolve entry workflow template %', v_entry_template_ref;
  END IF;

  v_followup_template_id := public.resolve_active_workflow_template_ref_v1(v_followup_template_ref);
  IF v_followup_template_id IS NULL
     OR NOT public.workflow_template_available_v1(
       v_followup_template_id, v_source.organization_id, NULL, v_source.sender_id) THEN
    RAISE EXCEPTION 'repair_integration_plugin_webhook_policy_v1 could not resolve follow-up workflow template %', v_followup_template_ref;
  END IF;

  v_policy := jsonb_build_object(
    'version', 1,
    'ack', jsonb_build_object(
      'mode', 'accepted_async',
      'status_code', 202,
      'default_headers', jsonb_build_object('content-type', 'application/json'),
      'response_mapping_id', COALESCE(
        NULLIF(v_existing_policy#>>'{ack,response_mapping_id}', ''),
        NULLIF(v_existing_policy#>>'{response,response_mapping_id}', '')
      )
    ),
    'workflow', jsonb_build_object(
      'template_id', v_entry_template_id,
      'template_name', v_entry_template_ref,
      'intent', v_intent,
      'templates_by_intent', jsonb_build_object(
        v_intent,
        jsonb_build_object(
          'template_id', v_followup_template_id::TEXT,
          'template_name', v_followup_template_ref
        )
      ),
      'notes', format(
        'plugin_id=%s plugin_version_id=%s target=%s intent=%s',
        v_plugin.id,
        v_version.id,
        v_target,
        v_intent
      )
    ),
    'validation', jsonb_strip_nulls(jsonb_build_object(
      'idempotency', jsonb_build_object(
        'header', 'Idempotency-Key',
        'body_path', 'event.id'
      ),
      'hmac', v_existing_hmac
    ))
  );

  v_policy := public.webhook_source_keep_policy_v1(p_webhook_source_id, v_policy, v_intent);
  PERFORM public.upsert_webhook_ingest_policy('source', p_webhook_source_id, v_policy);

  RETURN jsonb_build_object(
    'ok', TRUE,
    'webhook_source_id', p_webhook_source_id,
    'plugin_version_id', v_version.id,
    'canonical_intent', v_intent,
    'entry_workflow_template_id', v_entry_template_id,
    'followup_workflow_template_id', v_followup_template_id,
    'hmac_preserved', v_existing_hmac IS NOT NULL
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.repair_integration_plugin_webhook_policy_v1(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.repair_integration_plugin_webhook_policy_v1(uuid, uuid)
  TO anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.ensure_webhook_source_plugin_binding_v1(p_webhook_source_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_source public.webhook_sources%ROWTYPE;
  v_mapping public.mapping_configs%ROWTYPE;
  v_version public.integration_plugin_versions%ROWTYPE;
  v_plugin public.integration_plugins%ROWTYPE;
  v_candidate_version_id UUID;
  v_mapping_key_version TEXT;
  v_binding_id UUID;
  v_repair JSONB := '{}'::jsonb;
  v_target TEXT;
  v_canonical_intent TEXT;
  v_target_metadata JSONB := '{}'::jsonb;
  v_entry_template_ref TEXT;
  v_followup_template_ref TEXT;
  v_entry_template_id UUID;
  v_followup_template_id UUID;
  v_existing_policy JSONB := '{}'::jsonb;
  v_validation JSONB;
  v_policy JSONB;
BEGIN
  IF p_webhook_source_id IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'reason', 'missing_webhook_source_id');
  END IF;

  SELECT * INTO v_source
    FROM public.webhook_sources
   WHERE id = p_webhook_source_id
   LIMIT 1;

  IF v_source.id IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'reason', 'webhook_source_not_found');
  END IF;

  IF COALESCE(v_source.enabled, FALSE) IS DISTINCT FROM TRUE THEN
    RETURN jsonb_build_object('ok', TRUE, 'skipped', TRUE, 'reason', 'webhook_source_disabled');
  END IF;

  IF v_source.mapping_config_id IS NULL THEN
    RETURN jsonb_build_object('ok', TRUE, 'skipped', TRUE, 'reason', 'missing_mapping_config_id');
  END IF;

  SELECT * INTO v_mapping
    FROM public.mapping_configs
   WHERE id = v_source.mapping_config_id
   LIMIT 1;

  IF v_mapping.id IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'reason', 'mapping_config_not_found');
  END IF;

  v_mapping.mapping_config := public.normalize_shipment_webhook_mapping_config_v1(
    v_mapping.mapping_type, v_mapping.mapping_config);
  v_target := lower(NULLIF(btrim(COALESCE(v_mapping.mapping_config->>'target', '')), ''));
  v_canonical_intent := public.normalize_shipment_intent_v1(v_target, NULL);

  SELECT COALESCE(lv.metadata, '{}'::jsonb)
    INTO v_target_metadata
    FROM public.lookup_values lv
    JOIN public.lookup_definitions ld
      ON ld.id = lv.lookup_definition_id
   WHERE ld.category = 'mapping_target'
     AND COALESCE(lv.status, 'active') = 'active'
     AND (
       lower(lv.value) = v_target
       OR lower(COALESCE(lv.metadata->>'canonical_intent', '')) = v_canonical_intent
     )
     AND COALESCE(lv.metadata->'allowed_mapping_types', '[]'::jsonb) ? 'webhook_inbound'
   ORDER BY CASE WHEN lower(lv.value) = v_target THEN 0 ELSE 1 END,
            lv.sort_order NULLS LAST
   LIMIT 1;

  v_canonical_intent := COALESCE(
    NULLIF(v_target_metadata->>'canonical_intent', ''),
    v_canonical_intent
  );

  IF v_canonical_intent NOT IN ('shipment.create', 'shipment.delete', 'shipment.reschedule')
     OR COALESCE(v_target_metadata, '{}'::jsonb) = '{}'::jsonb THEN
    RETURN jsonb_build_object(
      'ok', TRUE,
      'skipped', TRUE,
      'reason', 'non_supported_webhook_mapping_target',
      'mapping_config_id', v_mapping.id,
      'target', v_target
    );
  END IF;

  IF v_canonical_intent = 'shipment.create' THEN
    IF v_source.sender_id IS NULL THEN
      RETURN jsonb_build_object(
        'ok', FALSE,
        'reason', 'missing_sender_binding',
        'webhook_source_id', v_source.id,
        'mapping_config_id', v_mapping.id
      );
    END IF;

    PERFORM 1
      FROM public.senders s
      JOIN public.clients c ON c.id = s.client_id
     WHERE s.id = v_source.sender_id
       AND c.organization_id = v_source.organization_id
       AND COALESCE(s.status, 'active') = 'active'
       AND COALESCE(c.status, 'active') = 'active';

    IF NOT FOUND THEN
      RETURN jsonb_build_object(
        'ok', FALSE,
        'reason', 'invalid_sender_binding',
        'webhook_source_id', v_source.id,
        'sender_id', v_source.sender_id,
        'mapping_config_id', v_mapping.id
      );
    END IF;
  END IF;

  IF COALESCE(v_source.managed_metadata->>'plugin_version_id', '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    v_candidate_version_id := (v_source.managed_metadata->>'plugin_version_id')::UUID;
  ELSIF COALESCE(v_mapping.managed_metadata->>'plugin_version_id', '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    v_candidate_version_id := (v_mapping.managed_metadata->>'plugin_version_id')::UUID;
  ELSE
    v_mapping_key_version := split_part(COALESCE(v_mapping.mapping_key, ''), ':', 2);
    IF v_mapping.mapping_key LIKE 'integration_plugin:%'
       AND v_mapping_key_version ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
      v_candidate_version_id := v_mapping_key_version::UUID;
    END IF;
  END IF;

  IF v_candidate_version_id IS NOT NULL THEN
    SELECT * INTO v_version
      FROM public.integration_plugin_versions
     WHERE id = v_candidate_version_id
       AND organization_id = v_source.organization_id
     LIMIT 1;
  END IF;

  IF v_version.id IS NULL THEN
    SELECT ipv.*
      INTO v_version
      FROM public.integration_plugin_versions ipv
      JOIN public.integration_plugins ip ON ip.id = ipv.plugin_id
     WHERE ipv.organization_id = v_source.organization_id
       AND ipv.status IN ('active', 'approved')
       AND lower(COALESCE(ip.plugin_kind, '')) = 'webhook'
       AND public.normalize_shipment_intent_v1(COALESCE(
             NULLIF(ipv.workflow_binding->>'intent', ''),
             NULLIF(ipv.mapping_config->>'target', ''),
             NULLIF(ipv.mapping_config#>>'{metadata,target}', '')
           ), NULL) = v_canonical_intent
       AND ipv.mapping_config = v_mapping.mapping_config
     ORDER BY (ipv.status = 'active') DESC,
              ipv.activated_at DESC NULLS LAST,
              ipv.updated_at DESC,
              ipv.version_no DESC
     LIMIT 1;
  END IF;

  IF v_version.id IS NULL THEN
    IF v_mapping.mapping_type = 'webhook_inbound'
       AND COALESCE((v_mapping.mapping_config->>'enabled')::boolean, TRUE) IS TRUE THEN
      v_followup_template_ref := NULLIF(v_target_metadata->>'workflow_template_name', '');
      IF v_followup_template_ref IS NULL THEN
        RETURN jsonb_build_object('ok', FALSE, 'reason', 'mapping_target_workflow_template_missing', 'target', v_target);
      END IF;

      SELECT public.normalize_webhook_policy_workflow_v1(COALESCE(p.policy, '{}'::jsonb))
        INTO v_existing_policy
        FROM public.resolve_webhook_ingest_policy(p_webhook_source_id := v_source.id) AS p
       LIMIT 1;

      v_entry_template_ref := CASE
        WHEN v_canonical_intent = 'shipment.create' THEN v_followup_template_ref
        ELSE COALESCE(
          NULLIF(v_existing_policy#>>'{workflow,template_id}', ''),
          NULLIF(v_existing_policy#>>'{workflow,template_name}', ''),
          'async_provider_dispatch_v1'
        )
      END;

      v_entry_template_id := public.resolve_active_workflow_template_ref_v1(v_entry_template_ref);
      IF v_entry_template_id IS NULL
         OR NOT public.workflow_template_available_v1(
           v_entry_template_id, v_source.organization_id, NULL, v_source.sender_id) THEN
        RETURN jsonb_build_object('ok', FALSE, 'reason', 'entry_workflow_template_not_found', 'template_ref', v_entry_template_ref);
      END IF;

      v_followup_template_id := public.resolve_active_workflow_template_ref_v1(v_followup_template_ref);
      IF v_followup_template_id IS NULL
         OR NOT public.workflow_template_available_v1(
           v_followup_template_id, v_source.organization_id, NULL, v_source.sender_id) THEN
        RETURN jsonb_build_object('ok', FALSE, 'reason', 'followup_workflow_template_not_found', 'template_ref', v_followup_template_ref);
      END IF;

      v_validation := jsonb_build_object(
        'idempotency', jsonb_build_object(
          'header', 'Idempotency-Key',
          'body_path', 'event.id'
        )
      );

      IF jsonb_typeof(v_existing_policy#>'{validation,hmac}') = 'object' THEN
        v_validation := v_validation || jsonb_build_object('hmac', v_existing_policy#>'{validation,hmac}');
      END IF;

      v_policy := jsonb_build_object(
        'version', 1,
        'ack', jsonb_build_object(
          'mode', 'accepted_async',
          'status_code', 202,
          'default_headers', jsonb_build_object('content-type', 'application/json'),
          'response_mapping_id', COALESCE(
            NULLIF(v_existing_policy#>>'{ack,response_mapping_id}', ''),
            NULLIF(v_existing_policy#>>'{response,response_mapping_id}', '')
          )
        ),
        'workflow', jsonb_build_object(
          'template_id', v_entry_template_id,
          'template_name', v_entry_template_ref,
          'intent', v_canonical_intent,
          'templates_by_intent', jsonb_build_object(
            v_canonical_intent,
            jsonb_build_object(
              'template_id', v_followup_template_id::TEXT,
              'template_name', v_followup_template_ref
            )
          ),
          'notes', format(
            'mapping_config_id=%s mapping_key=%s target=%s intent=%s',
            v_mapping.id,
            v_mapping.mapping_key,
            v_target,
            v_canonical_intent
          )
        ),
        'validation', v_validation
      );

      v_policy := public.webhook_source_keep_policy_v1(v_source.id, v_policy, v_canonical_intent);
      PERFORM public.upsert_webhook_ingest_policy('source', v_source.id, v_policy);

      UPDATE public.integration_plugin_bindings
         SET enabled = FALSE,
             metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object(
               'disabled_by', 'console_webhook_source_operator_mapping_policy',
               'operator_mapping_config_id', v_mapping.id
             ),
             updated_at = now()
       WHERE runtime_resource_type = 'webhook_sources'
         AND runtime_resource_id = v_source.id
         AND enabled IS TRUE;

      RETURN jsonb_build_object(
        'ok', TRUE,
        'webhook_source_id', v_source.id,
        'mapping_config_id', v_mapping.id,
        'policy_repair', jsonb_build_object(
          'ok', TRUE,
          'mode', 'operator_webhook_inbound_mapping',
          'canonical_intent', v_canonical_intent,
          'entry_workflow_template_id', v_entry_template_id,
          'followup_workflow_template_id', v_followup_template_id
        )
      );
    END IF;

    RETURN jsonb_build_object('ok', FALSE, 'reason', 'plugin_version_not_found');
  END IF;

  SELECT * INTO v_plugin
    FROM public.integration_plugins
   WHERE id = v_version.plugin_id
     AND organization_id = v_source.organization_id
   LIMIT 1;

  IF v_plugin.id IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'reason', 'plugin_not_found');
  END IF;

  INSERT INTO public.integration_plugin_bindings (
    plugin_version_id,
    organization_id,
    scope_type,
    scope_id,
    binding_type,
    runtime_resource_type,
    runtime_resource_id,
    enabled,
    activation_payload,
    metadata,
    created_by
  )
  VALUES (
    v_version.id,
    v_source.organization_id,
    'tenant',
    v_source.organization_id,
    'webhook_source',
    'webhook_sources',
    v_source.id,
    v_source.enabled,
    jsonb_strip_nulls(jsonb_build_object(
      'source_identifier', v_source.source_identifier,
      'mapping_config_id', v_source.mapping_config_id,
      'sender_id', v_source.sender_id
    )),
    jsonb_build_object(
      'plugin_id', v_plugin.id,
      'plugin_version_id', v_version.id,
      'managed_by', 'console_webhook_source_upsert'
    ),
    auth.uid()
  )
  ON CONFLICT ON CONSTRAINT integration_plugin_bindings_unique_scope_resource
  DO UPDATE SET
    enabled = EXCLUDED.enabled,
    activation_payload = EXCLUDED.activation_payload,
    metadata = COALESCE(public.integration_plugin_bindings.metadata, '{}'::jsonb) || EXCLUDED.metadata,
    updated_at = now()
  RETURNING id INTO v_binding_id;

  v_repair := public.repair_integration_plugin_webhook_policy_v1(v_source.id, v_version.id);

  RETURN jsonb_build_object(
    'ok', TRUE,
    'webhook_source_id', v_source.id,
    'mapping_config_id', v_mapping.id,
    'plugin_id', v_plugin.id,
    'plugin_version_id', v_version.id,
    'binding_id', v_binding_id,
    'policy_repair', v_repair
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.ensure_webhook_source_plugin_binding_v1(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ensure_webhook_source_plugin_binding_v1(uuid) TO service_role;

COMMIT;
