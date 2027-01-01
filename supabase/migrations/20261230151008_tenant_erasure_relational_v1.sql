BEGIN;
SET LOCAL lock_timeout = '10s';

ALTER TABLE public.marketing_demo_requests
  ADD COLUMN organization_id uuid REFERENCES public.organizations(id);
CREATE INDEX marketing_demo_requests_organization_idx
  ON public.marketing_demo_requests (organization_id, id) WHERE organization_id IS NOT NULL;
COMMENT ON COLUMN public.marketing_demo_requests.organization_id IS
  'Verified tenant conversion only. Unlinked public leads remain subject to the intake retention policy.';

-- Serialize conversions with closure. A late link could otherwise land behind
-- the erasure cursor, or transfer a public lead's history to another tenant.
CREATE FUNCTION public.guard_demo_conversion_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO pg_catalog, pg_temp
AS $guard$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.organization_id IS NOT DISTINCT FROM OLD.organization_id THEN RETURN NEW; END IF;
    IF OLD.organization_id IS NOT NULL THEN
      RAISE EXCEPTION 'demo_conversion_already_linked' USING ERRCODE = '23514';
    END IF;
  END IF;
  IF NEW.organization_id IS NOT NULL THEN
    PERFORM 1 FROM public.organizations WHERE id = NEW.organization_id FOR SHARE;
    IF NOT FOUND OR NOT public.organization_access_open_v1(NEW.organization_id) THEN
      RAISE EXCEPTION 'demo_conversion_tenant_unavailable' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$guard$;
REVOKE ALL ON FUNCTION public.guard_demo_conversion_v1() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER guard_demo_conversion
  BEFORE INSERT OR UPDATE OF organization_id ON public.marketing_demo_requests
  FOR EACH ROW EXECUTE FUNCTION public.guard_demo_conversion_v1();

-- Old step 8 can already have deleted the only record of a code. Require
-- reconciliation before running the new steps and resuming the saved page.
ALTER TABLE public.organization_lifecycle
  ADD COLUMN erase_resume_step integer,
  ADD COLUMN erase_resume_after uuid,
  ADD COLUMN erase_after_nil boolean NOT NULL DEFAULT false,
  ADD COLUMN erase_reconciliation_required boolean NOT NULL DEFAULT false;
UPDATE public.organization_lifecycle
SET erase_resume_step = erase_step, erase_resume_after = erase_after,
    erase_reconciliation_required = erase_step > 8 OR erase_after <> '00000000-0000-0000-0000-000000000000',
    erase_step = 8, erase_after = '00000000-0000-0000-0000-000000000000'
WHERE status = 'closed' AND erase_step >= 8;

-- A code is a shared cache key. Require an exact address association and
-- exclude references from any other organization, including prior versions.
CREATE FUNCTION public.tenant_exclusive_address_codes_v1(p_org uuid)
RETURNS SETOF text LANGUAGE sql STABLE
SET search_path TO pg_catalog, pg_temp
AS $code$
  SELECT a.sa_short_code
  FROM public.addresses a
  WHERE a.organization_id = p_org AND a.sa_short_code IS NOT NULL AND upper(a.country) = 'SA'
  UNION
  SELECT public.geocoding_normalize_candidate_code(a.payload ->> 'sa_short_code')
  FROM public.address_versions a
  LEFT JOIN public.addresses b ON (b.organization_id, b.client_id, b.id) = (a.organization_id, a.client_id, a.address_id)
  WHERE a.organization_id = p_org AND upper(coalesce(nullif(a.payload ->> 'country', ''), b.country)) = 'SA'
    AND a.payload ? 'sa_short_code'
  EXCEPT
  SELECT a.sa_short_code
  FROM public.addresses a
  WHERE a.organization_id <> p_org AND a.sa_short_code IS NOT NULL
  EXCEPT
  SELECT public.geocoding_normalize_candidate_code(a.payload ->> 'sa_short_code')
  FROM public.address_versions a
  WHERE a.organization_id <> p_org AND a.payload ? 'sa_short_code';
$code$;
REVOKE ALL ON FUNCTION public.tenant_exclusive_address_codes_v1(uuid)
  FROM PUBLIC, anon, authenticated, service_role;

-- Intake routes these to a separate operations queue. Follow only the canonical
-- task and binding for a verified conversion, never an email or a JSON claim.
CREATE FUNCTION public.tenant_lead_copies_v1(p_org uuid)
RETURNS TABLE (source text, id uuid) LANGUAGE sql STABLE SET search_path TO pg_catalog, pg_temp AS $copies$
  WITH leads AS (SELECT id FROM public.marketing_demo_requests WHERE organization_id = p_org),
  dispatch AS (
    SELECT d.id, d.workflow_run_id FROM public.workflow_binding_dispatches d JOIN leads l ON l.id = d.resource_id
    WHERE d.binding_key = 'marketing_lead' AND d.stage_key = 'review_requested'
      AND d.resource_type = 'marketing_lead_request' AND d.source_function = 'marketing_lead_request_create_v1'
  )
  SELECT 'tasks', t.id FROM public.tasks t JOIN leads l ON l.id = t.resource_id
    WHERE t.resource_type = 'marketing_lead_request' AND t.idempotency_key = 'marketing_lead_followup:' || l.id
  UNION ALL SELECT 'workflow_binding_dispatches', d.id FROM dispatch d
  UNION ALL SELECT 'workflow_runs', d.workflow_run_id FROM dispatch d
  UNION ALL SELECT 'workflow_run_steps', s.id FROM public.workflow_run_steps s JOIN dispatch d ON d.workflow_run_id = s.workflow_run_id;
