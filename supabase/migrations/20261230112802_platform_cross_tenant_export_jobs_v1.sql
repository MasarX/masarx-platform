-- Restrictive policies override other Storage policies that allow owner access.
BEGIN;
SET LOCAL lock_timeout = '30s';

INSERT INTO storage.buckets (id, name, public)
VALUES ('platform-exports', 'platform-exports', false)
ON CONFLICT (id) DO UPDATE SET public = false;

CREATE POLICY platform_exports_service_objects ON storage.objects AS RESTRICTIVE
  FOR ALL TO anon, authenticated, ui_rpc_executor
  USING (bucket_id <> 'platform-exports') WITH CHECK (bucket_id <> 'platform-exports');
CREATE POLICY platform_exports_private_bucket ON storage.buckets AS RESTRICTIVE
  FOR ALL TO anon, authenticated, ui_rpc_executor
  USING (id <> 'platform-exports') WITH CHECK (id <> 'platform-exports');

CREATE FUNCTION public.platform_export_text_v1(p_value jsonb)
RETURNS text LANGUAGE sql IMMUTABLE SET search_path TO pg_catalog, pg_temp AS $$
  SELECT CASE WHEN jsonb_typeof(p_value) = 'string' THEN
    NULLIF(btrim(p_value #>> '{}', E' \t\n\r\f\013' ||
      U&'\0085\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\200B\2028\2029\202F\205F\3000\FEFF'), '')
  END;
$$;

CREATE FUNCTION public.platform_export_staff_v1()
RETURNS uuid LANGUAGE plpgsql STABLE SET search_path TO pg_catalog, pg_temp AS $$
DECLARE v_actor uuid := public.assert_platform_staff_v1('platform_exports.create');
BEGIN
  IF auth.jwt()->>'aal' IS DISTINCT FROM 'aal2' OR request_guard.privileged_session_allowed_v1() IS NOT TRUE
     OR (public.support_session_for_user_v1(v_actor)).id IS NOT NULL THEN
    RAISE EXCEPTION 'privileged_session_required' USING ERRCODE = '42501';
  END IF;
  RETURN v_actor;
END;
$$;

-- Register a platform-only role without assigning anyone or changing directory readers.
INSERT INTO public.lookup_values (lookup_definition_id, value, label, status, metadata)
SELECT id, 'platform_exports.create', 'Create cross-tenant exports', 'active', '{"resource":"platform_exports","action":"create"}'
FROM public.lookup_definitions WHERE category = 'rbac_permission'
ON CONFLICT (lookup_definition_id, value) DO NOTHING;

INSERT INTO public.rbac_role_templates (key, name, metadata)
VALUES ('platform_exporter', 'Platform exporter', '{"scope_type":"platform"}')
ON CONFLICT (key) DO NOTHING;

INSERT INTO public.rbac_role_template_permissions (role_template_id, permission_id)
SELECT t.id, p.id FROM public.rbac_role_templates t
JOIN public.lookup_definitions d ON d.category = 'rbac_permission'
JOIN public.lookup_values p ON p.lookup_definition_id = d.id AND p.organization_id IS NULL
WHERE t.key IN ('platform_exporter', 'super_admin') AND p.value = 'platform_exports.create' AND p.status = 'active'
ON CONFLICT (role_template_id, permission_id) DO NOTHING;

SELECT public.upsert_settings_value_v1('access_control_policy', s.scope_type, s.scope_id,
  jsonb_set(jsonb_set(v.value, '{capabilities}', (v.value->'capabilities') ||
    '[{"key":"platform_exports.create","label":"Create cross-tenant exports"}]'::jsonb),
    '{roles}', (v.value->'roles') ||
    '[{"key":"platform_exporter","label":"Platform exporter","capability_keys":["platform_exports.create"]}]'::jsonb),
  'migration:20261230112802_platform_cross_tenant_export_jobs_v1.sql', v.schema_version, 'Register the platform export capability')
FROM public.settings s JOIN public.settings_versions v ON v.id = s.settings_version_id AND v.scope_hash = s.scope_hash
WHERE s.category = 'access_control_policy' AND s.scope_type = 'global' AND s.scope_id IS NULL
  AND NOT (v.value->'capabilities' @> '[{"key":"platform_exports.create"}]'::jsonb)
  AND NOT (v.value->'roles' @> '[{"key":"platform_exporter"}]'::jsonb);

