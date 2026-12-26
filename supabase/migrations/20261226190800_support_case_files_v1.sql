-- Files on support cases: images and PDF, sent as part of a message by staff, clients and senders.
--
-- The bytes go through the support-case-files Edge function into the private fieldops-evidence bucket, under
-- <organization>/support/<case>/. Nothing is added to the storage policies: clients and senders have no storage
-- access at all, and an object that a signed-in user wrote directly (it has an owner) is never accepted here.
-- A file is as visible as the message that carries it, so files on internal notes stay with staff.
BEGIN;
SET LOCAL lock_timeout = '10s';

-- 1) Messages: the file must be in the case's organization, and a case file must be the sender's own on this case.
--    Before, staff could name any file of any organization, and clients and senders none.
CREATE OR REPLACE FUNCTION public.send_support_message_v1(p_args jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_args JSONB := COALESCE(p_args, '{}'::jsonb);
  v_user_id UUID := auth.uid();
  v_case_id UUID;
  v_case RECORD;
  v_direction TEXT;
  v_channel TEXT;
  v_body TEXT;
  v_artifact_id UUID;
  v_metadata JSONB;
  v_correlation_id UUID;
  v_msg_id UUID := gen_random_uuid();
  v_resolution RECORD;
  v_settings_resolution_id UUID;
  v_scope TEXT;
BEGIN
  PERFORM public.assert_capability_v1('support.write');
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'send_support_message_v1 requires authenticated user' USING ERRCODE = '42501';
  END IF;

  BEGIN v_case_id := NULLIF(v_args->>'support_case_id', '')::UUID;
  EXCEPTION WHEN others THEN v_case_id := NULL; END;
  IF v_case_id IS NULL THEN
    RAISE EXCEPTION 'send_support_message_v1 requires support_case_id' USING ERRCODE = '23502';
  END IF;

  v_direction := lower(NULLIF(btrim(COALESCE(v_args->>'direction', '')), ''));
  v_channel := lower(NULLIF(btrim(COALESCE(v_args->>'channel', '')), ''));
  IF v_direction IS NULL THEN
    RAISE EXCEPTION 'send_support_message_v1 requires direction' USING ERRCODE = '23502';
  END IF;
  IF v_channel IS NULL THEN
    RAISE EXCEPTION 'send_support_message_v1 requires channel' USING ERRCODE = '23502';
  END IF;

  v_body := NULLIF(btrim(COALESCE(v_args->>'body', '')), '');
  BEGIN v_artifact_id := NULLIF(v_args->>'artifact_id', '')::UUID;
  EXCEPTION WHEN others THEN v_artifact_id := NULL; END;

  IF v_body IS NULL AND v_artifact_id IS NULL THEN
    RAISE EXCEPTION 'send_support_message_v1 requires body or artifact_id'
      USING ERRCODE = '23514';
  END IF;

  v_metadata := COALESCE(v_args->'metadata', '{}'::jsonb);
  IF jsonb_typeof(v_metadata) IS DISTINCT FROM 'object' THEN
    v_metadata := '{}'::jsonb;
  END IF;

  SELECT * INTO v_case
    FROM public.support_cases
   WHERE id = v_case_id
   FOR UPDATE;
  IF v_case.id IS NULL THEN
    RAISE EXCEPTION 'send_support_message_v1: support_case % not found', v_case_id USING ERRCODE = '23503';
  END IF;
  IF NOT public.is_platform_user() AND v_case.organization_id <> public.current_user_org_id() THEN
    RAISE EXCEPTION 'send_support_message_v1: cross-tenant access denied' USING ERRCODE = '42501';
  END IF;

  -- Caller scope on this case: operator, or the owning client or sender. Deny otherwise.
  v_scope := public.support_case_write_scope_v1(v_case.organization_id, v_case.client_id, v_case.sender_id);
  IF v_scope IS NULL THEN
    RAISE EXCEPTION 'send_support_message_v1: support_case_scope_denied' USING ERRCODE = '42501';
  END IF;

  -- Direction and channel must be active values of their lookups (global or this tenant).
  IF NOT EXISTS (
    SELECT 1
      FROM public.lookup_values lv
      JOIN public.lookup_definitions ld ON ld.id = lv.lookup_definition_id
     WHERE ld.category = 'support_message_direction'
       AND lv.value = v_direction
       AND (lv.organization_id IS NULL OR lv.organization_id = v_case.organization_id)
       AND lv.status = 'active'
       AND lv.retired_at IS NULL
       AND (lv.effective_from IS NULL OR lv.effective_from <= now())
       AND (lv.effective_until IS NULL OR lv.effective_until > now())
  ) THEN
    RAISE EXCEPTION 'send_support_message_v1: support_message_direction_invalid' USING ERRCODE = '23514';
  END IF;
  IF NOT EXISTS (
    SELECT 1
      FROM public.lookup_values lv
      JOIN public.lookup_definitions ld ON ld.id = lv.lookup_definition_id
     WHERE ld.category = 'support_message_channel'
       AND lv.value = v_channel
       AND (lv.organization_id IS NULL OR lv.organization_id = v_case.organization_id)
       AND lv.status = 'active'
       AND lv.retired_at IS NULL
       AND (lv.effective_from IS NULL OR lv.effective_from <= now())
       AND (lv.effective_until IS NULL OR lv.effective_until > now())
  ) THEN
    RAISE EXCEPTION 'send_support_message_v1: support_message_channel_invalid' USING ERRCODE = '23514';
  END IF;

  -- Client and sender callers write to the operator, so their message is inbound on a
  -- non-internal channel. An outbound message reads as a reply from staff and stays operator-only.
  -- Their only files are the ones they uploaded to this case (checked below), and metadata is dropped.
  IF v_scope <> 'operator' THEN
    IF v_direction <> 'inbound' OR v_channel = 'internal' THEN
      RAISE EXCEPTION 'send_support_message_v1: support_message_type_denied' USING ERRCODE = '42501';
    END IF;
    v_metadata := '{}'::jsonb;
  END IF;

  -- A file stays in its organization. A case file belongs to one case and is sent by the person who uploaded it.
  IF v_artifact_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.artifacts a
     WHERE a.id = v_artifact_id AND a.organization_id = v_case.organization_id
       AND CASE WHEN a.source_system = 'support-case-files'
             THEN a.metadata->>'support_case_id' = v_case_id::text AND a.created_by_user_id = v_user_id
             ELSE v_scope = 'operator' END
  ) THEN
    RAISE EXCEPTION 'send_support_message_v1: support_message_type_denied' USING ERRCODE = '42501';
  END IF;

  BEGIN v_correlation_id := NULLIF(v_args->>'correlation_id', '')::UUID;
  EXCEPTION WHEN others THEN v_correlation_id := NULL; END;
  IF v_correlation_id IS NULL THEN v_correlation_id := gen_random_uuid(); END IF;

  BEGIN
    SELECT * INTO v_resolution
      FROM public.resolve_settings_row_from_context(
        'support_case_policy',
        jsonb_strip_nulls(jsonb_build_object(
          'organization_id', v_case.organization_id,
          'tenant_id', v_case.organization_id,
          'client_id', v_case.client_id,
          'sender_id', v_case.sender_id
        ))) LIMIT 1;
  EXCEPTION WHEN others THEN v_resolution := NULL; END;
  IF v_resolution.settings_id IS NOT NULL THEN
    v_settings_resolution_id := public.log_settings_resolution(
      p_organization_id => v_case.organization_id,
      p_category => 'support_case_policy',
      p_winning_scope_type => v_resolution.scope_type,
      p_winning_scope_id => v_resolution.scope_id,
      p_winning_settings_id => v_resolution.settings_id,
      p_winning_settings_version_id => v_resolution.settings_version_id,
      p_winning_version => v_resolution.version,
      p_scope_path => COALESCE(v_resolution.scope_path, '[]'::jsonb),
      p_inputs => jsonb_build_object('action', 'send_support_message', 'direction', v_direction, 'channel', v_channel)
    );
  END IF;

  INSERT INTO public.support_messages (
    id, support_case_id, organization_id,
    direction, channel,
    actor_user_id, body, artifact_id, metadata
  ) VALUES (
    v_msg_id, v_case_id, v_case.organization_id,
    v_direction, v_channel,
    v_user_id, v_body, v_artifact_id, v_metadata
  );

  UPDATE public.support_cases
     SET version = version + 1,
         updated_at = now()
   WHERE id = v_case_id
   RETURNING * INTO v_case;

  INSERT INTO public.support_case_events (
    support_case_id, organization_id, event_type, from_status, to_status,
    actor_user_id, payload, case_version, settings_resolution_id
  ) VALUES (
    v_case_id, v_case.organization_id,
    'support_case.message_sent', v_case.status, v_case.status,
    v_user_id,
    jsonb_strip_nulls(jsonb_build_object(
      'support_message_id', v_msg_id,
      'direction', v_direction,
      'channel', v_channel,
      'has_body', v_body IS NOT NULL,
      'artifact_id', v_artifact_id
    )),
    v_case.version, v_settings_resolution_id
  );

  PERFORM public.enqueue_domain_event(
    p_organization_id => v_case.organization_id,
    p_event_type => 'support_case.message_sent',
    p_resource_type => 'support_case',
    p_resource_id => v_case_id,
    p_payload => jsonb_strip_nulls(jsonb_build_object(
      'support_case_id', v_case_id,
      'support_message_id', v_msg_id,
      'direction', v_direction,
      'channel', v_channel
    )),
    p_correlation_id => v_correlation_id
  );

  PERFORM public.log_decision(
    p_organization_id => v_case.organization_id,
    p_decision_category => 'support_case.message',
    p_resource_type => 'support_case',
    p_resource_id => v_case_id,
    p_decision_point => 'send_message',
    p_decision_outcome => 'sent',
    p_performed_by_system => 'send_support_message_v1',
    p_correlation_id => v_correlation_id,
    p_decision_inputs => jsonb_strip_nulls(jsonb_build_object(
      'support_message_id', v_msg_id,
      'direction', v_direction,
      'channel', v_channel
    )),
    p_settings_resolution_id => v_settings_resolution_id
  );

  RETURN jsonb_build_object(
    'ok', TRUE,
    'support_case_id', v_case_id,
    'support_message_id', v_msg_id,
    'correlation_id', v_correlation_id,
    'settings_resolution_id', v_settings_resolution_id
  );
