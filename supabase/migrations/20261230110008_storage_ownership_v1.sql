BEGIN;
SET LOCAL lock_timeout = '10s';

-- Bound the combined key below the 8 KiB page's B-tree entry limit, including
-- the tenant UUID. Keep oversized legacy evidence only in the digest index.
CREATE FUNCTION public.valid_storage_location_v1(p_bucket TEXT, p_key TEXT)
RETURNS BOOLEAN LANGUAGE sql IMMUTABLE SET search_path TO pg_catalog AS $$
  SELECT COALESCE(octet_length(p_bucket) + octet_length(p_key) <= 2048
    AND p_bucket COLLATE "C" ~ '^[A-Za-z0-9][A-Za-z0-9._-]*$' AND p_bucket <> 'external_url'
    AND p_key COLLATE "C" ~ '^[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)*$'
    AND p_key !~ '(^|/)[.]{1,2}(/|$)', FALSE);
$$;
REVOKE ALL ON FUNCTION public.valid_storage_location_v1(TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.valid_storage_location_v1(TEXT, TEXT) TO service_role;

CREATE TABLE public.storage_object_ownership_v1 (
  bucket_id TEXT NOT NULL,
  object_name TEXT NOT NULL,
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  source_table TEXT NOT NULL DEFAULT 'unknown',
  source_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (bucket_id, object_name),
  CHECK (public.valid_storage_location_v1(bucket_id, object_name))
);

CREATE INDEX storage_object_ownership_v1_org_idx
  ON public.storage_object_ownership_v1 (organization_id, bucket_id, object_name);

-- Legacy paths can be referenced by more than one tenant. Keep each affected
-- tenant and path as a durable blocking classification instead of assigning
-- the object to one tenant and risking a cross-tenant delete.
CREATE TABLE public.storage_object_ambiguity_v1 (
  bucket_id TEXT NOT NULL,
  object_name TEXT NOT NULL,
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  source_table TEXT NOT NULL DEFAULT 'unknown',
  source_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  bucket_hash BYTEA GENERATED ALWAYS AS (extensions.digest(bucket_id, 'sha256')) STORED,
  name_hash BYTEA GENERATED ALWAYS AS (extensions.digest(object_name, 'sha256')) STORED,
  PRIMARY KEY (bucket_hash, name_hash, organization_id)
);
CREATE INDEX storage_object_ambiguity_v1_org_idx
  ON public.storage_object_ambiguity_v1 (organization_id);

ALTER TABLE public.storage_object_ownership_v1 ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.storage_object_ambiguity_v1 ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.storage_object_ownership_v1, public.storage_object_ambiguity_v1
  FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.storage_object_ownership_v1, public.storage_object_ambiguity_v1 TO service_role;
CREATE POLICY storage_object_ownership_v1_service ON public.storage_object_ownership_v1
  FOR SELECT TO service_role USING (TRUE);
CREATE POLICY storage_object_ambiguity_v1_service ON public.storage_object_ambiguity_v1
  FOR SELECT TO service_role USING (TRUE);

CREATE FUNCTION public.assert_canonical_storage_reference_v1(
  p_organization_id UUID, p_bucket TEXT, p_key TEXT
) RETURNS BOOLEAN LANGUAGE sql IMMUTABLE SET search_path TO pg_catalog AS $$
  SELECT public.valid_storage_location_v1(p_bucket, p_key)
    AND public.is_organization_storage_key_v1(p_organization_id, p_key);
$$;
REVOKE ALL ON FUNCTION public.assert_canonical_storage_reference_v1(UUID, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.assert_canonical_storage_reference_v1(UUID, TEXT, TEXT) TO service_role;

CREATE FUNCTION public.register_storage_object_ownership_v1(
  p_bucket TEXT, p_key TEXT, p_organization_id UUID, p_source_table TEXT, p_source_id UUID
) RETURNS VOID LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
BEGIN
  IF NOT public.assert_canonical_storage_reference_v1(p_organization_id, p_bucket, p_key) THEN
    RAISE EXCEPTION 'storage_reference_not_canonical' USING ERRCODE = '42501';
  END IF;
  -- Serialize reclassification against registrations, not other writers.
  LOCK TABLE public.storage_object_ownership_v1 IN ROW EXCLUSIVE MODE;
  IF EXISTS (SELECT FROM public.storage_object_ambiguity_v1
              WHERE bucket_hash = extensions.digest(p_bucket, 'sha256')
                AND name_hash = extensions.digest(p_key, 'sha256')) THEN
    RAISE EXCEPTION 'storage_object_ownership_ambiguous' USING ERRCODE = '42501';
  END IF;
  -- Compare under the unique key lock, including when two first writers race.
  INSERT INTO public.storage_object_ownership_v1 AS o(bucket_id, object_name, organization_id, source_table, source_id)
  VALUES (p_bucket, p_key, p_organization_id, p_source_table, p_source_id)
  ON CONFLICT (bucket_id, object_name) DO UPDATE
    SET source_table = EXCLUDED.source_table, source_id = EXCLUDED.source_id
    WHERE o.organization_id = EXCLUDED.organization_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'storage_object_ownership_conflict' USING ERRCODE = '42501';
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION public.register_storage_object_ownership_v1(TEXT, TEXT, UUID, TEXT, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.register_storage_object_ownership_v1(TEXT, TEXT, UUID, TEXT, UUID) TO service_role;

-- Keep this invoker query inlineable for single-artifact checks and bulk upgrades.
CREATE FUNCTION public.storage_artifact_references_v1()
RETURNS TABLE (artifact_id UUID, organization_id UUID, source_table TEXT, source_id UUID)
LANGUAGE sql STABLE AS $$
  SELECT artifact_id, organization_id, 'support_messages', id FROM public.support_messages
  UNION ALL SELECT source_artifact_id, organization_id, 'tabular_import_runs', id FROM public.tabular_import_runs
  UNION ALL SELECT error_artifact_id, organization_id, 'tabular_import_runs', id FROM public.tabular_import_runs
  UNION ALL SELECT signature_artifact_id, organization_id, 'contactless_pod_submissions', id FROM public.contactless_pod_submissions
  UNION ALL SELECT artifact_id, organization_id, 'artifact_links', id FROM public.artifact_links;
$$;
REVOKE ALL ON FUNCTION public.storage_artifact_references_v1() FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.capture_artifact_storage_ownership_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.organization_id IS DISTINCT FROM NEW.organization_id THEN
    RAISE EXCEPTION 'artifact_organization_immutable' USING ERRCODE = '42501';
  END IF;
  IF TG_OP = 'UPDATE' AND EXISTS (SELECT FROM public.storage_artifact_references_v1() r
      WHERE r.artifact_id = NEW.id AND r.organization_id <> NEW.organization_id) THEN
    RAISE EXCEPTION 'artifact_storage_reference_invalid' USING ERRCODE = '42501';
  END IF;
  -- A remote URL is not an object and can never acquire a Storage owner.
  IF TG_OP = 'UPDATE' AND (OLD.storage_bucket = 'external_url') <> (NEW.storage_bucket = 'external_url') THEN
    RAISE EXCEPTION 'artifact_storage_kind_immutable' USING ERRCODE = '42501';
  END IF;
  IF NEW.storage_bucket = 'external_url' AND NEW.storage_key ~* '^https?://[^[:space:]]+$' THEN
    RETURN NEW;
  END IF;
  PERFORM public.register_storage_object_ownership_v1(
    NEW.storage_bucket, NEW.storage_key, NEW.organization_id, 'artifacts', NEW.id);
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.capture_artifact_storage_ownership_v1() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER trg_artifacts_storage_ownership_v1
  AFTER INSERT OR UPDATE OF organization_id, storage_bucket, storage_key ON public.artifacts
  FOR EACH ROW EXECUTE FUNCTION public.capture_artifact_storage_ownership_v1();

-- Foreign keys on artifact_id alone do not constrain the owning organization.
CREATE FUNCTION public.assert_tenant_artifact_refs_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
DECLARE
  v_column TEXT;
  v_id UUID;
BEGIN
  FOREACH v_column IN ARRAY TG_ARGV LOOP
    v_id := (to_jsonb(NEW)->>v_column)::UUID;
    IF v_id IS NULL THEN CONTINUE; END IF;
    PERFORM FROM public.artifacts a
      LEFT JOIN public.storage_object_ownership_v1 o
        ON (o.bucket_id, o.object_name, o.organization_id) = (a.storage_bucket, a.storage_key, a.organization_id)
      WHERE a.id = v_id AND a.organization_id = NEW.organization_id
        AND ((o.organization_id IS NOT NULL
              AND public.assert_canonical_storage_reference_v1(a.organization_id, a.storage_bucket, a.storage_key))
          OR (TG_TABLE_NAME = 'artifact_links' AND a.storage_bucket = 'external_url'
              AND a.storage_key ~* '^https?://[^[:space:]]+$'
              AND to_jsonb(NEW)->>'resource_type' = 'shipment'
              AND to_jsonb(NEW)->>'relation_type' <> 'pod'))
      FOR SHARE OF a;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'artifact_storage_reference_invalid' USING ERRCODE = '42501';
    END IF;
  END LOOP;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.assert_tenant_artifact_refs_v1() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER trg_support_messages_storage_v1
  AFTER INSERT OR UPDATE OF organization_id, artifact_id ON public.support_messages
  FOR EACH ROW EXECUTE FUNCTION public.assert_tenant_artifact_refs_v1('artifact_id');
CREATE TRIGGER trg_import_runs_storage_v1
  AFTER INSERT OR UPDATE OF organization_id, source_artifact_id, error_artifact_id ON public.tabular_import_runs
  FOR EACH ROW EXECUTE FUNCTION public.assert_tenant_artifact_refs_v1('source_artifact_id', 'error_artifact_id');
CREATE TRIGGER trg_pod_submissions_storage_v1
  AFTER INSERT OR UPDATE OF organization_id, signature_artifact_id ON public.contactless_pod_submissions
  FOR EACH ROW EXECUTE FUNCTION public.assert_tenant_artifact_refs_v1('signature_artifact_id');
CREATE TRIGGER trg_artifact_links_storage_v1
  AFTER INSERT OR UPDATE OF organization_id, artifact_id, resource_type, relation_type ON public.artifact_links
  FOR EACH ROW EXECUTE FUNCTION public.assert_tenant_artifact_refs_v1('artifact_id');

CREATE FUNCTION public.assert_tenant_storage_column_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
DECLARE
  v_key TEXT := to_jsonb(NEW)->>TG_ARGV[0];
BEGIN
  IF v_key IS NOT NULL THEN
    PERFORM public.register_storage_object_ownership_v1(TG_ARGV[1], v_key, NEW.organization_id, TG_ARGV[2], NEW.id);
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.assert_tenant_storage_column_v1() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER trg_labels_storage_key_v1
  AFTER INSERT OR UPDATE OF organization_id, file_url ON public.labels
  FOR EACH ROW EXECUTE FUNCTION public.assert_tenant_storage_column_v1('file_url', 'labels', 'labels');
CREATE TRIGGER trg_label_jobs_storage_key_v1
  AFTER INSERT OR UPDATE OF organization_id, output_file_url ON public.label_jobs
  FOR EACH ROW EXECUTE FUNCTION public.assert_tenant_storage_column_v1('output_file_url', 'labels', 'label_jobs');
CREATE TRIGGER trg_label_versions_storage_key_v1
  AFTER INSERT OR UPDATE OF organization_id, file_url ON public.label_versions
  FOR EACH ROW EXECUTE FUNCTION public.assert_tenant_storage_column_v1('file_url', 'labels', 'label_versions');
CREATE TRIGGER trg_label_artifacts_storage_key_v1
  AFTER INSERT OR UPDATE OF organization_id, file_url ON public.label_artifacts
  FOR EACH ROW EXECUTE FUNCTION public.assert_tenant_storage_column_v1('file_url', 'labels', 'label_artifacts');
CREATE TRIGGER trg_fieldops_v2_kyc_docs_storage_key_v1
  AFTER INSERT OR UPDATE OF organization_id, storage_path ON public.fieldops_v2_kyc_docs
  FOR EACH ROW EXECUTE FUNCTION public.assert_tenant_storage_column_v1('storage_path', 'fieldops-evidence', 'fieldops_v2_kyc_docs');
CREATE TRIGGER trg_fieldops_v2_vehicles_storage_key_v1
  AFTER INSERT OR UPDATE OF organization_id, istimara_storage_path ON public.fieldops_v2_vehicles
  FOR EACH ROW EXECUTE FUNCTION public.assert_tenant_storage_column_v1('istimara_storage_path', 'fieldops-evidence', 'fieldops_v2_vehicles');
CREATE TRIGGER trg_fieldops_v2_cleaning_checks_storage_key_v1
  AFTER INSERT OR UPDATE OF organization_id, photo_storage_path ON public.fieldops_v2_cleaning_checks
  FOR EACH ROW EXECUTE FUNCTION public.assert_tenant_storage_column_v1('photo_storage_path', 'fieldops-evidence', 'fieldops_v2_cleaning_checks');
CREATE TRIGGER trg_fieldops_v2_incidents_storage_key_v1
  AFTER INSERT OR UPDATE OF organization_id, photo_storage_path ON public.fieldops_v2_incidents
  FOR EACH ROW EXECUTE FUNCTION public.assert_tenant_storage_column_v1('photo_storage_path', 'fieldops-evidence', 'fieldops_v2_incidents');
CREATE TRIGGER trg_shipment_holds_storage_key_v1
  AFTER INSERT OR UPDATE OF organization_id, photo_storage_path ON public.shipment_holds
  FOR EACH ROW EXECUTE FUNCTION public.assert_tenant_storage_column_v1('photo_storage_path', 'fieldops-evidence', 'shipment_holds');

CREATE FUNCTION public.capture_fieldops_vehicle_photo_storage_ownership_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
DECLARE v_path TEXT;
BEGIN
  FOR v_path IN SELECT value FROM jsonb_each_text(NEW.angle_paths) LOOP
    PERFORM public.register_storage_object_ownership_v1(
      'fieldops-evidence', v_path, NEW.organization_id, 'fieldops_v2_vehicle_photos', NEW.id);
  END LOOP;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.capture_fieldops_vehicle_photo_storage_ownership_v1() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER trg_fieldops_v2_vehicle_photos_storage_key_v1
  AFTER INSERT OR UPDATE OF organization_id, angle_paths ON public.fieldops_v2_vehicle_photos
  FOR EACH ROW EXECUTE FUNCTION public.capture_fieldops_vehicle_photo_storage_ownership_v1();

-- Inline template resolution copies shared fonts and global catalog logos.
CREATE FUNCTION public.shared_label_storage_path_v1(p_path TEXT)
RETURNS BOOLEAN LANGUAGE sql STABLE SET search_path TO pg_catalog AS $$
  SELECT public.valid_storage_location_v1('label-render-assets', p_path)
    AND p_path COLLATE "C" ~ '^[A-Za-z][A-Za-z0-9._-]*/' AND p_path !~* '^[0-9a-f-]{36}/'
    AND (p_path ~ '^(fonts|global)/' OR EXISTS (
      SELECT FROM public.label_template_specs s
      WHERE s.organization_id = public.marketplace_system_org_id_v1() AND s.template_scope_type = 'global'
        AND (s.asset_refs || COALESCE(s.renderer_config->'assets', '[]'))
            @> jsonb_build_array(jsonb_build_object('path', p_path))));
$$;
REVOKE ALL ON FUNCTION public.shared_label_storage_path_v1(TEXT) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.assert_label_template_asset_refs_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
DECLARE v_path TEXT;
BEGIN
  FOR v_path IN
    SELECT DISTINCT ref->>'path'
      FROM jsonb_array_elements(NEW.asset_refs || COALESCE(NEW.renderer_config->'assets', '[]')) ref
  LOOP
    IF public.shared_label_storage_path_v1(v_path) THEN
      IF EXISTS (SELECT FROM public.storage_object_ownership_v1
                  WHERE bucket_id = 'label-render-assets' AND object_name = v_path)
         OR EXISTS (SELECT FROM public.storage_object_ambiguity_v1
                    WHERE bucket_hash = extensions.digest('label-render-assets'::text, 'sha256')
                      AND name_hash = extensions.digest(v_path, 'sha256')) THEN
        RAISE EXCEPTION 'storage_object_ownership_conflict' USING ERRCODE = '42501';
      END IF;
      CONTINUE;
    END IF;
    IF NEW.template_scope_type = 'global' THEN
      RAISE EXCEPTION 'storage_reference_not_canonical' USING ERRCODE = '42501';
    END IF;
    PERFORM public.register_storage_object_ownership_v1(
      'label-render-assets', v_path, NEW.organization_id, 'label_template_specs', NEW.id);
  END LOOP;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.assert_label_template_asset_refs_v1() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER trg_label_template_asset_refs_v1
  AFTER INSERT OR UPDATE OF organization_id, template_scope_type, asset_refs, renderer_config ON public.label_template_specs
  FOR EACH ROW EXECUTE FUNCTION public.assert_label_template_asset_refs_v1();

-- Driver-application document reservation now emits the same canonical tenant prefix as every other Storage writer.
CREATE OR REPLACE FUNCTION public.driver_application_document_reserve_v1(
  p_status_token UUID, p_retry_key UUID, p_documents JSONB, p_note TEXT DEFAULT NULL,
  p_storage_bucket TEXT DEFAULT 'fieldops-evidence'
) RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $$
DECLARE
  r public.marketplace_participant_requests%ROWTYPE;
  a public.driver_application_document_attempts%ROWTYPE;
  v_docs JSONB; v_types JSONB; v_requested JSONB; v_hash TEXT; v_id UUID := gen_random_uuid();
  v_organization_id UUID;
  v_bucket storage.buckets%ROWTYPE;
BEGIN
  SELECT * INTO r FROM public.marketplace_participant_requests
    WHERE public_status_token = p_status_token FOR UPDATE;
  IF r.id IS NULL THEN RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code','request_not_found')); END IF;
  SELECT * INTO v_bucket FROM storage.buckets WHERE id=p_storage_bucket AND public=FALSE;
  IF v_bucket.id IS NULL THEN RAISE EXCEPTION 'document_bucket_unavailable' USING ERRCODE='23514'; END IF;
  IF p_retry_key IS NULL OR jsonb_typeof(p_documents) IS DISTINCT FROM 'array'
    OR jsonb_array_length(p_documents) NOT BETWEEN 1 AND 12 OR length(COALESCE(p_note,'')) > 2000 THEN
    RAISE EXCEPTION 'invalid_document_manifest' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_documents) d
    WHERE jsonb_typeof(d) IS DISTINCT FROM 'object' OR btrim(COALESCE(d->>'type','')) = ''
      OR length(d->>'type') > 100 OR COALESCE(d->>'sha256','') !~ '^[a-f0-9]{64}$'
      OR COALESCE(d->>'size_bytes','') !~ '^[0-9]{1,8}$'
      OR (d->>'size_bytes')::BIGINT NOT BETWEEN 1 AND LEAST(COALESCE(v_bucket.file_size_limit,10485760),10485760)
      OR (v_bucket.allowed_mime_types IS NOT NULL AND NOT (d->>'content_type'=ANY(v_bucket.allowed_mime_types)))
      OR COALESCE(d->>'content_type','') NOT IN ('image/jpeg','image/png','application/pdf','application/json')
      OR d ?| ARRAY['status','verified_at','verified_by_user_id','storage_key','storage_bucket','ref']) THEN
    RAISE EXCEPTION 'invalid_document_manifest' USING ERRCODE = '22023';
  END IF;
  SELECT jsonb_agg(jsonb_build_object('type',btrim(d->>'type'),'sha256',d->>'sha256',
      'size_bytes',(d->>'size_bytes')::BIGINT,'content_type',d->>'content_type',
      'file_name',left(COALESCE(d->>'file_name','document'),180)) ORDER BY d->>'type',d->>'sha256')
    INTO v_docs FROM jsonb_array_elements(p_documents) d;
  SELECT jsonb_agg(value ORDER BY value) INTO v_types
    FROM (SELECT DISTINCT d->>'type' AS value FROM jsonb_array_elements(v_docs) d) t;
  v_hash := encode(digest(v_docs::TEXT || E'\n' || COALESCE(p_note,'') || E'\n' || v_bucket.id, 'sha256'),'hex');
  SELECT * INTO a FROM public.driver_application_document_attempts
    WHERE request_id=r.id AND retry_key=p_retry_key FOR UPDATE;
  IF a.id IS NOT NULL THEN
    IF a.manifest_hash <> v_hash THEN RAISE EXCEPTION 'document_attempt_payload_changed' USING ERRCODE='23514'; END IF;
    RETURN jsonb_build_object('ok',TRUE,'attempt_id',a.id,'state',a.state,'new_attempt',FALSE,
      'cleanup_state',a.cleanup_state,'result',a.result);
  END IF;
  v_requested := public.driver_application_requested_types_v1(r.decision_metadata);
  IF r.status <> 'pending' OR r.reviewed_at IS NULL
    OR lower(COALESCE(r.decision_metadata->>'request_additional_docs','false')) NOT IN ('true','t','1','yes') THEN
    RETURN jsonb_build_object('ok',FALSE,'error',jsonb_build_object('code','additional_documents_not_requested'));
  END IF;
  IF NOT v_types @> v_requested THEN
    RETURN jsonb_build_object('ok',FALSE,'error',jsonb_build_object('code','requested_documents_missing'));
  END IF;
  IF EXISTS (SELECT 1 FROM public.driver_application_document_attempts WHERE request_id=r.id AND state='reserved') THEN
    RETURN jsonb_build_object('ok',FALSE,'error',jsonb_build_object('code','document_attempt_in_progress'));
  END IF;
  v_organization_id := COALESCE(r.approved_organization_id, r.requested_organization_id, public.marketplace_system_org_id_v1());
  SELECT jsonb_agg(d || jsonb_build_object('storage_bucket',v_bucket.id,
      'storage_key',v_organization_id::text||'/driver-applications/'||r.id||'/'||v_id||'/'||n||'-'||(d->>'sha256')) ORDER BY n)
    INTO v_docs FROM jsonb_array_elements(v_docs) WITH ORDINALITY t(d,n);
  INSERT INTO public.driver_application_document_attempts(id,request_id,retry_key,reviewed_at,requested_types,manifest,manifest_hash,note,review_revision)
    VALUES(v_id,r.id,p_retry_key,r.reviewed_at,v_requested,v_docs,v_hash,NULLIF(p_note,''),r.document_review_revision);
  RETURN jsonb_build_object('ok',TRUE,'attempt_id',v_id,'state','reserved','new_attempt',TRUE,
    'organization_id',v_organization_id,'request_id',r.id,'manifest',v_docs);
END; $$;
REVOKE ALL ON FUNCTION public.driver_application_document_reserve_v1(UUID, UUID, JSONB, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.driver_application_document_reserve_v1(UUID, UUID, JSONB, TEXT, TEXT) TO service_role;

CREATE FUNCTION public.capture_driver_application_storage_ownership_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
DECLARE
  v_org UUID;
  v_document JSONB;
BEGIN
  SELECT COALESCE(r.approved_organization_id, r.requested_organization_id, public.marketplace_system_org_id_v1())
    INTO STRICT v_org FROM public.marketplace_participant_requests r WHERE r.id = NEW.request_id FOR SHARE;
  FOR v_document IN SELECT value FROM jsonb_array_elements(NEW.manifest) LOOP
    PERFORM public.register_storage_object_ownership_v1(
      v_document->>'storage_bucket', v_document->>'storage_key', v_org, 'driver_application_document_attempts', NEW.id);
  END LOOP;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.capture_driver_application_storage_ownership_v1() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER trg_driver_application_storage_ownership_v1
  AFTER INSERT OR UPDATE OF request_id, manifest ON public.driver_application_document_attempts
  FOR EACH ROW EXECUTE FUNCTION public.capture_driver_application_storage_ownership_v1();

-- Classify all sources together. A first match is insufficient when unrelated
-- records point at a shared legacy path, or a prefix contradicts a tenant.
CREATE FUNCTION public.resolve_fieldops_legacy_storage_ownership_v1()
RETURNS INTEGER LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
DECLARE v_count INTEGER;
BEGIN
  LOCK TABLE public.storage_object_ownership_v1 IN SHARE ROW EXCLUSIVE MODE;
  WITH object_refs(bucket_id, object_name, organization_id, source_table, source_id) AS (
    SELECT bucket_id, object_name, organization_id, source_table, source_id FROM public.storage_object_ownership_v1
    UNION ALL
    SELECT storage_bucket, storage_key, organization_id, 'artifacts', id
      FROM public.artifacts WHERE storage_bucket <> 'external_url' OR storage_key !~* '^https?://[^[:space:]]+$'
    UNION ALL
    SELECT a.storage_bucket, a.storage_key, r.organization_id, r.source_table, r.source_id
      FROM public.storage_artifact_references_v1() r JOIN public.artifacts a ON a.id = r.artifact_id
     WHERE a.storage_bucket <> 'external_url' OR a.storage_key !~* '^https?://[^[:space:]]+$'
    UNION ALL
    SELECT 'labels', file_url, organization_id, 'labels', id FROM public.labels
    UNION ALL
    SELECT 'labels', output_file_url, organization_id, 'label_jobs', id FROM public.label_jobs
    UNION ALL
    SELECT 'labels', file_url, organization_id, 'label_versions', id FROM public.label_versions
    UNION ALL
    SELECT 'labels', file_url, organization_id, 'label_artifacts', id FROM public.label_artifacts
    UNION ALL
    SELECT 'fieldops-evidence', storage_path, organization_id, 'fieldops_v2_kyc_docs', id FROM public.fieldops_v2_kyc_docs
    UNION ALL
    SELECT 'fieldops-evidence', istimara_storage_path, organization_id, 'fieldops_v2_vehicles', id FROM public.fieldops_v2_vehicles
    UNION ALL
    SELECT 'fieldops-evidence', photo_storage_path, organization_id, 'fieldops_v2_cleaning_checks', id FROM public.fieldops_v2_cleaning_checks
    UNION ALL
    SELECT 'fieldops-evidence', photo_storage_path, organization_id, 'fieldops_v2_incidents', id FROM public.fieldops_v2_incidents
    UNION ALL
    SELECT 'fieldops-evidence', photo_storage_path, organization_id, 'shipment_holds', id FROM public.shipment_holds

    UNION ALL
    SELECT 'fieldops-evidence', COALESCE(path.value, ''), p.organization_id, 'fieldops_v2_vehicle_photos', p.id
      FROM public.fieldops_v2_vehicle_photos p CROSS JOIN LATERAL jsonb_each_text(p.angle_paths) path
    UNION ALL
    SELECT COALESCE(d->>'storage_bucket', ''), COALESCE(d->>'storage_key', ''),
           COALESCE(r.approved_organization_id, r.requested_organization_id, public.marketplace_system_org_id_v1()),
           'driver_application_document_attempts', a.id
      FROM public.driver_application_document_attempts a
      JOIN public.marketplace_participant_requests r ON r.id = a.request_id
      CROSS JOIN LATERAL jsonb_array_elements(a.manifest) d
  ), refs AS (
    SELECT *, NULL::text AS template_scope FROM object_refs
    UNION ALL
    SELECT 'label-render-assets', COALESCE(ref->>'path', ''), s.organization_id,
           'label_template_specs', s.id, s.template_scope_type
      FROM public.label_template_specs s CROSS JOIN LATERAL jsonb_array_elements(
        s.asset_refs || COALESCE(s.renderer_config->'assets', '[]')) ref
  ), owners AS (
    SELECT DISTINCT ON (bucket_id, object_name, organization_id) *,
      bool_and(template_scope IS NOT NULL) OVER asset AS templates_only,
      bool_or(template_scope IS NOT DISTINCT FROM 'global') OVER asset AS global_asset
      FROM refs WHERE object_name IS NOT NULL
      WINDOW asset AS (PARTITION BY bucket_id, object_name)
      ORDER BY bucket_id, object_name, organization_id, source_table, source_id
  ), classified AS (
    SELECT o.*, count(*) OVER (PARTITION BY bucket_id, object_name) > 1
      OR NOT public.valid_storage_location_v1(bucket_id, object_name) OR global_asset
      OR ((bucket_id = 'label-render-assets' OR object_name ~* '^[0-9a-f-]{36}(/|$)')
          AND NOT public.is_organization_storage_key_v1(organization_id, object_name)) AS blocked
    FROM owners o
    -- A normal copied default is neither tenant data nor an erasure blocker.
    WHERE NOT (templates_only AND public.shared_label_storage_path_v1(object_name))
  ), blocked AS (
    INSERT INTO public.storage_object_ambiguity_v1(bucket_id, object_name, organization_id, source_table, source_id)
    SELECT bucket_id, object_name, organization_id, source_table, source_id FROM classified WHERE blocked
    ON CONFLICT DO NOTHING RETURNING 1
  ), quarantined AS (
    -- A later import may reveal a second owner. Revoke only the derived claim.
    DELETE FROM public.storage_object_ownership_v1 o USING classified b
      WHERE b.blocked AND o.bucket_id = b.bucket_id AND o.object_name = b.object_name
  ), recorded AS (
    INSERT INTO public.storage_object_ownership_v1(bucket_id, object_name, organization_id, source_table, source_id)
    SELECT c.bucket_id, c.object_name, c.organization_id, c.source_table, c.source_id FROM classified c
     WHERE NOT c.blocked AND NOT EXISTS (
       SELECT FROM public.storage_object_ambiguity_v1 a
       WHERE a.bucket_hash = extensions.digest(c.bucket_id, 'sha256') AND a.name_hash = extensions.digest(c.object_name, 'sha256'))
    ON CONFLICT DO NOTHING RETURNING 1
  )
  SELECT (SELECT count(*) FROM blocked) + (SELECT count(*) FROM recorded) INTO v_count;
  RETURN v_count;
END;
$$;
REVOKE ALL ON FUNCTION public.resolve_fieldops_legacy_storage_ownership_v1() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_fieldops_legacy_storage_ownership_v1() TO service_role;
SELECT public.resolve_fieldops_legacy_storage_ownership_v1();

COMMIT;