CREATE TABLE public.platform_export_redaction_policies (
  policy_key text PRIMARY KEY,
  description text NOT NULL,
  removed_fields text[] NOT NULL CHECK (cardinality(removed_fields) > 0),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT statement_timestamp()
);
WITH standard AS (
  SELECT ARRAY[
    'metadata','settings','credentials','password','password_hash','token','api_key','secret',
    'notes','subject','special_instructions','contact','contacts','contact_phone','contact_email',
    'email','phone','phone_number','phone_number_normalized','phone_validation_message','sa_short_code',
    'raw_input','normalized_line1','normalized_line2','line1','line2',
    'district','city','province','postal_code','country','building_number','additional_directions',
    'address','address_line_1','address_line1','street','building','unit','short_national_address',
    'coordinates','latitude','longitude','lat','lng','lon'
  ] AS fields
)
INSERT INTO public.platform_export_redaction_policies (policy_key, description, removed_fields)
SELECT 'standard', 'Remove direct contact and free-form address fields.', fields FROM standard
UNION ALL
SELECT 'strict', 'Standard redaction plus personal names.', fields || ARRAY['name','full_name','recipient_name'] FROM standard;

CREATE TABLE public.platform_export_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  requested_by uuid NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
  ticket_reference text NOT NULL CHECK (public.platform_export_text_v1(to_jsonb(ticket_reference)) IS NOT NULL),
  reason text NOT NULL CHECK (public.platform_export_text_v1(to_jsonb(reason)) IS NOT NULL),
  redaction_policy text NOT NULL REFERENCES public.platform_export_redaction_policies(policy_key),
  status text NOT NULL DEFAULT 'queued',
  artifact_bucket text,
  artifact_key text,
  artifact_expires_at timestamptz,
  row_count bigint NOT NULL DEFAULT 0 CHECK (row_count >= 0),
  error_code text,
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  started_at timestamptz,
  completed_at timestamptz,
  cancelled_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  CONSTRAINT platform_export_jobs_artifact_ck CHECK (
    (artifact_bucket IS NULL AND artifact_key IS NULL AND artifact_expires_at IS NULL)
    OR (artifact_bucket IS NOT NULL AND artifact_bucket = 'platform-exports'
        AND artifact_key IS NOT DISTINCT FROM ('platform-exports/' || id::text || '/export.json')
        AND artifact_expires_at IS NOT NULL)
  ),
  CONSTRAINT platform_export_jobs_artifact_expiry_ck CHECK (artifact_expires_at IS NULL OR artifact_expires_at > created_at)
);
CREATE TABLE public.platform_export_job_tenants (
  job_id uuid NOT NULL REFERENCES public.platform_export_jobs(id) ON DELETE CASCADE,
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE RESTRICT,
  PRIMARY KEY (job_id, organization_id)
);
CREATE TABLE public.platform_export_job_datasets (
  job_id uuid NOT NULL REFERENCES public.platform_export_jobs(id) ON DELETE CASCADE,
  dataset text NOT NULL,
  PRIMARY KEY (job_id, dataset)
);
CREATE TABLE public.platform_export_job_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  job_id uuid NOT NULL REFERENCES public.platform_export_jobs(id) ON DELETE CASCADE,
  event_type text NOT NULL CHECK (event_type = lower(event_type) AND btrim(event_type) <> ''),
  actor_user_id uuid REFERENCES public.users(id) ON DELETE SET NULL,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(metadata) = 'object'),
  created_at timestamptz NOT NULL DEFAULT statement_timestamp()
);

INSERT INTO public.lookup_definitions (category, description, owner_role, approval_policy, is_mutable)
VALUES ('platform_export_status', 'Platform export job status', 'engineering', 'tier_1', false),
       ('platform_export_dataset', 'Platform export dataset', 'engineering', 'tier_1', false);