END;
$function$;

-- 2) Where one file goes. Same person, case, request key and bytes give the same place, so a retry stores it once.
CREATE FUNCTION public.support_case_file_slot_v1(p_args jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_args constant jsonb := COALESCE(p_args, '{}'::jsonb);
  v_user constant uuid := auth.uid();
  v_key constant text := NULLIF(btrim(COALESCE(v_args->>'idempotency_key', '')), '');
  v_name constant text := btrim(COALESCE(v_args->>'file_name', ''));
  v_mime constant text := COALESCE(v_args->>'mime_type', '');
  v_sha constant text := COALESCE(v_args->>'sha256', '');
  v_internal constant boolean := COALESCE(v_args->>'internal', '') = 'true';
  v_case public.support_cases%ROWTYPE;
  v_scope text;
  v_bucket record;
  v_size bigint;
  v_place text;
  v_existing record;
  v_hash text;
  v_max integer;
BEGIN
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'support_file_forbidden' USING ERRCODE = '42501';
  END IF;
  PERFORM public.assert_capability_v1('support.write');
  IF COALESCE(v_args->>'support_case_id', '') !~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' OR v_key IS NULL OR length(v_key) > 200
     OR v_sha !~ '^[0-9a-f]{64}$' OR COALESCE(v_args->>'size_bytes', '') !~ '^[0-9]{1,12}$'
     OR length(COALESCE(v_args->>'body', '')) > 10000 THEN
    RAISE EXCEPTION 'support_file_invalid' USING ERRCODE = '22023';
  END IF;
  v_size := (v_args->>'size_bytes')::bigint;

  -- The case row is locked, so two uploads at once cannot pass the count limit together.
  SELECT * INTO v_case FROM public.support_cases WHERE id = (v_args->>'support_case_id')::uuid FOR UPDATE;
  v_scope := CASE WHEN v_case.id IS NOT NULL
    THEN public.support_case_write_scope_v1(v_case.organization_id, v_case.client_id, v_case.sender_id) END;
  -- One answer for a missing case and for someone else's. A sender does not see a request its client opened.
  IF v_scope IS NULL OR (v_scope = 'sender' AND v_case.requester_channel IS NOT DISTINCT FROM 'portal_client')
     OR (v_internal AND v_scope <> 'operator') THEN
    RAISE EXCEPTION 'support_file_forbidden' USING ERRCODE = '42501';
  END IF;

  SELECT b.file_size_limit, b.allowed_mime_types INTO v_bucket
    FROM storage.buckets b WHERE b.id = 'fieldops-evidence' AND b.public IS FALSE;
  IF NOT FOUND OR v_bucket.file_size_limit IS NULL OR v_bucket.allowed_mime_types IS NULL THEN
    RAISE EXCEPTION 'support_file_storage_unavailable' USING ERRCODE = '55000';
  END IF;
  IF v_mime NOT IN ('image/jpeg', 'image/png', 'application/pdf') OR NOT v_mime = ANY (v_bucket.allowed_mime_types) THEN
    RAISE EXCEPTION 'support_file_type_not_allowed' USING ERRCODE = '22023';
  END IF;
  IF v_size < 1 OR v_size > v_bucket.file_size_limit THEN
    RAISE EXCEPTION 'support_file_too_large' USING ERRCODE = '22023';
  END IF;
  -- The name is only shown and never part of the path. Control and direction-changing characters could disguise it.
  IF v_name = '' OR length(v_name) > 200 OR v_name ~ '[[:cntrl:]/\\]' OR v_name ~ U&'[\200B-\200F\202A-\202E\2066-\2069\FEFF]' THEN
    RAISE EXCEPTION 'support_file_name_invalid' USING ERRCODE = '22023';
  END IF;

  v_hash := encode(digest(jsonb_build_array(v_sha, v_name, v_mime, v_internal, btrim(COALESCE(v_args->>'body', '')))::text, 'sha256'), 'hex');
  v_place := v_case.organization_id::text || '/support/' || v_case.id::text || '/'
    || md5(jsonb_build_array(v_user, v_case.id, v_key, v_sha)::text)::uuid::text
    || CASE v_mime WHEN 'image/png' THEN '.png' WHEN 'image/jpeg' THEN '.jpg' ELSE '.pdf' END;

  SELECT m.id AS message_id, a.metadata->>'request_hash' AS request_hash INTO v_existing
    FROM public.artifacts a
    JOIN public.support_messages m ON m.artifact_id = a.id AND m.support_case_id = v_case.id
   WHERE a.organization_id = v_case.organization_id AND a.source_system = 'support-case-files'
     AND a.metadata->>'support_case_id' = v_case.id::text
     AND a.created_by_user_id = v_user AND a.metadata->>'idempotency_key' = v_key
   ORDER BY m.created_at, m.id
   LIMIT 1;
  IF v_existing.message_id IS NOT NULL AND v_existing.request_hash IS DISTINCT FROM v_hash THEN
    RAISE EXCEPTION 'idempotency_key_conflict' USING ERRCODE = '23505';
  END IF;

  IF v_existing.message_id IS NULL THEN
    IF v_case.status IN ('closed', 'canceled') OR (v_scope <> 'operator' AND v_case.status = 'resolved') THEN
      RAISE EXCEPTION 'support_file_case_closed' USING ERRCODE = '55000';
    END IF;
    SELECT public.public_tracking_int_v1((SELECT r.value FROM public.resolve_settings_row_from_context('support_case_policy',
        jsonb_strip_nulls(jsonb_build_object('organization_id', v_case.organization_id, 'tenant_id', v_case.organization_id,
          'client_id', v_case.client_id, 'sender_id', v_case.sender_id))) r LIMIT 1), ARRAY['max_files'], 20, 1, 100)
      INTO v_max;
    IF (SELECT count(*) FROM public.artifacts a
         WHERE a.organization_id = v_case.organization_id AND a.source_system = 'support-case-files'
           AND a.metadata->>'support_case_id' = v_case.id::text) >= v_max THEN
      RAISE EXCEPTION 'support_file_limit_reached' USING ERRCODE = '54000';
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'organization_id', v_case.organization_id, 'support_case_id', v_case.id, 'scope', v_scope, 'internal', v_internal,
    'storage_bucket', 'fieldops-evidence', 'storage_key', v_place, 'file_name', v_name, 'mime_type', v_mime,
    'size_bytes', v_size, 'sha256', v_sha, 'request_hash', v_hash, 'support_message_id', v_existing.message_id);
