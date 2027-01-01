-- OPS-01. Only explicit operational decisions start a clock. No backfill or activation.
BEGIN;
SET LOCAL lock_timeout = '30s';
SET LOCAL search_path TO pg_catalog, public, pg_temp;

-- NULL is the initial revision of untouched legacy rows. Generate on write to
-- avoid rewriting the three tables. Clients must return the revision they read.
ALTER TABLE public.recipients ADD COLUMN retention_revision UUID;
ALTER TABLE public.marketing_demo_requests
  ADD COLUMN retention_revision UUID,
  ADD COLUMN retention_outcome TEXT,
  ADD COLUMN retention_review_org_id UUID;
ALTER TABLE public.fieldops_v2_incidents
  ADD COLUMN retention_revision UUID,
  ADD COLUMN investigation_decision_id UUID;

-- A closed lead of unknown disposition cannot match either rule. Keep the
-- original periods in the catalog, including the approved intake period.
UPDATE public.retention_policy_rules
SET state_column = 'retention_outcome', state_values = ARRAY['unqualified','withdrawn','rejected']
WHERE rule_key = 'demo_requests';
INSERT INTO public.retention_policy_rules
  (rule_key, category, relation_name, timestamp_column, retention_days, state_column, state_values)
SELECT 'demo_converted', category, 'public.marketing_demo_requests', 'retention_closed_at',
       retention_days, 'retention_outcome', ARRAY['converted','approved']
FROM public.retention_policy_rules WHERE rule_key = 'signup_approved';

-- Reporter metadata is neither necessary nor sufficient.
UPDATE public.retention_policy_rules
SET state_column = NULL, state_values = '{}', config = config - 'state_key'
WHERE rule_key = 'field_incidents';

-- Do not allow a broad alias or a reduction of the converted period to
-- the unqualified one. Keep both periods aligned with the signup rules.
CREATE FUNCTION public.validate_intake_retention_v1()
RETURNS TRIGGER LANGUAGE plpgsql
SET search_path TO pg_catalog, pg_temp
AS $function$
BEGIN
  IF NOT EXISTS (
    SELECT FROM public.retention_policy_rules short
    JOIN public.retention_policy_rules long ON long.rule_key = 'demo_converted'
    JOIN public.retention_policy_rules approved ON approved.rule_key = 'signup_approved'
    JOIN public.retention_policy_rules rejected ON rejected.rule_key = 'signup_rejected'
    WHERE short.rule_key = 'demo_requests'
      AND short.retention_days = rejected.retention_days AND long.retention_days = approved.retention_days
      AND short.retention_days < long.retention_days
      AND short.state_values = ARRAY['unqualified','withdrawn','rejected']
      AND long.state_values = ARRAY['converted','approved']
      AND short.relation_name = 'public.marketing_demo_requests' AND long.relation_name = short.relation_name
  ) OR EXISTS (
    SELECT FROM public.retention_policy_rules
    WHERE relation_name = 'public.marketing_demo_requests'
      AND (rule_key NOT IN ('demo_requests','demo_converted') OR timestamp_column <> 'retention_closed_at'
        OR state_column IS DISTINCT FROM 'retention_outcome' OR config ? 'state_key')
  ) THEN
    RAISE EXCEPTION 'Unsafe intake retention cohorts' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END;
$function$;
REVOKE ALL ON FUNCTION public.validate_intake_retention_v1() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER validate_intake_retention AFTER INSERT OR UPDATE ON public.retention_policy_rules
  FOR EACH STATEMENT EXECUTE FUNCTION public.validate_intake_retention_v1();

-- Runs after guard_retention_closure, which still enforces intake and lifetime.
-- A direct service UPDATE cannot impersonate a definer decision. Ordinary edits
-- revoke the clock, even if a submission repeats an old disposition in JSON.
CREATE FUNCTION public.refresh_retention_revision_v1()
RETURNS TRIGGER LANGUAGE plpgsql
SET search_path TO pg_catalog, pg_temp
AS $function$
DECLARE
  v_decision BOOLEAN := FALSE;