WITH contracts AS (
  INSERT INTO public.lookup_column_contracts (table_name, column_name, lookup_category, allowed_values)
  VALUES ('platform_export_jobs', 'status', 'platform_export_status',
          ARRAY['queued','processing','ready','cancelled','failed','expired']),
         ('platform_export_job_datasets', 'dataset', 'platform_export_dataset',
          ARRAY['organization','users','clients','senders','recipients','addresses','shipments',
                'scan_events','tasks','route_runs','support_cases','billing_invoices'])
  RETURNING lookup_category, allowed_values
)
INSERT INTO public.lookup_values (lookup_definition_id, value, label, sort_order, status)
SELECT d.id, v.key, initcap(replace(v.key, '_', ' ')), v.pos, 'active'
FROM contracts c JOIN public.lookup_definitions d ON d.category = c.lookup_category
CROSS JOIN LATERAL unnest(c.allowed_values) WITH ORDINALITY v(key, pos);
CREATE TRIGGER trg_lookup_contract_b9e0ff564301 BEFORE INSERT OR UPDATE OF status ON public.platform_export_jobs
  FOR EACH ROW EXECUTE FUNCTION public.enforce_lookup_column_contracts();
CREATE TRIGGER trg_lookup_contract_5ffc9083dd8a BEFORE INSERT OR UPDATE OF dataset ON public.platform_export_job_datasets
  FOR EACH ROW EXECUTE FUNCTION public.enforce_lookup_column_contracts();

INSERT INTO public.table_contracts (table_name, created_at_required, updated_at_required, audit_enabled, notes)
VALUES
  ('platform_export_redaction_policies', true, false, false, 'Policy definitions are versioned in migrations.'),
  ('platform_export_jobs', true, true, false, 'State changes are recorded in platform_export_job_events.'),
  ('platform_export_job_tenants', false, false, false, 'Immutable tenant scope of an audited export request.'),
  ('platform_export_job_datasets', false, false, false, 'Immutable dataset scope of an audited export request.'),
  ('platform_export_job_events', true, false, false, 'Export audit history.');

CREATE INDEX platform_export_jobs_requester_idx ON public.platform_export_jobs (requested_by, created_at DESC);
CREATE INDEX platform_export_jobs_policy_idx ON public.platform_export_jobs (redaction_policy);
CREATE INDEX platform_export_job_events_actor_idx ON public.platform_export_job_events (actor_user_id);
CREATE INDEX platform_export_jobs_status_idx ON public.platform_export_jobs (status, created_at DESC);
CREATE INDEX platform_export_job_tenants_org_idx ON public.platform_export_job_tenants (organization_id, job_id);
CREATE INDEX platform_export_job_events_job_idx ON public.platform_export_job_events (job_id, created_at DESC);
ALTER TABLE public.platform_export_redaction_policies ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.platform_export_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.platform_export_job_tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.platform_export_job_datasets ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.platform_export_job_events ENABLE ROW LEVEL SECURITY;
CREATE POLICY platform_export_policies_rpc_only ON public.platform_export_redaction_policies
  AS RESTRICTIVE FOR ALL TO authenticated, ui_rpc_executor USING (false) WITH CHECK (false);
CREATE POLICY platform_export_jobs_rpc_only ON public.platform_export_jobs
  AS RESTRICTIVE FOR ALL TO authenticated, ui_rpc_executor USING (false) WITH CHECK (false);
CREATE POLICY platform_export_job_tenants_rpc_only ON public.platform_export_job_tenants
  AS RESTRICTIVE FOR ALL TO authenticated, ui_rpc_executor USING (false) WITH CHECK (false);
CREATE POLICY platform_export_job_datasets_rpc_only ON public.platform_export_job_datasets
  AS RESTRICTIVE FOR ALL TO authenticated, ui_rpc_executor USING (false) WITH CHECK (false);
CREATE POLICY platform_export_job_events_rpc_only ON public.platform_export_job_events
  AS RESTRICTIVE FOR ALL TO authenticated, ui_rpc_executor USING (false) WITH CHECK (false);