END;
$function$;
COMMENT ON FUNCTION public.support_case_file_slot_v1(jsonb) IS
  'Checks that the caller may add this file to the case and answers where it is stored. Writes nothing.';

-- 3) Send the stored file as a message. The object must be the one the Edge function stored at the caller's place.
CREATE FUNCTION public.support_case_file_send_v1(p_args jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_slot jsonb;
  v_internal boolean;
  v_artifact uuid;
  v_sent jsonb;
BEGIN
  PERFORM public.assert_capability_v1('support.write');
  v_slot := public.support_case_file_slot_v1(p_args);
  v_internal := (v_slot->>'internal')::boolean;
  IF v_slot->>'support_message_id' IS NOT NULL THEN
    RETURN jsonb_build_object('ok', TRUE, 'replayed', TRUE,
      'support_case_id', v_slot->'support_case_id', 'support_message_id', v_slot->'support_message_id');
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM storage.objects o
     WHERE o.bucket_id = v_slot->>'storage_bucket' AND o.name = v_slot->>'storage_key'
       AND o.owner IS NULL AND o.owner_id IS NULL
       AND o.metadata->>'mimetype' = v_slot->>'mime_type' AND o.metadata->>'size' = v_slot->>'size_bytes'
  ) THEN
    RAISE EXCEPTION 'support_file_not_stored' USING ERRCODE = '55000';
  END IF;

  INSERT INTO public.artifacts (organization_id, storage_bucket, storage_key, mime_type, size_bytes, sha256,
    created_by_user_id, source_system, metadata)
  VALUES ((v_slot->>'organization_id')::uuid, v_slot->>'storage_bucket', v_slot->>'storage_key', v_slot->>'mime_type', (v_slot->>'size_bytes')::bigint,
    v_slot->>'sha256', auth.uid(), 'support-case-files', jsonb_build_object('support_case_id', v_slot->>'support_case_id',
      'file_name', v_slot->>'file_name', 'idempotency_key', btrim(p_args->>'idempotency_key'), 'request_hash', v_slot->>'request_hash'))
  RETURNING id INTO v_artifact;

  -- The message function writes the case history, the event and the decision log, and tells the other side.
  v_sent := public.send_support_message_v1(jsonb_strip_nulls(jsonb_build_object(
    'support_case_id', v_slot->'support_case_id', 'body', p_args->>'body', 'artifact_id', v_artifact,
    'direction', CASE WHEN v_internal THEN 'internal' WHEN v_slot->>'scope' = 'operator' THEN 'outbound' ELSE 'inbound' END,
    'channel', CASE WHEN v_internal THEN 'internal' ELSE 'in_app' END)));
  RETURN v_sent || jsonb_build_object('replayed', FALSE);
