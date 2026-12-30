BEGIN; SET LOCAL lock_timeout = '30s';
CREATE TABLE public.platform_export_redaction_policies (
  policy_key text PRIMARY KEY,
  description text NOT NULL,
  removed_fields text[] NOT NULL CHECK (cardinality(removed_fields) > 0),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT statement_timestamp()
);
INSERT INTO public.platform_export_redaction_policies (policy_key, description, removed_fields)
VALUES
  ('standard', 'Remove direct contact and free-form address fields.', ARRAY[
    'email','phone','phone_number',
    'raw_input','normalized_line1','normalized_line2','line1','line2',
    'district','city','province','postal_code','country','building_number','additional_directions',
    'address','address_line_1','address_line1','street','building','unit','short_national_address',
    'coordinates','latitude','longitude','lat','lng','lon'
  ]),
  ('strict', 'Standard redaction plus personal names.', ARRAY[
    'email','phone','phone_number',
    'raw_input','normalized_line1','normalized_line2','line1','line2',
    'district','city','province','postal_code','country','building_number','additional_directions',
    'address','address_line_1','address_line1','street','building','unit','short_national_address',
    'coordinates','latitude','longitude','lat','lng','lon',
    'name','full_name','recipient_name'
  ])
ON CONFLICT (policy_key) DO NOTHING;
CREATE TABLE public.platform_export_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  requested_by uuid NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
  ticket_reference text NOT NULL CHECK (btrim(ticket_reference) <> ''),
  reason text NOT NULL CHECK (btrim(reason) <> ''),
  redaction_policy text NOT NULL REFERENCES public.platform_export_redaction_policies(policy_key),
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','processing','ready','cancelled','failed','expired')),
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
    OR (artifact_bucket IS NOT NULL AND artifact_key IS NOT NULL AND artifact_expires_at IS NOT NULL)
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
  dataset text NOT NULL CHECK (dataset IN ('organization','users','clients','senders','recipients','addresses','shipments','scan_events','tasks','route_runs','support_cases','billing_invoices')),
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
CREATE INDEX platform_export_jobs_created_idx ON public.platform_export_jobs (created_at DESC); CREATE INDEX platform_export_jobs_status_idx ON public.platform_export_jobs (status, created_at DESC);
CREATE INDEX platform_export_job_tenants_org_idx ON public.platform_export_job_tenants (organization_id, job_id); CREATE INDEX platform_export_job_events_job_idx ON public.platform_export_job_events (job_id, created_at DESC);
ALTER TABLE public.platform_export_redaction_policies ENABLE ROW LEVEL SECURITY; ALTER TABLE public.platform_export_jobs ENABLE ROW LEVEL SECURITY; ALTER TABLE public.platform_export_job_tenants ENABLE ROW LEVEL SECURITY; ALTER TABLE public.platform_export_job_datasets ENABLE ROW LEVEL SECURITY; ALTER TABLE public.platform_export_job_events ENABLE ROW LEVEL SECURITY;
CREATE POLICY platform_export_policies_platform_read ON public.platform_export_redaction_policies FOR SELECT TO authenticated, ui_rpc_executor USING (public.is_platform_user() AND public.user_has_capability_v1('organizations.read')); CREATE POLICY platform_export_jobs_platform_read ON public.platform_export_jobs FOR SELECT TO authenticated, ui_rpc_executor USING (public.is_platform_user() AND public.user_has_capability_v1('organizations.read'));
CREATE POLICY platform_export_job_tenants_platform_read ON public.platform_export_job_tenants FOR SELECT TO authenticated, ui_rpc_executor USING (public.is_platform_user() AND public.user_has_capability_v1('organizations.read'));
CREATE POLICY platform_export_job_datasets_platform_read ON public.platform_export_job_datasets FOR SELECT TO authenticated, ui_rpc_executor USING (public.is_platform_user() AND public.user_has_capability_v1('organizations.read'));
CREATE POLICY platform_export_job_events_platform_read ON public.platform_export_job_events FOR SELECT TO authenticated, ui_rpc_executor USING (public.is_platform_user() AND public.user_has_capability_v1('organizations.read'));
CREATE OR REPLACE FUNCTION public.platform_export_assert_staff_v1()
RETURNS void LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
BEGIN
  IF auth.uid() IS NULL OR NOT COALESCE(public.is_platform_user(), false)
     OR NOT COALESCE(public.user_has_capability_v1('organizations.read'), false) THEN
    RAISE EXCEPTION 'platform_staff_required: organizations.read' USING ERRCODE = '42501';
  END IF;