CREATE FUNCTION public.platform_export_scope_open_v1(p_job_id uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path TO pg_catalog, pg_temp AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.platform_export_jobs j
    JOIN public.platform_export_redaction_policies p ON p.policy_key = j.redaction_policy AND p.active
    JOIN public.users u ON u.id = j.requested_by
    CROSS JOIN LATERAL public.access_eval_capability_v1(public.access_decision_policy_v1('global', NULL),
      'platform_exports.create', 'global', NULL, u.id, u.user_type) rights
    WHERE j.id = p_job_id AND u.access_scope_type = 'platform' AND u.status = 'active' AND rights.allowed
      AND public.organization_access_open_v1(u.organization_id)
      AND (public.support_session_for_user_v1(u.id)).id IS NULL
  ) AND COALESCE((
    SELECT bool_and(public.organization_access_open_v1(t.organization_id))
    FROM public.platform_export_job_tenants t WHERE t.job_id = p_job_id
  ), false);
$$;

CREATE FUNCTION public.platform_export_close_tenant_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.status = NEW.status THEN RETURN NEW; END IF;
  WITH stopped AS (
    UPDATE public.platform_export_jobs j
       SET status = CASE WHEN j.status = 'ready' THEN 'expired' ELSE 'cancelled' END,
           cancelled_at = CASE WHEN j.status <> 'ready' THEN statement_timestamp() END,
           updated_at = statement_timestamp()
      FROM public.platform_export_job_tenants t
     WHERE t.organization_id = NEW.organization_id AND t.job_id = j.id
       AND j.status IN ('queued', 'processing', 'ready')
    RETURNING j.id, j.status
  )
  INSERT INTO public.platform_export_job_events (job_id, event_type, metadata)
  SELECT id, status, jsonb_build_object('cause', 'tenant_closed') FROM stopped;

  IF NEW.status = 'erased' THEN
    UPDATE public.platform_export_jobs j
       SET ticket_reference = 'Erased', reason = 'Erased', error_code = NULL, updated_at = statement_timestamp()
      FROM public.platform_export_job_tenants t
     WHERE t.organization_id = NEW.organization_id AND t.job_id = j.id;
    UPDATE public.platform_export_job_events e
       SET metadata = e.metadata - ARRAY['ticket_reference','reason','error_code']
      FROM public.platform_export_job_tenants t
     WHERE t.organization_id = NEW.organization_id AND t.job_id = e.job_id
       AND e.metadata ?| ARRAY['ticket_reference','reason','error_code'];
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER platform_export_close_tenant
  AFTER INSERT OR UPDATE OF status ON public.organization_lifecycle
  FOR EACH ROW WHEN (NEW.status IN ('closed','erased'))
  EXECUTE FUNCTION public.platform_export_close_tenant_v1();