END;
$function$;

-- 4) The files the caller may see, of one case or of one message. Its two callers below check support.read.
CREATE FUNCTION public.support_case_files_visible_v1(p_support_case_id uuid, p_message_id uuid)
 RETURNS TABLE(message_id uuid, organization_id uuid, storage_bucket text, storage_key text, file_name text,
   mime_type text, size_bytes bigint, staff_only boolean, created_at timestamptz)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'support_file_forbidden' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT m.id, a.organization_id, a.storage_bucket, a.storage_key, a.metadata->>'file_name', a.mime_type, a.size_bytes,
           m.direction = 'internal' OR m.channel = 'internal', m.created_at
      FROM public.support_messages m
      JOIN public.support_cases c ON c.id = m.support_case_id
      JOIN public.artifacts a ON a.id = m.artifact_id AND a.organization_id = c.organization_id
     CROSS JOIN LATERAL (SELECT public.support_case_write_scope_v1(c.organization_id, c.client_id, c.sender_id) AS scope) viewer
     WHERE (m.support_case_id = p_support_case_id OR m.id = p_message_id)
       AND a.source_system = 'support-case-files' AND a.storage_bucket = 'fieldops-evidence'
       AND a.metadata->>'support_case_id' = c.id::text
       AND a.storage_key LIKE c.organization_id::text || '/support/' || c.id::text || '/%'
       AND (viewer.scope = 'operator' OR (viewer.scope IN ('client', 'sender')
         AND m.direction IN ('inbound', 'outbound') AND m.channel <> 'internal'
         AND (viewer.scope = 'client' OR c.requester_channel IS DISTINCT FROM 'portal_client')))
     ORDER BY m.created_at, m.id;