END;
$function$;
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
CREATE OR REPLACE FUNCTION public.platform_export_enqueue_v1(p_args jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
DECLARE
  v_actor uuid := auth.uid();
  v_job uuid := gen_random_uuid();
  v_tenants uuid[];
  v_datasets text[];
  v_policy text := NULLIF(btrim(p_args ->> 'redaction_policy'), '');
  v_ticket text := NULLIF(btrim(p_args ->> 'ticket_reference'), '');
  v_reason text := NULLIF(btrim(p_args ->> 'reason'), '');
  v_requested_count integer;
  v_found_count integer;
BEGIN
  PERFORM public.platform_export_assert_staff_v1();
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
  SELECT array_agg(DISTINCT value::uuid ORDER BY value::uuid) INTO v_tenants
    FROM jsonb_array_elements_text(p_args -> 'tenant_ids') AS values(value);
  SELECT array_agg(DISTINCT value ORDER BY value) INTO v_datasets
    FROM jsonb_array_elements_text(p_args -> 'datasets') AS values(value);
  IF cardinality(v_tenants) <> jsonb_array_length(p_args -> 'tenant_ids') THEN RAISE EXCEPTION 'duplicate_tenant_selection' USING ERRCODE = '22023'; END IF;
  IF cardinality(v_datasets) <> jsonb_array_length(p_args -> 'datasets') THEN RAISE EXCEPTION 'duplicate_dataset_selection' USING ERRCODE = '22023'; END IF;
  IF EXISTS (SELECT 1 FROM unnest(v_datasets) d WHERE d NOT IN ('organization','users','clients','senders','recipients','addresses','shipments','scan_events','tasks','route_runs','support_cases','billing_invoices')) THEN
    RAISE EXCEPTION 'export_dataset_unknown' USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.platform_export_redaction_policies WHERE policy_key = v_policy AND active) THEN
    RAISE EXCEPTION 'redaction_policy_unknown' USING ERRCODE = '22023';
  END IF;
  SELECT count(*) INTO v_requested_count FROM unnest(v_tenants);
  SELECT count(*) INTO v_found_count FROM public.organizations WHERE id = ANY(v_tenants) AND id <> '00000000-0000-0000-0000-000000000000';
  IF v_found_count <> v_requested_count THEN RAISE EXCEPTION 'tenant_selection_out_of_scope' USING ERRCODE = '42501'; END IF;
  INSERT INTO public.platform_export_jobs (id, requested_by, ticket_reference, reason, redaction_policy)
  VALUES (v_job, v_actor, v_ticket, v_reason, v_policy);
  INSERT INTO public.platform_export_job_tenants (job_id, organization_id) SELECT v_job, unnest(v_tenants);
  INSERT INTO public.platform_export_job_datasets (job_id, dataset) SELECT v_job, unnest(v_datasets);
  INSERT INTO public.platform_export_job_events (job_id, event_type, actor_user_id, metadata)
  VALUES (v_job, 'requested', v_actor, jsonb_build_object('ticket_reference', v_ticket, 'reason', v_reason, 'redaction_policy', v_policy, 'tenant_count', v_requested_count, 'dataset_count', cardinality(v_datasets)));
  RETURN public.platform_export_job_json_v1(v_job);
END;
$function$;
CREATE OR REPLACE FUNCTION public.ui_platform_export_jobs_v1()
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
DECLARE v_jobs jsonb;
BEGIN
  PERFORM public.platform_export_assert_staff_v1();
  SELECT COALESCE(jsonb_agg(public.platform_export_job_json_v1(j.id) ORDER BY j.created_at DESC), '[]'::jsonb)
    INTO v_jobs FROM (SELECT id, created_at FROM public.platform_export_jobs ORDER BY created_at DESC LIMIT 100) j;
  RETURN jsonb_build_object('jobs', v_jobs);