CREATE OR REPLACE FUNCTION public.platform_export_job_json_v1(p_job_id uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
  SELECT jsonb_build_object(
    'id', j.id, 'status', CASE WHEN j.status = 'ready' AND j.artifact_expires_at <= now() THEN 'expired' ELSE j.status END,
    'ticket_reference', j.ticket_reference, 'reason', j.reason, 'redaction_policy', j.redaction_policy,
    'tenant_ids', COALESCE((SELECT jsonb_agg(organization_id ORDER BY organization_id) FROM public.platform_export_job_tenants WHERE job_id = j.id), '[]'::jsonb),
    'tenant_names', COALESCE((SELECT jsonb_agg(o.name ORDER BY o.name) FROM public.platform_export_job_tenants t JOIN public.organizations o ON o.id = t.organization_id WHERE t.job_id = j.id), '[]'::jsonb),
    'datasets', COALESCE((SELECT jsonb_agg(dataset ORDER BY dataset) FROM public.platform_export_job_datasets WHERE job_id = j.id), '[]'::jsonb),
    'row_count', j.row_count, 'artifact_expires_at', j.artifact_expires_at,
    'created_at', j.created_at, 'started_at', j.started_at, 'completed_at', j.completed_at, 'cancelled_at', j.cancelled_at,
    'requested_by', j.requested_by
  ) FROM public.platform_export_jobs j WHERE j.id = p_job_id;
$function$;

CREATE FUNCTION api.platform_export_enqueue_v1(p_args jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
DECLARE
  v_actor uuid := public.platform_export_staff_v1();
  v_job uuid := gen_random_uuid();
  v_tenants uuid[];
  v_datasets text[];
  v_policy text := public.platform_export_text_v1(p_args -> 'redaction_policy');
  v_ticket text := public.platform_export_text_v1(p_args -> 'ticket_reference');
  v_reason text := public.platform_export_text_v1(p_args -> 'reason');
BEGIN
  IF jsonb_typeof(p_args -> 'tenant_ids') IS DISTINCT FROM 'array'
     OR jsonb_array_length(p_args -> 'tenant_ids') NOT BETWEEN 1 AND 50 THEN
    RAISE EXCEPTION 'tenant_selection_required' USING ERRCODE = '22023';
  END IF;
  IF jsonb_typeof(p_args -> 'datasets') IS DISTINCT FROM 'array'
     OR jsonb_array_length(p_args -> 'datasets') NOT BETWEEN 1 AND 12 THEN
    RAISE EXCEPTION 'dataset_selection_required' USING ERRCODE = '22023';
  END IF;
  IF v_ticket IS NULL THEN RAISE EXCEPTION 'ticket_reference_required' USING ERRCODE = '22023'; END IF;
  IF v_reason IS NULL THEN RAISE EXCEPTION 'reason_required' USING ERRCODE = '22023'; END IF;
  v_tenants := ARRAY(SELECT DISTINCT value::uuid FROM jsonb_array_elements_text(p_args -> 'tenant_ids') ORDER BY 1);
  v_datasets := ARRAY(SELECT DISTINCT value FROM jsonb_array_elements_text(p_args -> 'datasets') ORDER BY 1);
  IF cardinality(v_tenants) <> jsonb_array_length(p_args -> 'tenant_ids') THEN RAISE EXCEPTION 'duplicate_tenant_selection' USING ERRCODE = '22023'; END IF;
  IF cardinality(v_datasets) <> jsonb_array_length(p_args -> 'datasets') THEN RAISE EXCEPTION 'duplicate_dataset_selection' USING ERRCODE = '22023'; END IF;
  IF NOT EXISTS (SELECT FROM public.lookup_column_contracts WHERE table_schema = 'public'
      AND table_name = 'platform_export_job_datasets' AND column_name = 'dataset' AND v_datasets <@ allowed_values) THEN
    RAISE EXCEPTION 'export_dataset_unknown' USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.platform_export_redaction_policies WHERE policy_key = v_policy AND active) THEN
    RAISE EXCEPTION 'redaction_policy_unknown' USING ERRCODE = '22023';
  END IF;
  -- Serialize with tenant_lifecycle_change_v1 before reading the lifecycle.
  PERFORM id FROM public.organizations WHERE id = ANY(v_tenants) ORDER BY id FOR KEY SHARE;
  IF (SELECT count(*) FROM public.organizations
    WHERE id = ANY(v_tenants) AND id <> '00000000-0000-0000-0000-000000000000'
      AND public.organization_access_open_v1(id)) <> cardinality(v_tenants) THEN
    RAISE EXCEPTION 'tenant_selection_out_of_scope' USING ERRCODE = '42501';
  END IF;
  INSERT INTO public.platform_export_jobs (id, requested_by, ticket_reference, reason, redaction_policy)
  VALUES (v_job, v_actor, v_ticket, v_reason, v_policy);
  INSERT INTO public.platform_export_job_tenants (job_id, organization_id) SELECT v_job, unnest(v_tenants);
  INSERT INTO public.platform_export_job_datasets (job_id, dataset) SELECT v_job, unnest(v_datasets);
  INSERT INTO public.platform_export_job_events (job_id, event_type, actor_user_id, metadata)
  VALUES (v_job, 'requested', v_actor, jsonb_build_object('ticket_reference', v_ticket, 'reason', v_reason, 'redaction_policy', v_policy, 'tenant_count', cardinality(v_tenants), 'dataset_count', cardinality(v_datasets)));
  RETURN public.platform_export_job_json_v1(v_job);
END;
$function$;

CREATE FUNCTION api.ui_platform_export_jobs_v1()
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
DECLARE v_actor uuid := public.platform_export_staff_v1();
BEGIN
  RETURN jsonb_build_object('jobs', ARRAY(SELECT public.platform_export_job_json_v1(id)
    FROM public.platform_export_jobs WHERE requested_by = v_actor ORDER BY created_at DESC LIMIT 100));
END;
$function$;

CREATE FUNCTION api.platform_export_cancel_v1(p_args jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
DECLARE
  v_job uuid := NULLIF(p_args ->> 'job_id', '')::uuid;
  v_reason text := public.platform_export_text_v1(p_args -> 'reason');
  v_status text;
BEGIN
  PERFORM public.platform_export_staff_v1();
  IF p_args ? 'reason' AND v_reason IS NULL THEN RAISE EXCEPTION 'reason_required' USING ERRCODE = '22023'; END IF;
  v_reason := COALESCE(v_reason, 'Cancelled by platform staff');
  SELECT status INTO v_status FROM public.platform_export_jobs WHERE id = v_job AND requested_by = auth.uid() FOR UPDATE;
  IF v_status IS NULL THEN RAISE EXCEPTION 'export_job_not_found' USING ERRCODE = 'P0002'; END IF;
  IF v_status NOT IN ('queued','processing') THEN RAISE EXCEPTION 'export_job_not_cancellable' USING ERRCODE = '22023'; END IF;
  UPDATE public.platform_export_jobs SET status = 'cancelled', cancelled_at = statement_timestamp(), updated_at = statement_timestamp(), error_code = v_reason WHERE id = v_job;
  INSERT INTO public.platform_export_job_events (job_id, event_type, actor_user_id, metadata) VALUES (v_job, 'cancelled', auth.uid(), jsonb_build_object('reason', v_reason));
  RETURN public.platform_export_job_json_v1(v_job);
END;
$function$;

CREATE FUNCTION api.platform_export_download_v1(p_job_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
DECLARE v_job public.platform_export_jobs;
BEGIN
  PERFORM public.platform_export_staff_v1();
  SELECT * INTO v_job FROM public.platform_export_jobs WHERE id = p_job_id AND requested_by = auth.uid() FOR SHARE;
  IF v_job.id IS NULL THEN RAISE EXCEPTION 'export_job_not_found' USING ERRCODE = 'P0002'; END IF;
  IF v_job.status <> 'ready' OR v_job.artifact_expires_at IS NULL OR v_job.artifact_expires_at <= clock_timestamp()
     OR v_job.artifact_key IS DISTINCT FROM ('platform-exports/' || p_job_id::text || '/export.json')
     OR NOT public.platform_export_scope_open_v1(p_job_id)
     OR NOT EXISTS (SELECT 1 FROM storage.buckets WHERE id = v_job.artifact_bucket AND public IS FALSE) THEN
    RAISE EXCEPTION 'export_artifact_unavailable' USING ERRCODE = '22023';
  END IF;
  INSERT INTO public.platform_export_job_events (job_id, event_type, actor_user_id)
  VALUES (p_job_id, 'download_authorized', auth.uid());
  RETURN jsonb_build_object('job_id', v_job.id, 'bucket', v_job.artifact_bucket, 'key', v_job.artifact_key, 'expires_at', v_job.artifact_expires_at);
END;
$function$;

REVOKE ALL ON SEQUENCE public.platform_export_job_events_id_seq FROM PUBLIC, anon, authenticated, service_role, ui_rpc_executor;
REVOKE ALL ON TABLE
  public.platform_export_redaction_policies,
  public.platform_export_jobs,
  public.platform_export_job_tenants,
  public.platform_export_job_datasets,
  public.platform_export_job_events
  FROM PUBLIC, anon, authenticated, service_role, ui_rpc_executor;
REVOKE ALL ON FUNCTION
  public.platform_export_text_v1(jsonb), public.platform_export_staff_v1(),
  public.platform_export_scope_open_v1(uuid), public.platform_export_close_tenant_v1(),
  public.platform_export_job_json_v1(uuid),
  api.ui_platform_export_jobs_v1(),
  api.platform_export_enqueue_v1(jsonb),
  api.platform_export_cancel_v1(jsonb),
  api.platform_export_download_v1(uuid)
  FROM PUBLIC, anon, authenticated, service_role, ui_rpc_executor;
GRANT EXECUTE ON FUNCTION
  api.ui_platform_export_jobs_v1(),
  api.platform_export_enqueue_v1(jsonb),
  api.platform_export_cancel_v1(jsonb),
  api.platform_export_download_v1(uuid)
  TO authenticated;
COMMIT;