$copies$;
REVOKE ALL ON FUNCTION public.tenant_lead_copies_v1(uuid) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.tenant_erasure_steps_v1() RETURNS text[][]
LANGUAGE sql IMMUTABLE SET search_path TO pg_catalog, pg_temp AS $steps$
  -- Table, the rows of organization $1, and the new values, or DELETE. ALL in front does every
  -- row at once, for tables without a uuid id.
  SELECT ARRAY[
    ['auth.users', 't.id IN (SELECT u.id FROM public.users u WHERE u.organization_id = $1)', 'DELETE'],
    ['public.users', 't.organization_id = $1',
      $$email = 'erased-' || t.id || '@erased.invalid', full_name = 'Erased user', status = 'suspended'$$],
    -- +999 is not assigned to any country. The digits keep the numbers different within a client.
    ['public.recipients', 't.organization_id = $1',
      $$name = 'Erased', email = NULL, external_id = NULL, phone_validation_message = NULL, communication_preferences = NULL,
        phone_number = '+999' || lpad((('x' || substr(md5(t.id::text), 1, 10))::bit(40)::bigint % 100000000000)::text, 11, '0')$$],
    ['public.user_account_preferences', 't.user_id IN (SELECT u.id FROM public.users u WHERE u.organization_id = $1)', 'ALL DELETE'],
    ['public.user_phone_codes', 't.organization_id = $1', 'DELETE'],
    ['public.ui_saved_views', 't.organization_id = $1', 'DELETE'],
    ['public.recipient_channel_sessions', 't.recipient_id IN (SELECT r.id FROM public.recipients r WHERE r.organization_id = $1)', 'ALL DELETE'],
    ['public.marketing_demo_requests', 't.organization_id = $1',
      $$email = 'erased-' || t.id || '@erased.invalid', company = 'Erased', volume = NULL, role = NULL,
        notes = NULL, locale = NULL, page_url = NULL, referrer = NULL, origin = NULL, marketing = '{}'::jsonb, ip_hash = NULL$$],
    ['public.tasks', $$t.id IN (SELECT id FROM public.tenant_lead_copies_v1($1) WHERE source = 'tasks')$$,
      $$metadata = t.metadata - ARRAY['email','company','volume','role','notes']$$],
    ['public.workflow_binding_dispatches', $$t.id IN (SELECT id FROM public.tenant_lead_copies_v1($1) WHERE source = 'workflow_binding_dispatches')$$,
      $$context = t.context - 'binding_payload', inline_progress_result = NULL, step_operation_result = NULL$$],
    ['public.workflow_runs', $$t.id IN (SELECT id FROM public.tenant_lead_copies_v1($1) WHERE source = 'workflow_runs')$$,
      $$context = t.context - 'binding_payload', metadata = NULL, failure_reason = NULL, last_error = NULL$$],
    ['public.workflow_run_steps', $$t.id IN (SELECT id FROM public.tenant_lead_copies_v1($1) WHERE source = 'workflow_run_steps')$$,
      $$operation_result = NULL, last_error = NULL, notes = NULL, metadata = NULL, runtime_state = '{}'::jsonb$$],
    ['public.bank_accounts', 't.organization_id = $1',
      $$name = NULL, bank_name = NULL, iban_last4 = NULL, iban_sha256 = NULL,
        account_last4 = NULL, account_sha256 = NULL, is_active = FALSE, metadata = '{}'::jsonb$$],
    -- Both parties can read a dispute. Preserve open cases and linked external evidence.
    ['public.marketplace_disputes', $$t.opened_by_organization_id = $1 AND t.counterparty_organization_id = $1
        AND t.status IN ('resolved', 'rejected')
        AND t.request_id IS NULL AND t.contract_id IS NULL AND t.work_package_id IS NULL
        AND (t.opened_by_user_id IS NULL OR t.opened_by_user_id IN (SELECT u.id FROM public.users u WHERE u.organization_id = $1))
        AND (t.resolved_by_user_id IS NULL OR t.resolved_by_user_id IN (SELECT u.id FROM public.users u WHERE u.organization_id = $1))$$,
      $$title = 'Erased', category = 'general', description = NULL, resolution = NULL, metadata = '{}'::jsonb$$],
    ['public.message_templates', 't.organization_id = $1',
      $$template_name = 'erased-' || gen_random_uuid(), subject = NULL, body_template = 'Erased',
        archived = TRUE, archived_at = COALESCE(t.archived_at, statement_timestamp())$$],
    ['public.settings_resolution_log', 't.organization_id = $1', 'DELETE'],
    ['public.address_code_registry', $$t.country_code = 'SA' AND t.code_type = 'sa_short_code'
        AND t.provider_name IS DISTINCT FROM 'here_reference'
        AND t.code_value IN (SELECT public.tenant_exclusive_address_codes_v1($1))$$, 'DELETE'],
    ['public.audit_table_changes', $$t.schema_name = 'public' AND (
        (t.table_name, t.pk ->> 'id') IN (SELECT source, id::text FROM public.tenant_lead_copies_v1($1))
        OR t.organization_id = '00000000-0000-0000-0000-000000000000' AND CASE t.table_name
          WHEN 'marketing_demo_requests' THEN t.pk ->> 'id' IN (
            SELECT d.id::text FROM public.marketing_demo_requests d WHERE d.organization_id = $1)
          WHEN 'marketplace_disputes' THEN t.pk ->> 'id' IN (
            SELECT d.id::text FROM public.marketplace_disputes d
            WHERE d.opened_by_organization_id = $1 AND d.counterparty_organization_id = $1
              AND d.status IN ('resolved', 'rejected') AND d.request_id IS NULL
              AND d.contract_id IS NULL AND d.work_package_id IS NULL
              AND (d.opened_by_user_id IS NULL OR d.opened_by_user_id IN (SELECT u.id FROM public.users u WHERE u.organization_id = $1))
              AND (d.resolved_by_user_id IS NULL OR d.resolved_by_user_id IN (SELECT u.id FROM public.users u WHERE u.organization_id = $1)))
          WHEN 'address_code_registry' THEN COALESCE(t.row_old, t.row_new) ->> 'country_code' = 'SA'
            AND COALESCE(t.row_old, t.row_new) ->> 'code_type' = 'sa_short_code'
            AND t.row_old ->> 'provider_name' IS DISTINCT FROM 'here_reference'
            AND t.row_new ->> 'provider_name' IS DISTINCT FROM 'here_reference'
            -- A change of key can put two different addresses in the same event.
            AND (t.row_old IS NULL OR t.row_new IS NULL OR
              (t.row_old ->> 'country_code', t.row_old ->> 'code_type', t.row_old ->> 'code_value') =
              (t.row_new ->> 'country_code', t.row_new ->> 'code_type', t.row_new ->> 'code_value'))
            AND COALESCE(t.row_old, t.row_new) ->> 'code_value' IN (SELECT public.tenant_exclusive_address_codes_v1($1))
          ELSE FALSE END)$$, 'row_old = NULL, row_new = NULL'],
    ['public.address_versions', 't.organization_id = $1', 'DELETE'],
    ['public.addresses', 't.organization_id = $1',
      $$raw_input = 'Erased', normalized_line1 = NULL, normalized_line2 = NULL, line1 = NULL, line2 = NULL, district = NULL,
        postal_code = NULL, building_number = NULL, additional_directions = NULL, sa_short_code = NULL, coordinates = NULL$$],
    ['public.geocodes', 't.organization_id = $1', 'DELETE'],
    ['public.shipments', 't.organization_id = $1',
      'special_instructions = NULL, metadata = public.jsonb_without_personal_data_v1(t.metadata)'],
    ['public.shipment_boxes', 't.organization_id = $1', 'contents_description = NULL'],
    ['public.shipment_reference_numbers', 't.organization_id = $1', 'metadata = public.jsonb_without_personal_data_v1(t.metadata)'],
    ['public.shipment_actions', 't.organization_id = $1',
      $$notes = NULL, coordinates = NULL, action_data = public.jsonb_without_personal_data_v1(t.action_data),
        root_cause = CASE WHEN t.root_cause IS NOT NULL THEN 'Erased' END,
        resolution = CASE WHEN t.resolution IS NOT NULL THEN 'Erased' END$$],
    ['public.scan_events', 't.organization_id = $1',
      $$device_id = NULL, coordinates = NULL, metadata = public.jsonb_without_personal_data_v1(t.metadata),
        correction_reason = CASE WHEN t.correction_reason IS NOT NULL THEN 'Erased' END$$],
    ['public.location_pings', 't.organization_id = $1', 'DELETE'],
    ['public.mobile_attestation_events', 't.organization_id = $1', 'DELETE'],
    ['public.mobile_attestation_challenges', 't.organization_id = $1', 'DELETE'],
    ['public.user_devices', 't.organization_id = $1', 'DELETE'],
    ['public.contactless_pod_submissions', 't.organization_id = $1', 'DELETE'],
    ['public.public_tracking_access_events', 't.organization_id = $1', 'DELETE'],
    ['public.public_tracking_live_cells', 't.client_id IN (SELECT c.id FROM public.clients c WHERE c.organization_id = $1)', 'ALL DELETE'],
    ['public.tracking_sessions', 't.organization_id = $1', 'DELETE'],
    ['public.labels', 't.organization_id = $1',
      'metadata = public.jsonb_without_personal_data_v1(t.metadata), renderer_metadata = public.jsonb_without_personal_data_v1(t.renderer_metadata)'],
    -- Labels of branches and locations, in label_artifacts, hold no personal data and cannot change.
    ['public.label_versions', 't.organization_id = $1 AND t.label_artifact_id IS NULL',
      $$metadata = public.jsonb_without_personal_data_v1(t.metadata), renderer_metadata = public.jsonb_without_personal_data_v1(t.renderer_metadata),
        reprint_reason = CASE WHEN t.reprint_reason IS NOT NULL THEN 'Erased' END$$],
    ['public.label_jobs', 't.organization_id = $1',
      $$target_metadata = public.jsonb_without_personal_data_v1(t.target_metadata), renderer_metadata = public.jsonb_without_personal_data_v1(t.renderer_metadata),
        reprint_reason = CASE WHEN t.reprint_reason IS NOT NULL THEN 'Erased' END,
        error_reason = CASE WHEN t.error_reason IS NOT NULL THEN 'Erased' END,
        retry_state = public.jsonb_without_personal_data_v1(t.retry_state)$$],
    ['public.label_design_drafts', 't.organization_id = $1',
      $$archive_reason = CASE WHEN t.archive_reason IS NOT NULL THEN 'Erased' END$$],
    ['public.driver_documents', 't.organization_id = $1', 'DELETE'],
    ['public.fieldops_v2_kyc_docs', 't.organization_id = $1', 'DELETE'],
    ['public.fieldops_v2_vehicles', 't.organization_id = $1', 'DELETE'],
    ['public.fieldops_v2_vehicle_photos', 't.organization_id = $1', 'DELETE'],
    ['public.vehicle_documents', 't.organization_id = $1', 'metadata = public.jsonb_without_personal_data_v1(t.metadata)'],
    ['public.driver_compliance_events', 't.organization_id = $1', 'payload = public.jsonb_without_personal_data_v1(t.payload)'],
    ['public.driver_application_document_attempts', $$t.request_id IN (SELECT q.id FROM public.marketplace_participant_requests q
      WHERE COALESCE(q.approved_organization_id, q.requested_organization_id) = $1)$$, 'DELETE'],
    ['public.fieldops_v2_pre_shift_passes', 't.organization_id = $1', 'DELETE'],
    ['public.fieldops_v2_cleaning_checks', 't.organization_id = $1', 'DELETE'],
    ['public.fieldops_v2_incidents', 't.organization_id = $1',
      'statement = NULL, photo_storage_path = NULL, metadata = public.jsonb_without_personal_data_v1(t.metadata)'],
    ['public.driver_profiles', 't.organization_id = $1', 'metadata = public.jsonb_without_personal_data_v1(t.metadata)'],
    ['public.driver_hours_of_service', 't.organization_id = $1', 'notes = NULL, metadata = public.jsonb_without_personal_data_v1(t.metadata)'],
    ['public.vehicle_events', 't.organization_id = $1', 'notes = NULL, metadata = public.jsonb_without_personal_data_v1(t.metadata)'],
    -- Accepted evidence of a cash handover is a finance record that cannot change.
    ['public.task_events', $$t.organization_id = $1 AND NOT t.payload ? 'cash_handover_evidence_version'$$,
      'payload = public.jsonb_without_personal_data_v1(t.payload)'],
    ['public.route_run_assignments', 't.organization_id = $1',
      $$notes = NULL, refusal_reason = CASE WHEN t.refusal_reason IS NOT NULL THEN 'Erased' END, response_notes = NULL,
        partner = CASE WHEN t.partner IS NOT NULL THEN jsonb_build_object('erased', TRUE) END,
        response_metadata = public.jsonb_without_personal_data_v1(t.response_metadata),
        metadata = public.jsonb_without_personal_data_v1(t.metadata)$$],
    -- The step above makes the table keep its old notes in here.
    ['public.route_run_assignments', 't.organization_id = $1', $$metadata = t.metadata - 'previous_assignment'$$],
    ['public.route_run_assignment_events', 't.organization_id = $1',
      'notes = NULL, partner = NULL, payload = public.jsonb_without_personal_data_v1(t.payload)'],
    ['public.route_stop_reassignment_events', 't.organization_id = $1',
      'notes = NULL, payload = public.jsonb_without_personal_data_v1(t.payload)'],
    ['public.route_plans', 't.organization_id = $1',
      $$inputs = public.jsonb_without_personal_data_v1(t.inputs), constraints = public.jsonb_without_personal_data_v1(t.constraints),
        solution = public.jsonb_without_personal_data_v1(t.solution), metadata = public.jsonb_without_personal_data_v1(t.metadata),
        status_reason = CASE WHEN t.status_reason IS NOT NULL THEN 'Erased' END$$],
    ['public.route_plan_events', 't.organization_id = $1', 'payload = public.jsonb_without_personal_data_v1(t.payload)'],
    ['public.route_runs', 't.organization_id = $1', 'metadata = public.jsonb_without_personal_data_v1(t.metadata)'],
    ['public.route_stops', 't.organization_id = $1', 'metadata = public.jsonb_without_personal_data_v1(t.metadata)'],
    ['public.route_load_manifest_actions', 't.organization_id = $1', $$ALL note = CASE WHEN t.note IS NOT NULL THEN 'Erased' END$$],
    ['public.shipment_holds', 't.organization_id = $1',
      'note = NULL, photo_storage_path = NULL, metadata = public.jsonb_without_personal_data_v1(t.metadata)'],
    ['public.returns', 't.organization_id = $1', 'status_reason = NULL, metadata = public.jsonb_without_personal_data_v1(t.metadata)'],
    ['public.return_events', 't.organization_id = $1', 'payload = public.jsonb_without_personal_data_v1(t.payload)'],
    ['public.zone_override_requests', 't.organization_id = $1',
      $$request_reason = 'Erased', resolution_notes = NULL, metadata = public.jsonb_without_personal_data_v1(t.metadata)$$],
    ['public.ops_session_events', 't.organization_id = $1', 'payload = public.jsonb_without_personal_data_v1(t.payload)'],
    ['public.alert_triggers', 't.organization_id = $1',
      $$message = 'Erased', resolution_notes = NULL, context = public.jsonb_without_personal_data_v1(t.context)$$],
    ['public.ops_alerts', 't.organization_id = $1',
      'message = NULL, resolution_notes = NULL, details = public.jsonb_without_personal_data_v1(t.details)'],
    ['public.ops_alert_events', 't.organization_id = $1', 'notes = NULL, payload = public.jsonb_without_personal_data_v1(t.payload)'],
    ['public.ops_quarantine', 't.organization_id = $1',
      'reason = NULL, resolution_notes = NULL, details = public.jsonb_without_personal_data_v1(t.details)'],
    ['public.provider_health_logs', $$t.organization_id = $1
        OR (t.organization_id IS NULL AND t.provider_id IN (SELECT v.id FROM public.providers v WHERE v.organization_id = $1))$$,
      'error_message = NULL, metadata = public.jsonb_without_personal_data_v1(t.metadata)'],
    -- A pickup without an issue must have a phone binding, so it gets an empty one.
    ['public.fieldops_hub_pickups', 't.organization_id = $1',
      $$phone_binding = CASE WHEN t.phone_binding IS NOT NULL THEN ''::bytea END,
        issue_reason = CASE WHEN t.issue_reason IS NOT NULL THEN 'Erased' END$$],
    ['public.fieldops_v2_inductions', 't.organization_id = $1',
      $$closed_reason = CASE WHEN t.closed_reason IS NOT NULL THEN 'Erased' END,
        metadata = public.jsonb_without_personal_data_v1(t.metadata)$$],
    ['public.fieldops_outbox_rejections', 't.organization_id = $1',
      $$failure_reason = 'Erased'$$],
    ['public.tasks', 't.organization_id = $1', $$metadata = public.jsonb_without_personal_data_v1(t.metadata),
        status_reason = CASE WHEN t.status_reason IS NOT NULL THEN 'Erased' END$$],
    ['public.manual_review_tasks', 't.organization_id = $1',
      $$reason = CASE WHEN t.reason IS NOT NULL THEN 'Erased' END, resolution_notes = NULL,
        metadata = public.jsonb_without_personal_data_v1(t.metadata)$$],
    ['public.task_bulk_transition_runs', 't.organization_id = $1',
      $$reason = CASE WHEN t.reason IS NOT NULL THEN 'Erased' END,
        failures = public.jsonb_without_personal_data_v1(t.failures)$$],
    ['public.basket_transitions', 't.basket_id IN (SELECT b.id FROM public.baskets b WHERE b.organization_id = $1)',
      $$notes = CASE WHEN t.notes IS NOT NULL THEN 'Erased' END$$],
    ['public.capability_grant_requests', 't.organization_id = $1',
      $$reason = CASE WHEN t.reason IS NOT NULL THEN 'Erased' END,
        decision_notes = CASE WHEN t.decision_notes IS NOT NULL THEN 'Erased' END,
        metadata = public.jsonb_without_personal_data_v1(t.metadata)$$],
    ['public.tenant_support_sessions', 't.organization_id = $1',
      $$reason = 'Erased'$$],
    ['public.token_rotation_requests', 't.organization_id = $1',
      $$reason = 'Erased',
        review_note = CASE WHEN t.review_note IS NOT NULL THEN 'Erased' END$$],
    ['public.fieldops_reassignment_requests', 't.organization_id = $1',
      $$reason = 'Erased'$$],
    ['public.mid_route_stop_injections', 't.route_id IN (SELECT r.id FROM public.route_runs r WHERE r.organization_id = $1)',
      $$position = NULL,
        reason = CASE WHEN t.reason IS NOT NULL THEN 'Erased' END$$],
    ['public.vehicle_maintenance_windows', 't.organization_id = $1',
      $$reason = CASE WHEN t.reason IS NOT NULL THEN 'Erased' END,
        notes = NULL,
        metadata = public.jsonb_without_personal_data_v1(t.metadata)$$],
    ['public.calendar_events', 't.organization_id = $1',
      $$reason = CASE WHEN t.reason IS NOT NULL THEN 'Erased' END,
        metadata = public.jsonb_without_personal_data_v1(t.metadata)$$],
    ['public.branch_coverage_windows', 't.branch_id IN (SELECT b.id FROM public.branches b WHERE b.organization_id = $1)',
      $$reason = CASE WHEN t.reason IS NOT NULL THEN 'Erased' END,
        metadata = public.jsonb_without_personal_data_v1(t.metadata)$$],
    ['public.revocation_audit', 't.organization_id = $1',
      $$reason = CASE WHEN t.reason IS NOT NULL THEN 'Erased' END$$],
    ['public.webhook_inbox_replays', 't.organization_id = $1',
      $$reason = CASE WHEN t.reason IS NOT NULL THEN 'Erased' END$$],
    ['public.feature_flag_kill_events', 't.organization_id = $1',
      $$reason = CASE WHEN t.reason IS NOT NULL THEN 'Erased' END,
        payload = public.jsonb_without_personal_data_v1(t.payload)$$],
    ['public.workflow_template_status_changes', 't.organization_id = $1',
      $$reason = CASE WHEN t.reason IS NOT NULL THEN 'Erased' END$$],
    ['public.senders', 't.client_id IN (SELECT c.id FROM public.clients c WHERE c.organization_id = $1)',
      $$suspension_reason = CASE WHEN t.suspension_reason IS NOT NULL THEN 'Erased' END$$],
    ['public.automation_asset_reviews', 't.organization_id = $1',
      $$submission_notes = CASE WHEN t.submission_notes IS NOT NULL THEN 'Erased' END,
        decision_notes = CASE WHEN t.decision_notes IS NOT NULL THEN 'Erased' END,
        evidence = public.jsonb_without_personal_data_v1(t.evidence)$$],
    ['public.support_cases', 't.organization_id = $1',
      $$subject = NULL, metadata = public.jsonb_without_personal_data_v1(t.metadata),
        status_reason = CASE WHEN t.status_reason IS NOT NULL THEN 'Erased' END$$],
    ['public.support_messages', 't.organization_id = $1',
      'body = NULL, metadata = public.jsonb_without_personal_data_v1(t.metadata)'],
    ['public.support_case_events', 't.organization_id = $1', 'payload = public.jsonb_without_personal_data_v1(t.payload)'],
    ['public.feedback_events', 't.organization_id = $1', 'comment = NULL, metadata = public.jsonb_without_personal_data_v1(t.metadata)'],
    ['public.comms_reply_sessions', 't.organization_id = $1', 'DELETE'],
    ['public.comms_reply_rate_limits', 't.organization_id = $1', 'ALL DELETE'],
    ['public.tabular_import_run_rows', 't.organization_id = $1', 'DELETE'],
    ['public.tabular_import_runs', 't.organization_id = $1', 'source_file_name = NULL'],
    ['public.import_jobs', 't.organization_id = $1', $$error_summary = '{}'::jsonb, cancelled_reason = CASE WHEN t.cancelled_reason IS NOT NULL THEN 'Erased' END$$],
    ['public.logistics_migration_items', 't.organization_id = $1',
      $$external_id = NULL, validation_errors = '[]'::jsonb, result_summary = '{}'::jsonb$$],
    ['public.integration_plugin_validation_runs', 't.organization_id = $1',
      $$request_payload = '{}'::jsonb, result_payload = '{}'::jsonb, error_message = NULL$$],
    ['public.integration_plugin_versions', 't.organization_id = $1',
      $$source_payload = '{}'::jsonb,
        approval_reason = CASE WHEN t.approval_reason IS NOT NULL THEN 'Erased' END,
        normalized_contract = public.jsonb_without_samples_v1(t.normalized_contract),
        inbound_config = public.jsonb_without_samples_v1(t.inbound_config),
        mapping_config = public.jsonb_without_samples_v1(t.mapping_config),
        outbound_operations = public.jsonb_without_samples_v1(t.outbound_operations),
        validation_summary = public.jsonb_without_samples_v1(t.validation_summary),
        metadata = public.jsonb_without_samples_v1(t.metadata)$$],
    ['public.integration_plugin_approval_events', 't.organization_id = $1',
      $$reason = CASE WHEN t.reason IS NOT NULL THEN 'Erased' END,
        payload = public.jsonb_without_samples_v1(t.payload)$$],
    ['public.mapping_config_revisions', 't.mapping_config_id IN (SELECT m.id FROM public.mapping_configs m WHERE m.organization_id = $1)',
      $$before_value = public.jsonb_without_samples_v1(t.before_value),
        after_value = public.jsonb_without_samples_v1(t.after_value)$$],
    ['public.mapping_configs', 't.organization_id = $1',
      $$notes = NULL,
        mapping_config = public.jsonb_without_samples_v1(t.mapping_config),
        managed_metadata = public.jsonb_without_samples_v1(t.managed_metadata)$$],
    ['public.mapping_operation_reports', 't.organization_id = $1', 'DELETE'],
    ['public.geocoding_alias_audit', 't.organization_id = $1', 'DELETE'],
    ['public.ui_event_log', 't.organization_id = $1', 'DELETE'],
    ['public.artifacts', 't.organization_id = $1', 'DELETE'],
    ['public.api_gateway_requests', 't.organization_id = $1', 'DELETE'],
    ['public.webhook_inbox', 't.organization_id = $1', 'DELETE'],
    ['public.webhook_log', 't.organization_id = $1', 'DELETE'],
    ['public.api_call_log', 't.organization_id = $1', 'DELETE'],
    ['public.geocoding_attempts', 't.organization_id = $1', 'DELETE'],
    -- A call that names no organization gets a run without one. Such a run belongs to the organization of the alert or of the
    -- shipment of the call that started it. It is marked first, so that the steps below find it, its steps and their audit rows.
    ['public.workflow_runs', $$t.entry_point = 'legacy_bridge' AND public.workflow_run_organization_v1(t.context, t.workflow_template_id) IS NULL
      AND (t.context #>> '{job_context,alert_trigger_id}' IN (SELECT a.id::text FROM public.alert_triggers a WHERE a.organization_id = $1)
        OR t.context ->> 'outbound_call_id' IN (SELECT o.id::text FROM public.outbound_calls o WHERE NULLIF(o.context ->> 'organization_id', '') IS NULL
          AND o.context ->> 'alert_trigger_id' IS NULL AND o.shipment_id IN (
            SELECT s.id FROM public.shipments s WHERE s.organization_id = $1
        AND NOT EXISTS (SELECT 1 FROM public.shipments x WHERE x.id = s.id AND x.organization_id <> $1))))$$,
      $$context = jsonb_build_object('payload', jsonb_build_object('organization_id', $1))$$],
    -- A run from before runs had an organization can name only a client. It is marked with the organization of that client.
    ['public.workflow_runs', $$t.context ->> 'client_id' IN (SELECT c.id::text FROM public.clients c WHERE c.organization_id = $1)
      AND public.workflow_run_organization_v1(t.context, t.workflow_template_id) IS NULL$$,
      $$context = jsonb_build_object('organization_id', $1)$$],
    -- An outbound call names its organization, or else its alert, its shipment or its run does. A run comes last, because calls
    -- of one worker pass could share the run of the first one. An id that shipments of two organizations have proves nothing.
    ['public.comms_attempts', $$t.outbound_call_id IN (SELECT o.id FROM public.outbound_calls o
      WHERE CASE
        WHEN COALESCE(NULLIF(o.context ->> 'organization_id', ''), NULLIF(o.context #>> '{payload,organization_id}', '')) IS NOT NULL THEN COALESCE(NULLIF(o.context ->> 'organization_id', ''), NULLIF(o.context #>> '{payload,organization_id}', '')) = $1::text
        WHEN o.context ->> 'alert_trigger_id' IS NOT NULL THEN o.context ->> 'alert_trigger_id' IN (
          SELECT a.id::text FROM public.alert_triggers a WHERE a.organization_id = $1)
        WHEN o.shipment_id IN (
          SELECT s.id FROM public.shipments s WHERE s.organization_id = $1
            AND NOT EXISTS (SELECT 1 FROM public.shipments x WHERE x.id = s.id AND x.organization_id <> $1)) THEN TRUE
        ELSE (o.shipment_id IS NULL OR o.shipment_id IN (SELECT s.id FROM public.shipments s WHERE s.organization_id = $1))
          AND o.workflow_run_step_id IN (SELECT p.id FROM public.workflow_run_steps p JOIN public.workflow_runs r ON r.id = p.workflow_run_id
            WHERE public.workflow_run_organization_v1(r.context, r.workflow_template_id) = $1::text) END)$$, 'DELETE'],
    ['public.outbound_calls', $$t.id IN (SELECT o.id FROM public.outbound_calls o
      WHERE CASE
        WHEN COALESCE(NULLIF(o.context ->> 'organization_id', ''), NULLIF(o.context #>> '{payload,organization_id}', '')) IS NOT NULL THEN COALESCE(NULLIF(o.context ->> 'organization_id', ''), NULLIF(o.context #>> '{payload,organization_id}', '')) = $1::text
        WHEN o.context ->> 'alert_trigger_id' IS NOT NULL THEN o.context ->> 'alert_trigger_id' IN (
          SELECT a.id::text FROM public.alert_triggers a WHERE a.organization_id = $1)
        WHEN o.shipment_id IN (
          SELECT s.id FROM public.shipments s WHERE s.organization_id = $1
            AND NOT EXISTS (SELECT 1 FROM public.shipments x WHERE x.id = s.id AND x.organization_id <> $1)) THEN TRUE
        ELSE (o.shipment_id IS NULL OR o.shipment_id IN (SELECT s.id FROM public.shipments s WHERE s.organization_id = $1))
          AND o.workflow_run_step_id IN (SELECT p.id FROM public.workflow_run_steps p JOIN public.workflow_runs r ON r.id = p.workflow_run_id
            WHERE public.workflow_run_organization_v1(r.context, r.workflow_template_id) = $1::text) END)$$, 'DELETE'],
    ['public.domain_events', 't.organization_id = $1', 'DELETE'],
    ['public.workflow_binding_dispatches', 't.organization_id = $1',
      $$context = '{}'::jsonb, inline_progress_result = NULL, step_operation_result = NULL$$],
    ['public.workflow_binding_simulations', 't.organization_id = $1', 'DELETE'],
    ['public.workflow_run_steps', 't.workflow_run_id IN (SELECT r.id FROM public.workflow_runs r
        WHERE public.workflow_run_organization_v1(r.context, r.workflow_template_id) = $1::text)',
      $$operation_result = NULL, last_error = NULL, notes = NULL, metadata = NULL, runtime_state = '{}'::jsonb,
        step_status = CASE WHEN t.step_status IN ('pending', 'in_progress') THEN 'skipped' ELSE t.step_status END$$],
    ['public.workflow_runs', 'public.workflow_run_organization_v1(t.context, t.workflow_template_id) = $1::text',
      -- An old run can name the tenant only in its payload. It keeps it there, because a run never gets another organization.
      $$context = CASE WHEN public.resolve_workflow_context_org_id(t.context, t.workflow_template_id) = $1
          THEN jsonb_build_object('organization_id', $1) ELSE jsonb_build_object('payload', jsonb_build_object('organization_id', $1)) END, failure_reason = NULL, last_error = NULL, metadata = NULL,
        workflow_status = CASE WHEN t.workflow_status IN ('pending', 'in_progress', 'waiting', 'continue') THEN 'cancelled'
          ELSE t.workflow_status END$$],
    -- Fixed values that triggers and steps pass on can name a recipient. Revisions cannot change, and only hold older copies.
    ['public.workflow_schedule_triggers', 't.organization_id = $1',
      $$context_patch = '{}'::jsonb,
        notes = NULL,
        last_error = NULL$$],
    ['public.workflow_run_triggers', 't.organization_id = $1',
      $$context_patch = '{}'::jsonb,
        notes = NULL,
        delete_reason = CASE WHEN t.delete_reason IS NOT NULL THEN 'Erased' END$$],
    ['public.workflow_template_revisions', $$t.organization_id = $1 AND t.scope_type <> 'global'$$, 'DELETE'],
    ['public.workflow_template_steps', $$t.workflow_template_id IN (SELECT w.id FROM public.workflow_templates w WHERE (w.scope_id = $1 OR w.scope_id IN (SELECT c.id FROM public.clients c WHERE c.organization_id = $1)
        OR w.scope_id IN (SELECT s.id FROM public.senders s JOIN public.clients c ON c.id = s.client_id WHERE c.organization_id = $1)))$$,
      $$metadata = t.metadata - 'payload' - 'defaults' - 'context_patch' - 'task_metadata' - 'route_run_metadata' - 'metadata' - 'recipient_id'
        - 'reason' - 'status_reason' - 'resolution_notes'$$],
    ['public.workflow_templates', $$(t.scope_id = $1 OR t.scope_id IN (SELECT c.id FROM public.clients c WHERE c.organization_id = $1)
        OR t.scope_id IN (SELECT s.id FROM public.senders s JOIN public.clients c ON c.id = s.client_id WHERE c.organization_id = $1))$$, 'notes = NULL'],
    -- Without its provider, because a connection to a disabled one cannot change.
    ['public.integration_connections', 't.organization_id = $1',
      $$provider_id = NULL, runtime_auth_config_id = NULL, oauth_metadata = '{}'::jsonb, secret_hint = NULL,
        config = public.jsonb_without_personal_data_v1(t.config), metadata = public.jsonb_without_personal_data_v1(t.metadata)$$],
    ['public.provider_auth_configs', $$t.owner_organization_id = $1
        OR t.owner_organization_id IS NULL AND t.provider_id IN (SELECT v.id FROM public.providers v WHERE v.organization_id = $1)$$, $$credentials = '{}'::jsonb$$],
    -- Settings that name people to contact, and the contact of the organization itself. A setting can belong to the organization or
    -- to one of its clients, senders, webhook sources or providers. The cache holds copies.
    ['public.settings_cache', $$t.settings_scope_id IN (SELECT $1 UNION ALL SELECT c.id FROM public.clients c WHERE c.organization_id = $1
        UNION ALL SELECT s.id FROM public.senders s JOIN public.clients c ON c.id = s.client_id WHERE c.organization_id = $1
        UNION ALL SELECT w.id FROM public.webhook_sources w WHERE w.organization_id = $1
        UNION ALL SELECT v.id FROM public.providers v WHERE v.organization_id = $1)$$, 'DELETE'],
    ['public.settings', $$t.scope_id IN (SELECT $1 UNION ALL SELECT c.id FROM public.clients c WHERE c.organization_id = $1
        UNION ALL SELECT s.id FROM public.senders s JOIN public.clients c ON c.id = s.client_id WHERE c.organization_id = $1
        UNION ALL SELECT w.id FROM public.webhook_sources w WHERE w.organization_id = $1
        UNION ALL SELECT v.id FROM public.providers v WHERE v.organization_id = $1) AND t.category
        IN ('ops_oncall_alerting', 'alert_dispatch_policy', 'communication_policy', 'support_policy', 'organization_business_profile', 'provider_defaults')$$,
      $$cached_value = CASE t.category WHEN 'organization_business_profile' THEN t.cached_value - 'contact_email' - 'contact_phone'
        WHEN 'provider_defaults' THEN public.jsonb_without_personal_data_v1(t.cached_value) ELSE '{}'::jsonb END$$],
    ['public.settings_versions', $$t.scope_id IN (SELECT $1 UNION ALL SELECT c.id FROM public.clients c WHERE c.organization_id = $1
        UNION ALL SELECT s.id FROM public.senders s JOIN public.clients c ON c.id = s.client_id WHERE c.organization_id = $1
        UNION ALL SELECT w.id FROM public.webhook_sources w WHERE w.organization_id = $1
        UNION ALL SELECT v.id FROM public.providers v WHERE v.organization_id = $1) AND t.category
        IN ('ops_oncall_alerting', 'alert_dispatch_policy', 'communication_policy', 'support_policy', 'organization_business_profile', 'provider_defaults')$$,
      $$value = CASE t.category WHEN 'organization_business_profile' THEN t.value - 'contact_email' - 'contact_phone'
        WHEN 'provider_defaults' THEN public.jsonb_without_personal_data_v1(t.value) ELSE '{}'::jsonb END$$],
    ['public.settings_versions', $$t.scope_id IN (SELECT $1 UNION ALL SELECT c.id FROM public.clients c WHERE c.organization_id = $1
        UNION ALL SELECT s.id FROM public.senders s JOIN public.clients c ON c.id = s.client_id WHERE c.organization_id = $1
        UNION ALL SELECT w.id FROM public.webhook_sources w WHERE w.organization_id = $1
        UNION ALL SELECT v.id FROM public.providers v WHERE v.organization_id = $1)$$,
      $$change_reason = CASE WHEN t.change_reason IS NOT NULL THEN 'Erased' END$$],
    ['public.clients', 't.organization_id = $1', $$billing_settings = public.jsonb_without_personal_data_v1(t.billing_settings),
        suspension_reason = CASE WHEN t.suspension_reason IS NOT NULL THEN 'Erased' END$$],
    ['public.tenant_user_invite_requests', 't.organization_id = $1', 'DELETE'],
    ['public.password_reset_intents', 't.organization_id = $1', 'DELETE'],
    ['public.marketplace_participant_profiles', 't.organization_id = $1', $$contact_email = NULL, contact_phone = NULL, legal_name = NULL, display_name = 'Erased',
      profile = '{}'::jsonb, network_metadata = '{}'::jsonb$$],
    ['public.marketplace_verification_records', $$t.participant_profile_id IN (
      SELECT m.id FROM public.marketplace_participant_profiles m WHERE m.organization_id = $1)$$, 'DELETE'],
    ['public.marketplace_participant_capabilities', $$t.participant_profile_id IN (
      SELECT m.id FROM public.marketplace_participant_profiles m WHERE m.organization_id = $1)$$,
      $$evidence = '{}'::jsonb, metadata = public.jsonb_without_personal_data_v1(t.metadata)$$],
    ['public.tenant_signup_requests', 't.approved_organization_id = $1',
      $$email = 'erased-' || t.id || '@erased.invalid', full_name = 'Erased', phone = NULL, notes = NULL,
        marketing = '{}'::jsonb, metadata = '{}'::jsonb, ip_hash = NULL, page_url = NULL, referrer = NULL,
        invite_redirect_to = NULL, last_error_message = NULL,
        review_reason = CASE WHEN t.review_reason IS NOT NULL THEN 'Erased' END,
        decision_metadata = public.jsonb_without_personal_data_v1(t.decision_metadata)$$],
    ['public.marketplace_participant_requests', 'COALESCE(t.approved_organization_id, t.requested_organization_id) = $1',
      $$email = 'erased-' || t.id || '@erased.invalid', full_name = 'Erased', phone = NULL, experience_summary = NULL,
        verification_documents = '{}'::jsonb, marketing = '{}'::jsonb, metadata = '{}'::jsonb, ip_hash = NULL,
        page_url = NULL, referrer = NULL, invite_redirect_to = NULL, last_error_message = NULL,
        review_reason = CASE WHEN t.review_reason IS NOT NULL THEN 'Erased' END,
        decision_metadata = public.jsonb_without_personal_data_v1(t.decision_metadata)$$],
    ['public.webhook_sources', 't.organization_id = $1', 'enabled = FALSE, auth_token = NULL'],
    ['public.decision_log', 't.organization_id = $1',
      $$geocoding_match = NULL, decision_inputs = public.jsonb_without_personal_data_v1(t.decision_inputs),
        decision_reason = CASE WHEN t.decision_reason IS NOT NULL THEN 'Erased' END$$],
    ['public.audit_table_changes', 't.organization_id = $1', 'row_old = NULL, row_new = NULL'],
    -- The attempts of a call first, while the audit rows of the call still say whose it was.
    ['public.audit_table_changes', $$t.organization_id = '00000000-0000-0000-0000-000000000000' AND t.table_name = 'comms_attempts'
        AND COALESCE(t.row_new, t.row_old) ->> 'outbound_call_id' IN (SELECT COALESCE(b.row_new, b.row_old) ->> 'id' FROM public.audit_table_changes b
          WHERE b.organization_id = '00000000-0000-0000-0000-000000000000' AND b.table_name = 'outbound_calls'
          AND CASE
        WHEN COALESCE(NULLIF(COALESCE(b.row_new, b.row_old) #>> '{context,organization_id}', ''), NULLIF(COALESCE(b.row_new, b.row_old) #>> '{context,payload,organization_id}', '')) IS NOT NULL THEN COALESCE(NULLIF(COALESCE(b.row_new, b.row_old) #>> '{context,organization_id}', ''), NULLIF(COALESCE(b.row_new, b.row_old) #>> '{context,payload,organization_id}', '')) = $1::text
        WHEN COALESCE(b.row_new, b.row_old) #>> '{context,alert_trigger_id}' IS NOT NULL THEN COALESCE(b.row_new, b.row_old) #>> '{context,alert_trigger_id}' IN (
          SELECT a.id::text FROM public.alert_triggers a WHERE a.organization_id = $1)
        WHEN COALESCE(b.row_new, b.row_old) ->> 'shipment_id' IN (
          SELECT s.id::text FROM public.shipments s WHERE s.organization_id = $1
            AND NOT EXISTS (SELECT 1 FROM public.shipments x WHERE x.id = s.id AND x.organization_id <> $1)) THEN TRUE
        ELSE (COALESCE(b.row_new, b.row_old) ->> 'shipment_id' IS NULL OR COALESCE(b.row_new, b.row_old) ->> 'shipment_id' IN (SELECT s.id::text FROM public.shipments s WHERE s.organization_id = $1))
          AND COALESCE(b.row_new, b.row_old) ->> 'workflow_run_step_id' IN (SELECT p.id::text FROM public.workflow_run_steps p JOIN public.workflow_runs r ON r.id = p.workflow_run_id
            WHERE public.workflow_run_organization_v1(r.context, r.workflow_template_id) = $1::text) END)$$,
      'row_old = NULL, row_new = NULL'],
    ['public.audit_table_changes', $$t.organization_id = '00000000-0000-0000-0000-000000000000' AND CASE
        WHEN t.table_name = 'outbound_calls' THEN CASE
        WHEN COALESCE(NULLIF(COALESCE(t.row_new, t.row_old) #>> '{context,organization_id}', ''), NULLIF(COALESCE(t.row_new, t.row_old) #>> '{context,payload,organization_id}', '')) IS NOT NULL THEN COALESCE(NULLIF(COALESCE(t.row_new, t.row_old) #>> '{context,organization_id}', ''), NULLIF(COALESCE(t.row_new, t.row_old) #>> '{context,payload,organization_id}', '')) = $1::text
        WHEN COALESCE(t.row_new, t.row_old) #>> '{context,alert_trigger_id}' IS NOT NULL THEN COALESCE(t.row_new, t.row_old) #>> '{context,alert_trigger_id}' IN (
          SELECT a.id::text FROM public.alert_triggers a WHERE a.organization_id = $1)
        WHEN COALESCE(t.row_new, t.row_old) ->> 'shipment_id' IN (
          SELECT s.id::text FROM public.shipments s WHERE s.organization_id = $1
            AND NOT EXISTS (SELECT 1 FROM public.shipments x WHERE x.id = s.id AND x.organization_id <> $1)) THEN TRUE
        ELSE (COALESCE(t.row_new, t.row_old) ->> 'shipment_id' IS NULL OR COALESCE(t.row_new, t.row_old) ->> 'shipment_id' IN (SELECT s.id::text FROM public.shipments s WHERE s.organization_id = $1))
          AND COALESCE(t.row_new, t.row_old) ->> 'workflow_run_step_id' IN (SELECT p.id::text FROM public.workflow_run_steps p JOIN public.workflow_runs r ON r.id = p.workflow_run_id
            WHERE public.workflow_run_organization_v1(r.context, r.workflow_template_id) = $1::text) END
        WHEN t.table_name = 'workflow_runs' THEN COALESCE(t.row_new, t.row_old) #>> '{context,organization_id}' = $1::text
          OR COALESCE(t.row_new, t.row_old) #>> '{context,payload,organization_id}' = $1::text
          OR COALESCE(t.row_new, t.row_old) ->> 'id' IN (
            SELECT r.id::text FROM public.workflow_runs r WHERE public.workflow_run_organization_v1(r.context, r.workflow_template_id) = $1::text)
        WHEN t.table_name = 'workflow_run_steps' THEN COALESCE(t.row_new, t.row_old) ->> 'workflow_run_id' IN (
          SELECT r.id::text FROM public.workflow_runs r WHERE public.workflow_run_organization_v1(r.context, r.workflow_template_id) = $1::text)
        WHEN t.table_name IN ('tenant_signup_requests', 'marketplace_participant_requests') THEN $1::text IN (
          COALESCE(t.row_new, t.row_old) ->> 'approved_organization_id', COALESCE(t.row_new, t.row_old) ->> 'requested_organization_id')
        WHEN t.table_name = 'driver_application_document_attempts' THEN COALESCE(t.row_new, t.row_old) ->> 'request_id' IN (
          SELECT q.id::text FROM public.marketplace_participant_requests q WHERE COALESCE(q.approved_organization_id, q.requested_organization_id) = $1)
        WHEN t.table_name = 'recipient_channel_sessions' THEN COALESCE(t.row_new, t.row_old) ->> 'recipient_id' IN (
          SELECT r.id::text FROM public.recipients r WHERE r.organization_id = $1)
        WHEN t.table_name IN ('marketplace_verification_records', 'marketplace_participant_capabilities') THEN COALESCE(t.row_new, t.row_old) ->> 'participant_profile_id' IN (
          SELECT m.id::text FROM public.marketplace_participant_profiles m WHERE m.organization_id = $1)
        WHEN t.table_name = 'basket_transitions' THEN COALESCE(t.row_new, t.row_old) ->> 'basket_id' IN (SELECT b.id::text FROM public.baskets b WHERE b.organization_id = $1)
        WHEN t.table_name = 'branch_coverage_windows' THEN COALESCE(t.row_new, t.row_old) ->> 'branch_id' IN (SELECT b.id::text FROM public.branches b WHERE b.organization_id = $1)
        WHEN t.table_name = 'senders' THEN COALESCE(t.row_new, t.row_old) ->> 'client_id' IN (SELECT c.id::text FROM public.clients c WHERE c.organization_id = $1)
        WHEN t.table_name IN ('workflow_templates', 'workflow_template_steps') THEN COALESCE(COALESCE(t.row_new, t.row_old) ->> 'workflow_template_id', COALESCE(t.row_new, t.row_old) ->> 'id') IN (
          SELECT w.id::text FROM public.workflow_templates w WHERE (w.scope_id = $1 OR w.scope_id IN (SELECT c.id FROM public.clients c WHERE c.organization_id = $1)
        OR w.scope_id IN (SELECT s.id FROM public.senders s JOIN public.clients c ON c.id = s.client_id WHERE c.organization_id = $1)))
        WHEN t.table_name LIKE 'settings%' THEN
          COALESCE(COALESCE(t.row_new, t.row_old) ->> 'scope_id', COALESCE(t.row_new, t.row_old) ->> 'settings_scope_id') IN (
            SELECT $1::text UNION ALL SELECT c.id::text FROM public.clients c WHERE c.organization_id = $1
            UNION ALL SELECT s.id::text FROM public.senders s JOIN public.clients c ON c.id = s.client_id WHERE c.organization_id = $1
            UNION ALL SELECT w.id::text FROM public.webhook_sources w WHERE w.organization_id = $1
            UNION ALL SELECT v.id::text FROM public.providers v WHERE v.organization_id = $1)
        ELSE FALSE END$$, 'row_old = NULL, row_new = NULL']
  ];
$steps$;
REVOKE ALL ON FUNCTION public.tenant_erasure_steps_v1() FROM PUBLIC, anon, authenticated, service_role;

-- Use the same ownership and partition inventory for preflight and log deletion.
CREATE FUNCTION public.tenant_erasure_log_steps_v1() RETURNS text[][]
LANGUAGE sql STABLE SET search_path TO pg_catalog, pg_temp AS $logs$
  WITH logs(rel, root) AS (
    VALUES ('public.settings_resolution_log'::regclass, 'settings_resolution_log'),
           ('public.provider_health_logs'::regclass, 'provider_health_logs')
    UNION ALL SELECT c.oid, p.table_name FROM pg_class c JOIN public.partitioning_config p
      ON starts_with(c.relname, p.table_name || '_')
    WHERE c.relnamespace = to_regnamespace('archive') AND c.relkind = 'r'
      AND p.table_name NOT IN ('finance_events', 'usage_events', 'audit_table_changes')
      AND EXISTS (SELECT FROM pg_attribute WHERE attrelid = c.oid AND attname = 'organization_id' AND NOT attisdropped)
  )
  SELECT array_agg(ARRAY[rel::regclass::text, CASE WHEN root = 'provider_health_logs'
    AND EXISTS (SELECT FROM pg_attribute WHERE attrelid = rel AND attname = 'provider_id' AND NOT attisdropped)
    THEN 't.organization_id = $1 OR (t.organization_id IS NULL AND t.provider_id IN (SELECT id FROM public.providers WHERE organization_id = $1))'
    ELSE 't.organization_id = $1' END, 'public.' || root]) FROM logs;
$logs$;
REVOKE ALL ON FUNCTION public.tenant_erasure_log_steps_v1() FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.tenant_assert_erasure_unheld_v1(p_org uuid) RETURNS void
LANGUAGE plpgsql SET search_path TO pg_catalog, pg_temp AS $guard$
DECLARE
  steps text[][];
  s text[];
  held boolean;
  check_at timestamptz;
  roots text[];
  -- Match retention_is_held_v1 at statement start and after acquiring SHARE.
  active text := 'EXISTS (SELECT FROM (VALUES ($2), (statement_timestamp())) v(at_time)
    WHERE h.starts_at <= at_time AND (h.ends_at IS NULL OR h.ends_at > at_time)
      AND (h.released_at IS NULL OR h.released_at > at_time))';
BEGIN
  IF EXISTS (SELECT FROM public.organization_lifecycle WHERE organization_id = p_org AND erase_reconciliation_required) THEN
    RAISE EXCEPTION 'tenant_address_reconciliation_required' USING ERRCODE = '55000';
  END IF;
  IF to_regclass('public.retention_legal_holds') IS NULL THEN RETURN; END IF;
  IF current_setting('transaction_isolation') NOT IN ('read committed','read uncommitted') THEN
    RAISE EXCEPTION 'tenant_erasure_requires_current_snapshot' USING ERRCODE = '55000';
  END IF;
  LOCK TABLE public.retention_legal_holds IN SHARE MODE;
  check_at := clock_timestamp();
  IF to_regprocedure('public.retention_is_held_v1(text,uuid,uuid,timestamptz)') IS NOT NULL THEN
    -- Keep the time predicate on this exact row. An expired unscoped hold
    -- must not inherit a different tenant's active hold on the same UUID.
    active := active || ' AND public.retention_is_held_v1(h.relation_name,h.record_id,h.organization_id,$2) IS NOT FALSE';
  END IF;
  EXECUTE 'SELECT bool_or(h.organization_id = $1 OR (h.relation_name IN (''public.organizations'', ''public.organization_lifecycle'')
    AND h.record_id = $1)), array_agg(DISTINCT coalesce(pg_partition_root(to_regclass(h.relation_name))::text,h.relation_name))
    FROM public.retention_legal_holds h WHERE ' || active INTO held, roots USING p_org, check_at;
  IF roots IS NULL THEN RETURN; END IF;
  IF held THEN RAISE EXCEPTION 'tenant_erasure_legal_hold' USING ERRCODE = '55000'; END IF;
  steps := public.tenant_erasure_steps_v1() || public.tenant_erasure_log_steps_v1();
  steps := steps || ARRAY[['public.tenant_support_sessions','t.organization_id = $1',''],
    ['vault.secrets','t.id IN (SELECT credentials_vault_id FROM public.integration_connections WHERE organization_id = $1
      UNION SELECT credentials_vault_id FROM public.provider_auth_configs WHERE owner_organization_id = $1 OR
        owner_organization_id IS NULL AND provider_id IN (SELECT id FROM public.providers WHERE organization_id = $1))','']];
  -- The step-zero transition also scrubs support requests when JIT access is installed.
  IF to_regclass('public.tenant_support_access_requests') IS NOT NULL THEN
    steps := steps || ARRAY[['public.tenant_support_access_requests','t.organization_id = $1','']];
  END IF;
  FOREACH s SLICE 1 IN ARRAY steps LOOP
    CONTINUE WHEN s[1] <> 'public.audit_table_changes' AND NOT s[1] = ANY(roots) AND NOT s[3] = ANY(roots);
    EXECUTE format('SELECT EXISTS (SELECT FROM public.retention_legal_holds h WHERE %s
      AND EXISTS (SELECT FROM %s t WHERE (%s)
        AND (h.organization_id IS NULL OR to_jsonb(t)->>''organization_id'' IS NULL
          OR to_jsonb(t)->>''organization_id'' IN (h.organization_id::text, ''00000000-0000-0000-0000-000000000000''))
        AND ((h.relation_name IN ($3, $4, t.tableoid::regclass::text) AND %s) %s)))',
      active, s[1], s[2],
      CASE WHEN s[3] LIKE 'ALL %' OR starts_with(s[1], 'archive.') THEN 'h.record_id::text IN (SELECT value FROM jsonb_each_text(to_jsonb(t)))'
           ELSE 't.id = h.record_id' END,
      CASE WHEN s[1] = 'public.audit_table_changes' THEN
        'OR (t.pk->>''id'' = h.record_id::text AND (h.relation_name = t.schema_name || ''.'' || t.table_name
          OR h.relation_name = pg_partition_root(to_regclass(format(''%I.%I'', t.schema_name, t.table_name)))::text))'
        ELSE '' END)
      INTO held USING p_org, check_at, s[1], CASE WHEN starts_with(s[1], 'archive.') THEN s[3] END;
    IF held THEN RAISE EXCEPTION 'tenant_erasure_legal_hold' USING ERRCODE = '55000'; END IF;
  END LOOP;