BEGIN
  NEW.retention_revision := gen_random_uuid();
  IF TG_TABLE_NAME = 'marketing_demo_requests' THEN
    v_decision := NEW.retention_outcome IS DISTINCT FROM OLD.retention_outcome
      OR NEW.retention_review_org_id IS DISTINCT FROM OLD.retention_review_org_id;
  ELSIF TG_TABLE_NAME = 'fieldops_v2_incidents' THEN
    v_decision := NEW.investigation_decision_id IS DISTINCT FROM OLD.investigation_decision_id;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF v_decision THEN
      RAISE EXCEPTION 'Lifecycle decision on intake' USING ERRCODE = '42501';
    END IF;
  ELSIF v_decision OR NEW.retention_closed_at IS DISTINCT FROM OLD.retention_closed_at THEN
    IF current_user <> 'postgres' OR current_setting('role') NOT IN ('none','postgres','service_role') THEN
      RAISE EXCEPTION 'Use the lifecycle writer' USING ERRCODE = '42501';
    END IF;
  ELSE
    NEW.retention_closed_at := NULL;
    IF TG_TABLE_NAME = 'fieldops_v2_incidents' THEN
      NEW.investigation_decision_id := NULL;
    END IF;
  END IF;
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public.refresh_retention_revision_v1() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER refresh_retention_revision BEFORE INSERT OR UPDATE ON public.recipients
  FOR EACH ROW EXECUTE FUNCTION public.refresh_retention_revision_v1();
CREATE TRIGGER refresh_retention_revision BEFORE INSERT OR UPDATE ON public.marketing_demo_requests
  FOR EACH ROW EXECUTE FUNCTION public.refresh_retention_revision_v1();
CREATE TRIGGER refresh_retention_revision BEFORE INSERT OR UPDATE ON public.fieldops_v2_incidents
  FOR EACH ROW EXECUTE FUNCTION public.refresh_retention_revision_v1();

-- Contact retirement is an explicit client-scoped end-of-use decision. Losing
-- the last shipment, a paused tenant or elapsed time cannot make that decision.
CREATE INDEX logistics_migration_items_recipient_idx ON public.logistics_migration_items(target_id)
  WHERE target_type = 'recipient';
CREATE INDEX comms_reply_sessions_recipient_idx ON public.comms_reply_sessions(recipient_id)
  WHERE recipient_id IS NOT NULL;

CREATE FUNCTION public.set_recipient_use_v1(
  p_org UUID, p_client UUID, p_recipient UUID, p_revision UUID, p_in_use BOOLEAN
)
RETURNS VOID LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO pg_catalog, pg_temp
AS $function$
DECLARE
  v_closed TIMESTAMPTZ;
BEGIN
  -- The reference scan must see writers that committed while we waited.
  IF p_in_use IS NULL OR current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'Recipient use requires a decision and read committed' USING ERRCODE = '22023';
  END IF;
  SELECT retention_closed_at INTO v_closed FROM public.recipients
  WHERE id = p_recipient AND organization_id = p_org AND client_id = p_client
    AND retention_revision IS NOT DISTINCT FROM p_revision FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Recipient outside scope or stale' USING ERRCODE = '42501';
  END IF;
  IF NOT p_in_use AND (
    public.retention_is_shared_v1('public.recipients', p_recipient)
    OR EXISTS (SELECT FROM public.outbound_calls WHERE target_type = 'recipient' AND target_id = p_recipient)
    OR EXISTS (SELECT FROM public.logistics_migration_items WHERE target_type = 'recipient' AND target_id = p_recipient)
  ) THEN
    RAISE EXCEPTION 'Recipient still referenced' USING ERRCODE = '55000';
  END IF;
  IF v_closed IS NOT NULL AND NOT p_in_use THEN RETURN; END IF;
  UPDATE public.recipients SET retention_closed_at = CASE WHEN NOT p_in_use THEN statement_timestamp() END
  WHERE id = p_recipient AND organization_id = p_org AND client_id = p_client;