END;
$function$;
CREATE OR REPLACE FUNCTION public.platform_export_cancel_v1(p_args jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
DECLARE v_job uuid := NULLIF(p_args ->> 'job_id', '')::uuid; v_reason text := NULLIF(btrim(p_args ->> 'reason'), ''); v_status text;
BEGIN
  PERFORM public.platform_export_assert_staff_v1();
  v_reason := COALESCE(v_reason, 'Cancelled by platform staff');
  SELECT status INTO v_status FROM public.platform_export_jobs WHERE id = v_job FOR UPDATE;
  IF v_status IS NULL THEN RAISE EXCEPTION 'export_job_not_found' USING ERRCODE = 'P0002'; END IF;
  IF v_status NOT IN ('queued','processing') THEN RAISE EXCEPTION 'export_job_not_cancellable' USING ERRCODE = '22023'; END IF;
  UPDATE public.platform_export_jobs SET status = 'cancelled', cancelled_at = statement_timestamp(), updated_at = statement_timestamp(), error_code = v_reason WHERE id = v_job;
  INSERT INTO public.platform_export_job_events (job_id, event_type, actor_user_id, metadata) VALUES (v_job, 'cancelled', auth.uid(), jsonb_build_object('reason', v_reason));
  RETURN public.platform_export_job_json_v1(v_job);
END;
$function$;
CREATE OR REPLACE FUNCTION public.platform_export_download_v1(p_job_id uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
DECLARE v_job public.platform_export_jobs;
BEGIN
  PERFORM public.platform_export_assert_staff_v1();
  SELECT * INTO v_job FROM public.platform_export_jobs WHERE id = p_job_id;
  IF v_job.id IS NULL THEN RAISE EXCEPTION 'export_job_not_found' USING ERRCODE = 'P0002'; END IF;
  IF v_job.status <> 'ready' OR v_job.artifact_expires_at IS NULL OR v_job.artifact_expires_at <= now() THEN
    RAISE EXCEPTION 'export_artifact_unavailable' USING ERRCODE = '22023';
  END IF;
  RETURN jsonb_build_object('job_id', v_job.id, 'bucket', v_job.artifact_bucket, 'key', v_job.artifact_key, 'expires_at', v_job.artifact_expires_at);
END;
$function$;
CREATE FUNCTION api.ui_platform_export_jobs_v1() RETURNS jsonb LANGUAGE sql STABLE SET search_path TO public, pg_temp AS $$ SELECT public.ui_platform_export_jobs_v1(); $$; CREATE FUNCTION api.platform_export_enqueue_v1(p_args jsonb) RETURNS jsonb LANGUAGE sql SET search_path TO public, pg_temp AS $$ SELECT public.platform_export_enqueue_v1(p_args); $$;
CREATE FUNCTION api.platform_export_cancel_v1(p_args jsonb) RETURNS jsonb LANGUAGE sql SET search_path TO public, pg_temp AS $$ SELECT public.platform_export_cancel_v1(p_args); $$; CREATE FUNCTION api.platform_export_download_v1(p_job_id uuid) RETURNS jsonb LANGUAGE sql STABLE SET search_path TO public, pg_temp AS $$ SELECT public.platform_export_download_v1(p_job_id); $$;
REVOKE ALL ON TABLE public.platform_export_redaction_policies, public.platform_export_jobs, public.platform_export_job_tenants, public.platform_export_job_datasets, public.platform_export_job_events FROM PUBLIC, anon, authenticated, service_role; REVOKE ALL ON FUNCTION public.platform_export_assert_staff_v1(), public.platform_export_job_json_v1(uuid), public.platform_export_enqueue_v1(jsonb), public.ui_platform_export_jobs_v1(), public.platform_export_cancel_v1(jsonb), public.platform_export_download_v1(uuid), api.ui_platform_export_jobs_v1(), api.platform_export_enqueue_v1(jsonb), api.platform_export_cancel_v1(jsonb), api.platform_export_download_v1(uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.platform_export_enqueue_v1(jsonb), public.ui_platform_export_jobs_v1(), public.platform_export_cancel_v1(jsonb), public.platform_export_download_v1(uuid), api.ui_platform_export_jobs_v1(), api.platform_export_enqueue_v1(jsonb), api.platform_export_cancel_v1(jsonb), api.platform_export_download_v1(uuid) TO authenticated;
COMMIT;