END;
$guard$;
REVOKE ALL ON FUNCTION public.tenant_assert_erasure_unheld_v1(uuid) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.tenant_erase_logs_v1(p_organization_id uuid, p_batch integer DEFAULT 5000)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $logs$
DECLARE
  started timestamptz := clock_timestamp();
  s text[];
  n integer;
BEGIN
  IF p_batch IS NULL OR p_batch < 1 THEN RAISE EXCEPTION 'p_batch must be >= 1' USING ERRCODE = '22023'; END IF;
  PERFORM FROM public.organization_lifecycle WHERE organization_id = p_organization_id AND status = 'closed' FOR UPDATE;
  IF NOT FOUND OR p_organization_id = '00000000-0000-0000-0000-000000000000' THEN
    RAISE EXCEPTION 'tenant_not_closed' USING ERRCODE = '22023';
  END IF;
  PERFORM public.tenant_assert_erasure_unheld_v1(p_organization_id);
  FOREACH s SLICE 1 IN ARRAY public.tenant_erasure_log_steps_v1() LOOP
    LOOP
      IF clock_timestamp() - started > interval '3 seconds' THEN RETURN false; END IF;
      EXECUTE format('DELETE FROM %1$s WHERE (tableoid, ctid) IN
        (SELECT tableoid, ctid FROM %1$s t WHERE %2$s LIMIT $2)', s[1], s[2]) USING p_organization_id, p_batch;
      GET DIAGNOSTICS n = ROW_COUNT;
      EXIT WHEN n < p_batch;
    END LOOP;
  END LOOP;
  RETURN true;
END;
$logs$;

CREATE OR REPLACE FUNCTION public.tenant_erase_batch_v1(p_organization_id uuid, p_batch integer DEFAULT 500)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_started timestamptz := clock_timestamp();
  v_state public.organization_lifecycle;
  v_step text[];
  v_count integer;
  v_last uuid;
  v_steps constant text[][] := public.tenant_erasure_steps_v1();
  v_extra_start constant integer := 8;
  v_extra_end constant integer := 18;
BEGIN
  SELECT * INTO v_state FROM public.organization_lifecycle WHERE organization_id = p_organization_id FOR UPDATE;
  IF v_state.status IS DISTINCT FROM 'closed' OR p_organization_id = '00000000-0000-0000-0000-000000000000' THEN
    RAISE EXCEPTION 'tenant_not_closed' USING ERRCODE = '22023';
  END IF;
  IF p_batch IS NULL OR p_batch NOT BETWEEN 1 AND 5000 THEN
    RAISE EXCEPTION 'invalid_erasure_batch' USING ERRCODE = '22023';
  END IF;
  PERFORM public.tenant_assert_erasure_unheld_v1(p_organization_id);
  IF v_state.erase_step = 0 THEN
    v_state.erase_files := public.tenant_stored_files_v1(p_organization_id, 100);
    UPDATE public.organization_lifecycle
    SET erase_files = v_state.erase_files, erase_step = CASE WHEN v_state.erase_files IS NULL THEN 1 ELSE 0 END
    WHERE organization_id = p_organization_id;
    IF v_state.erase_files IS NOT NULL THEN
      RETURN FALSE;
    END IF;
    v_state.erase_step := 1;
    PERFORM vault.update_secret(c.credentials_vault_id, 'erased') FROM public.integration_connections c
    WHERE c.organization_id = p_organization_id AND c.credentials_vault_id IS NOT NULL;
    PERFORM vault.update_secret(a.credentials_vault_id, 'erased') FROM public.provider_auth_configs a
    WHERE a.credentials_vault_id IS NOT NULL AND (a.owner_organization_id = p_organization_id
      OR a.owner_organization_id IS NULL AND a.provider_id IN (SELECT v.id FROM public.providers v WHERE v.organization_id = p_organization_id));
  END IF;
  PERFORM set_config('app.address_versioning_skip', '1', TRUE);
  PERFORM set_config('app.webhook_source_archive_bypass', 'on', TRUE);

  WHILE v_state.erase_step <= array_length(v_steps, 1) AND clock_timestamp() - v_started < interval '3 seconds' LOOP
    IF v_state.erase_step = v_extra_end + 1 AND v_state.erase_resume_step IS NOT NULL THEN
      -- The last three steps redact audit snapshots. Revisit them if needed.
      v_state.erase_step := v_state.erase_resume_step + (v_extra_end - v_extra_start + 1);
      v_state.erase_after := v_state.erase_resume_after;
      IF v_state.erase_step >= array_length(v_steps, 1) - 2 THEN
        v_state.erase_step := array_length(v_steps, 1) - 2;
        v_state.erase_after := '00000000-0000-0000-0000-000000000000';
      END IF;
      v_state.erase_resume_step := NULL;
      v_state.erase_resume_after := NULL;
    END IF;
    v_step := ARRAY[v_steps[v_state.erase_step][1], v_steps[v_state.erase_step][2], v_steps[v_state.erase_step][3]];
    IF v_step[1] = 'public.settings_resolution_log' THEN
      DELETE FROM public.settings_resolution_log l
      WHERE l.organization_id = p_organization_id AND (l.id, l.resolved_at) IN (
        SELECT s.id, s.resolved_at FROM public.settings_resolution_log s
        WHERE s.organization_id = p_organization_id LIMIT p_batch
      );
      GET DIAGNOSTICS v_count = ROW_COUNT;
      IF v_count < p_batch THEN v_state.erase_step := v_state.erase_step + 1; END IF;
      CONTINUE;
    END IF;
    IF v_step[3] LIKE 'ALL %' THEN
      EXECUTE format(CASE v_step[3] WHEN 'ALL DELETE' THEN 'DELETE FROM %1$s t WHERE %2$s' ELSE 'UPDATE %1$s t SET %3$s WHERE %2$s' END,
        v_step[1], v_step[2], substr(v_step[3], 5)) USING p_organization_id;
      v_state.erase_step := v_state.erase_step + 1;
      CONTINUE;
    END IF;
    EXECUTE format(
      'WITH page AS MATERIALIZED (SELECT t.id FROM %1$s t WHERE (%2$s) AND ($3 IS NULL OR t.id > $3) ORDER BY t.id LIMIT $2), changed AS ('
        || CASE v_step[3] WHEN 'DELETE' THEN 'DELETE FROM %1$s t' ELSE 'UPDATE %1$s t SET %3$s' END
        -- In a partitioned table two organizations can have a row with the same id.
        || ' WHERE t.id IN (SELECT id FROM page) AND (%2$s)) SELECT count(*), (array_agg(id ORDER BY id DESC))[1] FROM page',
      v_step[1], v_step[2], v_step[3])
    INTO v_count, v_last USING p_organization_id, p_batch,
      CASE WHEN v_state.erase_after_nil THEN v_state.erase_after
        ELSE nullif(v_state.erase_after, '00000000-0000-0000-0000-000000000000') END;
    v_state.erase_after_nil := v_count = p_batch AND v_last = '00000000-0000-0000-0000-000000000000';
    IF v_count < p_batch THEN
      v_state.erase_step := v_state.erase_step + 1;
      v_state.erase_after := '00000000-0000-0000-0000-000000000000';
    ELSE
      v_state.erase_after := v_last;
    END IF;
  END LOOP;

  PERFORM set_config('app.address_versioning_skip', '0', TRUE);
  PERFORM set_config('app.webhook_source_archive_bypass', 'off', TRUE);
  UPDATE public.organization_lifecycle SET erase_step = v_state.erase_step, erase_after = v_state.erase_after,
    erase_after_nil = v_state.erase_after_nil,
    erase_resume_step = v_state.erase_resume_step, erase_resume_after = v_state.erase_resume_after
  WHERE organization_id = p_organization_id;
  RETURN v_state.erase_step > array_length(v_steps, 1);
END;
$function$;

COMMIT;