END;
$function$;
REVOKE ALL ON FUNCTION public.set_recipient_use_v1(UUID,UUID,UUID,UUID,BOOLEAN) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.set_recipient_use_v1(UUID,UUID,UUID,UUID,BOOLEAN) TO service_role;

-- Serialize even when the snapshot still sees an open contact. Filtering for
-- a non-NULL clock before locking would miss a concurrent retirement.
CREATE FUNCTION public.reopen_referenced_recipient_v1()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO pg_catalog, pg_temp
AS $function$
DECLARE
  v_id UUID;
  v_org UUID;
  v_client UUID;
  v_closed TIMESTAMPTZ;
BEGIN
  IF TG_ARGV[0] = 'target' THEN
    v_id := NEW.target_id;
  ELSE
    v_id := NEW.recipient_id;
  END IF;
  IF v_id IS NULL THEN RETURN NULL; END IF;
  IF TG_NARGS > 1 THEN v_org := NEW.organization_id; END IF;
  IF TG_NARGS > 2 THEN v_client := NEW.client_id; END IF;

  SELECT retention_closed_at INTO v_closed FROM public.recipients
  WHERE id = v_id AND (TG_NARGS < 2 OR organization_id = v_org)
    AND (v_client IS NULL OR client_id = v_client) FOR NO KEY UPDATE;
  IF v_closed IS NOT NULL THEN
    -- This is an ordinary use, subject to the same revision trigger as an edit.
    UPDATE public.recipients SET retention_revision = DEFAULT WHERE id = v_id;
  END IF;
  RETURN NULL;
END;
$function$;
REVOKE ALL ON FUNCTION public.reopen_referenced_recipient_v1() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER retention_use AFTER INSERT OR UPDATE OF recipient_id ON public.shipments
  FOR EACH ROW EXECUTE FUNCTION public.reopen_referenced_recipient_v1('id','org','client');
CREATE TRIGGER retention_use AFTER INSERT OR UPDATE OF recipient_id ON public.tracking_sessions
  FOR EACH ROW EXECUTE FUNCTION public.reopen_referenced_recipient_v1('id','org','client');
CREATE TRIGGER retention_use AFTER INSERT OR UPDATE OF recipient_id ON public.feedback_events
  FOR EACH ROW EXECUTE FUNCTION public.reopen_referenced_recipient_v1('id','org','client');
CREATE TRIGGER retention_use AFTER INSERT OR UPDATE OF recipient_id ON public.fieldops_hub_pickups
  FOR EACH ROW EXECUTE FUNCTION public.reopen_referenced_recipient_v1('id','org','client');
CREATE TRIGGER retention_use AFTER INSERT OR UPDATE OF recipient_id ON public.comms_reply_sessions
  FOR EACH ROW EXECUTE FUNCTION public.reopen_referenced_recipient_v1('id','org','client');
CREATE TRIGGER retention_use AFTER INSERT OR UPDATE OF recipient_id ON public.recipient_preferences
  FOR EACH ROW EXECUTE FUNCTION public.reopen_referenced_recipient_v1('id');
CREATE TRIGGER retention_use AFTER INSERT OR UPDATE OF recipient_id ON public.recipient_channel_sessions
  FOR EACH ROW EXECUTE FUNCTION public.reopen_referenced_recipient_v1('id');
CREATE TRIGGER retention_use AFTER INSERT OR UPDATE OF target_type, target_id ON public.outbound_calls
  FOR EACH ROW WHEN (NEW.target_type = 'recipient') EXECUTE FUNCTION public.reopen_referenced_recipient_v1('target');
CREATE TRIGGER retention_use AFTER INSERT OR UPDATE OF target_type, target_id ON public.logistics_migration_items
  FOR EACH ROW WHEN (NEW.target_type = 'recipient') EXECUTE FUNCTION public.reopen_referenced_recipient_v1('target','org');