END;
$function$;

-- Names only, never where the files are stored.
CREATE FUNCTION public.support_case_files_v1(p_support_case_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
BEGIN
  PERFORM public.assert_capability_v1('support.read');
  RETURN (SELECT COALESCE(jsonb_agg(jsonb_build_object('message_id', f.message_id, 'file_name', f.file_name, 'mime_type', f.mime_type,
    'size_bytes', f.size_bytes, 'staff_only', f.staff_only, 'created_at', f.created_at) ORDER BY f.created_at, f.message_id), '[]'::jsonb)
  FROM public.support_case_files_visible_v1(p_support_case_id, NULL) f);
END;
$function$;

-- The storage place of one file, for ui-resource-download, which signs a short-lived link. The path opens nothing by itself.
CREATE FUNCTION public.ui_get_support_case_file_v1(p_message_id uuid)
 RETURNS TABLE(organization_id uuid, storage_bucket text, storage_key text, mime_type text, file_name text)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
BEGIN
  PERFORM public.assert_capability_v1('support.read');
  RETURN QUERY SELECT f.organization_id, f.storage_bucket, f.storage_key, f.mime_type, f.file_name
    FROM public.support_case_files_visible_v1(NULL, p_message_id) f;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'support_file_not_found' USING ERRCODE = 'P0002';
  END IF;
END;
$function$;

CREATE INDEX support_messages_artifact_idx ON public.support_messages (artifact_id) WHERE artifact_id IS NOT NULL;
CREATE INDEX artifacts_support_case_idx ON public.artifacts ((metadata->>'support_case_id')) WHERE source_system = 'support-case-files';

CREATE FUNCTION api.support_case_file_slot_v1(p_args jsonb) RETURNS jsonb
 LANGUAGE sql SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$ SELECT public.support_case_file_slot_v1(p_args); $function$;
CREATE FUNCTION api.support_case_file_send_v1(p_args jsonb) RETURNS jsonb
 LANGUAGE sql SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$ SELECT public.support_case_file_send_v1(p_args); $function$;
CREATE FUNCTION api.support_case_files_v1(p_support_case_id uuid) RETURNS jsonb
 LANGUAGE sql STABLE SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$ SELECT public.support_case_files_v1(p_support_case_id); $function$;
CREATE FUNCTION api.ui_get_support_case_file_v1(p_message_id uuid)
 RETURNS TABLE(organization_id uuid, storage_bucket text, storage_key text, mime_type text, file_name text)
 LANGUAGE sql STABLE SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$ SELECT * FROM public.ui_get_support_case_file_v1(p_message_id); $function$;

REVOKE ALL ON FUNCTION public.support_case_files_visible_v1(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.support_case_file_slot_v1(jsonb) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.support_case_file_slot_v1(jsonb) TO authenticated;
REVOKE ALL ON FUNCTION public.support_case_file_send_v1(jsonb) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.support_case_file_send_v1(jsonb) TO authenticated;
REVOKE ALL ON FUNCTION public.support_case_files_v1(uuid) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.support_case_files_v1(uuid) TO authenticated;
REVOKE ALL ON FUNCTION public.ui_get_support_case_file_v1(uuid) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.ui_get_support_case_file_v1(uuid) TO authenticated;
REVOKE ALL ON FUNCTION api.support_case_file_slot_v1(jsonb) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION api.support_case_file_slot_v1(jsonb) TO authenticated;
REVOKE ALL ON FUNCTION api.support_case_file_send_v1(jsonb) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION api.support_case_file_send_v1(jsonb) TO authenticated;
REVOKE ALL ON FUNCTION api.support_case_files_v1(uuid) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION api.support_case_files_v1(uuid) TO authenticated;
REVOKE ALL ON FUNCTION api.ui_get_support_case_file_v1(uuid) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION api.ui_get_support_case_file_v1(uuid) TO authenticated;

NOTIFY pgrst, 'reload schema';
COMMIT;