-- The intake table is global. Bind the service's disposition to the actual
-- organization, reviewed task and successful marketing dispatch, never email.
CREATE FUNCTION public.record_demo_disposition_v1(
  p_org UUID, p_demo UUID, p_task UUID, p_version INTEGER, p_revision UUID, p_outcome TEXT
)
RETURNS VOID LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO pg_catalog, pg_temp
AS $function$
DECLARE
  v_demo public.marketing_demo_requests;
  v_status TEXT;
  v_converted TEXT[];
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'Lead review requires read committed' USING ERRCODE = '22023';
  END IF;
  -- Match the lock order of a task update followed by its invalidation trigger.
  SELECT t.status INTO v_status FROM public.tasks t
  WHERE t.id = p_task AND t.organization_id = p_org AND t.version = p_version
    AND t.resource_type = 'marketing_lead_request' AND t.resource_id = p_demo
    AND t.idempotency_key = format('marketing_lead_followup:%s', p_demo)
    AND EXISTS (SELECT FROM public.workflow_binding_dispatches d
      WHERE d.organization_id = p_org AND d.resource_type = t.resource_type AND d.resource_id = p_demo
        AND d.binding_key = 'marketing_lead' AND d.stage_key = 'review_requested' AND d.outcome = 'completed')
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Missing scoped lead review' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_demo FROM public.marketing_demo_requests
  WHERE id = p_demo AND retention_revision IS NOT DISTINCT FROM p_revision
    AND (retention_review_org_id IS NULL OR retention_review_org_id = p_org) FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Lead outside scope or stale' USING ERRCODE = '42501';
  END IF;
  IF p_outcome = 'reopened' THEN
    UPDATE public.marketing_demo_requests SET retention_closed_at = NULL WHERE id = p_demo;
    RETURN;
  END IF;

  SELECT state_values INTO STRICT v_converted FROM public.retention_policy_rules WHERE rule_key = 'demo_converted';
  IF p_outcome IS NULL OR NOT EXISTS (SELECT FROM public.retention_policy_rules
       WHERE relation_name = 'public.marketing_demo_requests' AND p_outcome = ANY(state_values))
     OR (v_demo.retention_outcome = ANY(v_converted) AND NOT p_outcome = ANY(v_converted)) THEN
    RAISE EXCEPTION 'Invalid or downgraded disposition' USING ERRCODE = '22023';
  END IF;
  IF v_status NOT IN ('completed','rejected') OR (v_status = 'rejected' AND p_outcome <> 'rejected')
     OR EXISTS (SELECT FROM public.tasks WHERE organization_id = p_org
       AND resource_type = 'marketing_lead_request' AND resource_id = p_demo AND id <> p_task
       AND status NOT IN ('completed','rejected')) THEN
    RAISE EXCEPTION 'Lead review incomplete or inconsistent' USING ERRCODE = '55000';
  END IF;
  IF v_demo.retention_closed_at IS NOT NULL AND v_demo.retention_outcome = p_outcome THEN RETURN; END IF;
  UPDATE public.marketing_demo_requests SET retention_outcome = p_outcome,
    retention_review_org_id = p_org, retention_closed_at = statement_timestamp()
  WHERE id = p_demo;
END;
$function$;
REVOKE ALL ON FUNCTION public.record_demo_disposition_v1(UUID,UUID,UUID,INTEGER,UUID,TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_demo_disposition_v1(UUID,UUID,UUID,INTEGER,UUID,TEXT) TO service_role;

-- The approvals queue settles a supervisor decision. Investigation closure
-- requires an additional explicit confirmation against that exact decision.
CREATE FUNCTION public.set_incident_investigation_v1(
  p_org UUID, p_incident UUID, p_revision UUID, p_decision UUID, p_closed BOOLEAN
)
RETURNS VOID LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO pg_catalog, pg_temp
AS $function$
DECLARE
  v_closed TIMESTAMPTZ;
BEGIN
  SELECT retention_closed_at INTO v_closed FROM public.fieldops_v2_incidents
  WHERE id = p_incident AND organization_id = p_org AND retention_revision IS NOT DISTINCT FROM p_revision
  FOR UPDATE;
  IF NOT FOUND OR p_closed IS NULL THEN
    RAISE EXCEPTION 'Incident outside scope or stale' USING ERRCODE = '42501';
  END IF;
  IF p_closed THEN
    PERFORM 1 FROM public.fieldops_supervisor_decisions
    WHERE organization_id = p_org AND resource_type = 'fieldops_incident' AND resource_id = p_incident
      AND decision_log_id = p_decision AND action IN ('approve','reject') FOR SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Missing final supervisor decision' USING ERRCODE = '55000';
    END IF;
    IF v_closed IS NOT NULL THEN RETURN; END IF;
  END IF;
  UPDATE public.fieldops_v2_incidents
  SET investigation_decision_id = CASE WHEN p_closed THEN p_decision END,
      retention_closed_at = CASE WHEN p_closed THEN statement_timestamp() END
  WHERE id = p_incident AND organization_id = p_org;
END;
$function$;
REVOKE ALL ON FUNCTION public.set_incident_investigation_v1(UUID,UUID,UUID,UUID,BOOLEAN) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.set_incident_investigation_v1(UUID,UUID,UUID,UUID,BOOLEAN) TO service_role;

-- Work returning to a queue, a replaced decision or loss of the evidence
-- invalidates the clock. Never close from changes to the underlying queues.
CREATE FUNCTION public.invalidate_retention_review_v1()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO pg_catalog, pg_temp
AS $function$
BEGIN
  IF TG_TABLE_NAME = 'fieldops_supervisor_decisions' THEN
    UPDATE public.fieldops_v2_incidents SET retention_revision = DEFAULT
    WHERE id = OLD.resource_id AND organization_id = OLD.organization_id
      AND investigation_decision_id = OLD.decision_log_id;
  ELSE
    IF TG_OP <> 'INSERT' AND OLD.resource_type = 'marketing_lead_request' THEN
      UPDATE public.marketing_demo_requests SET retention_revision = DEFAULT
      WHERE id = OLD.resource_id AND retention_review_org_id = OLD.organization_id;
    END IF;
    IF TG_OP <> 'DELETE' AND NEW.resource_type = 'marketing_lead_request'
       AND (TG_OP = 'INSERT' OR (NEW.resource_id, NEW.organization_id, NEW.resource_type)
           IS DISTINCT FROM (OLD.resource_id, OLD.organization_id, OLD.resource_type)) THEN
      -- Lock before checking ownership, including a concurrent first closure.
      PERFORM 1 FROM public.marketing_demo_requests WHERE id = NEW.resource_id FOR UPDATE;
      UPDATE public.marketing_demo_requests SET retention_revision = DEFAULT
      WHERE id = NEW.resource_id AND retention_review_org_id = NEW.organization_id;
    END IF;
  END IF;
  RETURN NULL;
END;
$function$;
REVOKE ALL ON FUNCTION public.invalidate_retention_review_v1() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER retention_investigation AFTER UPDATE OR DELETE ON public.fieldops_supervisor_decisions
  FOR EACH ROW WHEN (OLD.resource_type = 'fieldops_incident')
  EXECUTE FUNCTION public.invalidate_retention_review_v1();
CREATE TRIGGER retention_lead_insert AFTER INSERT ON public.tasks
  FOR EACH ROW WHEN (NEW.resource_type = 'marketing_lead_request')
  EXECUTE FUNCTION public.invalidate_retention_review_v1();
CREATE TRIGGER retention_lead_delete AFTER DELETE ON public.tasks
  FOR EACH ROW WHEN (OLD.resource_type = 'marketing_lead_request')
  EXECUTE FUNCTION public.invalidate_retention_review_v1();
CREATE TRIGGER retention_lead_update AFTER UPDATE ON public.tasks
  FOR EACH ROW WHEN (OLD.resource_type = 'marketing_lead_request' OR NEW.resource_type = 'marketing_lead_request')
  EXECUTE FUNCTION public.invalidate_retention_review_v1();

COMMIT;
