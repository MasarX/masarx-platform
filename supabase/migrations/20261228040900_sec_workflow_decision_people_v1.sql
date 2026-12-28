-- Nobody decides about their own settlement, on any way, and nobody builds into a workflow what they may not do directly.
BEGIN;
SET LOCAL lock_timeout = '10s';

-- Who started a run, and who changed a workflow last. The run context cannot serve for that, because a step can change it.
ALTER TABLE public.workflow_runs ADD COLUMN started_by UUID;
ALTER TABLE public.workflow_templates ADD COLUMN steps_changed_by UUID, ADD COLUMN activated_by UUID;
COMMENT ON COLUMN public.workflow_runs.started_by IS 'The person who started the run, or on whose schedule or earlier run it started. Set once by the database.';
COMMENT ON COLUMN public.workflow_templates.steps_changed_by IS 'The person who changed the steps last. Set by the database.';
COMMENT ON COLUMN public.workflow_templates.activated_by IS 'The person who activated the workflow last. Set by the database.';

-- The signed-in person. Edge Functions and workers sign in with a name instead of a user id; they are no person.
CREATE FUNCTION public.signed_in_person_v1()
RETURNS UUID LANGUAGE sql STABLE SET search_path TO 'public', 'pg_temp' AS $$
  SELECT public.mapping_studio_try_uuid_v1(COALESCE(NULLIF(current_setting('request.jwt.claim.sub', TRUE), ''), NULLIF(current_setting('request.jwt.claims', TRUE), '')::jsonb->>'sub'));
$$;

CREATE FUNCTION public.workflow_runs_record_starter_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public', 'extensions', 'pg_temp' AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    NEW.started_by := OLD.started_by;
    RETURN NEW;
  END IF;
  NEW.started_by := COALESCE(
    public.signed_in_person_v1(),
    (SELECT r.started_by FROM public.workflow_run_steps s JOIN public.workflow_runs r ON r.id = s.workflow_run_id
      WHERE s.id = public.mapping_studio_try_uuid_v1(NULLIF(current_setting('masarx.workflow_run_step_id', TRUE), ''))),
    (SELECT COALESCE(r.started_by, t.created_by) FROM public.workflow_run_triggers t LEFT JOIN public.workflow_runs r ON r.id = public.mapping_studio_try_uuid_v1(NEW.context#>>'{source,workflow_run_id}')
      WHERE t.id = public.mapping_studio_try_uuid_v1(NEW.context->>'workflow_run_trigger_id')),
    (SELECT t.created_by FROM public.workflow_schedule_triggers t WHERE t.id = public.mapping_studio_try_uuid_v1(NEW.context->>'workflow_schedule_trigger_id')),
    -- A server function that acts for a person names that person.
    (SELECT u.id FROM unnest(ARRAY[NEW.context->>'requested_by', NEW.context#>>'{actor,user_id}', NEW.context->>'actor_user_id', NEW.context#>>'{payload,actor_user_id}']) WITH ORDINALITY AS n(id, place)
       JOIN public.users u ON u.id = public.mapping_studio_try_uuid_v1(n.id) ORDER BY n.place LIMIT 1)
  );
  RETURN NEW;
END;
$$;
CREATE TRIGGER trg_workflow_runs_record_starter_v1 BEFORE INSERT ON public.workflow_runs FOR EACH ROW EXECUTE FUNCTION public.workflow_runs_record_starter_v1();
CREATE TRIGGER trg_workflow_runs_keep_starter_v1 BEFORE UPDATE OF started_by ON public.workflow_runs FOR EACH ROW EXECUTE FUNCTION public.workflow_runs_record_starter_v1();

-- The people behind a run: who started it, who changed the workflow last, and who activated it last. A workflow from before
-- these columns has its last recorded activation, or else its creator.
CREATE FUNCTION public.workflow_run_people_v1(p_workflow_run_id UUID)
RETURNS UUID[] LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public', 'pg_temp' AS $$
  SELECT array_remove(ARRAY[
      r.started_by,
      t.steps_changed_by,
      COALESCE(t.activated_by,
        (SELECT c.changed_by FROM public.workflow_template_status_changes c WHERE c.workflow_template_id = t.id AND c.next_status = 'active' ORDER BY c.changed_at DESC, c.created_at DESC LIMIT 1),
        CASE WHEN t.steps_changed_by IS NULL THEN t.created_by END)
    ], NULL)
    FROM public.workflow_runs r JOIN public.workflow_templates t ON t.id = r.workflow_template_id
   WHERE r.id = p_workflow_run_id;
$$;

-- One place for every way to decide about a settlement: the direct functions, the queue task and a workflow step.
CREATE FUNCTION public.guard_own_settlement_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public', 'extensions', 'pg_temp' AS $$
DECLARE
  v_step UUID := public.mapping_studio_try_uuid_v1(NULLIF(current_setting('masarx.workflow_run_step_id', TRUE), ''));
  v_run UUID;
BEGIN
  IF v_step IS NULL THEN
    IF NEW.subject_id = public.signed_in_person_v1() THEN
      RAISE EXCEPTION 'settlement_own_decision: a settlement is decided by somebody else than the person it is about' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  -- In an unchanged platform workflow other people count and approve before this step, whoever moves the run on.
  SELECT s.workflow_run_id INTO v_run FROM public.workflow_run_steps s WHERE s.id = v_step;
  IF NEW.subject_id = ANY (public.workflow_run_people_v1(v_run))
     AND NOT public.workflow_steps_unchanged_v1((SELECT jsonb_agg(jsonb_build_object('handler_key', s.handler_key, 'metadata', s.metadata)) FROM public.workflow_run_steps s WHERE s.workflow_run_id = v_run)) THEN
    RAISE EXCEPTION 'settlement_own_decision: this workflow was started or changed by the person the settlement is about' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER trg_guard_own_settlement_v1 BEFORE UPDATE OF status ON public.settlement_batches
  FOR EACH ROW WHEN (NEW.status IS DISTINCT FROM OLD.status AND NEW.status IN ('approved', 'canceled', 'posted') AND NEW.subject_id IS NOT NULL)
  EXECUTE FUNCTION public.guard_own_settlement_v1();

-- Whether a person may put this step into a workflow: the direct permission, a step that is open at the own level, or the
-- step of a platform workflow that a binding copies.
CREATE FUNCTION public.workflow_step_edit_refusal_v1(p_handler_key TEXT, p_metadata JSONB)
RETURNS TEXT LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public', 'extensions', 'pg_temp' AS $$
  SELECT CASE
    WHEN r.handler_key IS NOT NULL AND (r.own_level OR (COALESCE(public.current_user_scope_type() = 'tenant', FALSE) AND (r.permission IS NULL OR public.user_has_capability_v1(r.permission)))
      OR (r.own_permission IS NOT NULL AND public.user_has_capability_v1(r.own_permission))
      OR (r.shared_only AND public.workflow_steps_unchanged_v1(jsonb_build_array(jsonb_build_object('handler_key', p_handler_key, 'metadata', p_metadata))))) THEN NULL
    WHEN r.handler_key IS NULL AND COALESCE(public.current_user_scope_type() = 'tenant', FALSE) AND public.user_has_capability_v1('system.write') THEN NULL
    WHEN COALESCE(public.current_user_scope_type() = 'tenant', FALSE) THEN format('Capability denied: %s for the step %s', COALESCE(r.permission, 'system.write'), p_handler_key)
    ELSE format('workflow_step_not_allowed: a client or sender cannot use the step %s', p_handler_key)
  END
  FROM (SELECT 1) one LEFT JOIN public.workflow_step_rights_v1() r ON r.handler_key = p_handler_key;
$$;

-- The guard on the steps now also asks for the permission of the step, on every way into the table. A step that is only
-- switched off or removed needs none.
CREATE OR REPLACE FUNCTION public.guard_active_workflow_steps_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public', 'extensions', 'pg_temp' AS $$
DECLARE
  v_refusal TEXT;
BEGIN
  IF public.signed_in_person_v1() IS NULL OR public.request_role_is_service_v1() THEN
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END IF;

  IF NOT public.is_platform_user() THEN
    IF EXISTS (SELECT 1 FROM public.workflow_templates t
                WHERE t.id IN (CASE WHEN TG_OP <> 'INSERT' THEN OLD.workflow_template_id END, CASE WHEN TG_OP <> 'DELETE' THEN NEW.workflow_template_id END)
                  AND t.status = 'active' AND NOT (TG_OP = 'INSERT' AND t.created_at = now()))
       AND NOT (COALESCE(public.current_user_scope_type() = 'tenant', FALSE) AND public.user_has_capability_v1('system.write')) THEN
      RAISE EXCEPTION 'Capability denied: system.write to change the steps of an active workflow' USING ERRCODE = '42501';
    END IF;
    IF TG_OP <> 'DELETE' AND NEW.enabled IS NOT FALSE THEN
      v_refusal := public.workflow_step_edit_refusal_v1(NEW.handler_key, NEW.metadata);
      IF v_refusal IS NOT NULL THEN
        RAISE EXCEPTION '%', v_refusal USING ERRCODE = '42501';
      END IF;
    END IF;
  END IF;

  UPDATE public.workflow_templates SET steps_changed_by = public.signed_in_person_v1()
   WHERE id = CASE WHEN TG_OP = 'DELETE' THEN OLD.workflow_template_id ELSE NEW.workflow_template_id END AND steps_changed_by IS DISTINCT FROM public.signed_in_person_v1();
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END;
$$;

-- The guard on schedules and follow-ups, with the same answer to who is signed in.
CREATE OR REPLACE FUNCTION public.guard_workflow_start_rule_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public', 'extensions', 'pg_temp' AS $$
DECLARE
  v_column TEXT := TG_ARGV[0];
  v_refusal TEXT;
BEGIN
  IF public.signed_in_person_v1() IS NULL OR NEW.enabled IS FALSE THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF OLD.enabled IS NOT FALSE AND to_jsonb(OLD)->>v_column IS NOT DISTINCT FROM to_jsonb(NEW)->>v_column
       AND (OLD.context_patch, OLD.scope_type, OLD.scope_id) IS NOT DISTINCT FROM (NEW.context_patch, NEW.scope_type, NEW.scope_id) THEN
      RETURN NEW;
    END IF;
  END IF;
  PERFORM public.assert_workflow_start_right_v1((to_jsonb(NEW)->>v_column)::uuid, TG_TABLE_NAME);
  IF NEW.scope_type IN ('client', 'sender') THEN
    v_refusal := public.workflow_own_input_refusal_v1(NEW.context_patch,
      CASE NEW.scope_type WHEN 'client' THEN NEW.scope_id ELSE (SELECT s.client_id FROM public.senders s WHERE s.id = NEW.scope_id) END,
      CASE NEW.scope_type WHEN 'sender' THEN NEW.scope_id END);
    IF v_refusal IS NOT NULL THEN
      RAISE EXCEPTION '%', v_refusal USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

-- Activating a workflow answers for all its steps.
CREATE FUNCTION public.guard_workflow_activation_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public', 'extensions', 'pg_temp' AS $$
DECLARE
  v_refusal TEXT;
BEGIN
  IF public.signed_in_person_v1() IS NULL OR public.request_role_is_service_v1() THEN
    RETURN NEW;
  END IF;
  NEW.activated_by := public.signed_in_person_v1();
  IF public.is_platform_user() THEN
    RETURN NEW;
  END IF;
  SELECT public.workflow_step_edit_refusal_v1(s.handler_key, s.metadata) INTO v_refusal
    FROM public.workflow_template_steps s
   WHERE s.workflow_template_id = NEW.id AND s.enabled IS NOT FALSE AND public.workflow_step_edit_refusal_v1(s.handler_key, s.metadata) IS NOT NULL
   ORDER BY s.sequence_order LIMIT 1;
  IF v_refusal IS NOT NULL THEN
    RAISE EXCEPTION '%', v_refusal USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER trg_guard_workflow_activation_v1 BEFORE UPDATE OF status ON public.workflow_templates
  FOR EACH ROW WHEN (NEW.status = 'active' AND OLD.status IS DISTINCT FROM 'active') EXECUTE FUNCTION public.guard_workflow_activation_v1();

REVOKE ALL ON FUNCTION public.signed_in_person_v1(), public.workflow_runs_record_starter_v1(), public.workflow_run_people_v1(UUID), public.guard_own_settlement_v1(), public.workflow_step_edit_refusal_v1(TEXT, JSONB), public.guard_workflow_activation_v1() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.signed_in_person_v1(), public.workflow_run_people_v1(UUID), public.workflow_step_edit_refusal_v1(TEXT, JSONB) TO service_role;
GRANT EXECUTE ON FUNCTION public.workflow_runs_record_starter_v1(), public.guard_workflow_activation_v1() TO ui_rpc_executor;

-- The sealed list of what ui_rpc_executor may do names the trigger functions granted above.
DO $receipt$
DECLARE
  v_seal text := obj_description('public.marketplace_review_readback_state_v1'::regclass, 'pg_class');
  v_digest text;
  v_before jsonb;
  v_after jsonb;
  v_added jsonb;
BEGIN
  LOCK TABLE public.marketplace_review_readback_state_v1 IN EXCLUSIVE MODE;
  SELECT encode(sha256(convert_to(jsonb_object_agg(key, value ORDER BY key)::text, 'UTF8')), 'hex')
    INTO v_digest FROM public.marketplace_review_readback_state_v1;
  IF v_digest IS NULL OR v_seal IS DISTINCT FROM 'marketplace_review_readback_state_v1:sha256:' || v_digest THEN
    RAISE EXCEPTION 'Privilege receipt integrity mismatch';
  END IF;
  SELECT value INTO STRICT v_before FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_before';
  SELECT value INTO STRICT v_after FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_after';
  SELECT jsonb_agg(jsonb_build_object('object_kind', 'function', 'object_id', signature::regprocedure::oid,
      'privilege', 'EXECUTE', 'column_name', NULL) ORDER BY signature::regprocedure::oid)
    INTO v_added
    FROM unnest(ARRAY['public.workflow_runs_record_starter_v1()', 'public.guard_workflow_activation_v1()']) signature;

  INSERT INTO public.marketplace_review_readback_state_v1(key, value)
  VALUES ('workflow_decision_people_v1', jsonb_build_object('predecessor_seal', v_seal,
    'plan_before', v_before, 'plan_after', v_after, 'added', v_added));
  UPDATE public.marketplace_review_readback_state_v1 SET value = (
    SELECT jsonb_agg(entry ORDER BY entry->>'object_kind', (entry->>'object_id')::oid,
      entry->>'privilege', entry->>'column_name')
    FROM jsonb_array_elements(value || v_added) entry
  ) WHERE key IN ('plan_before', 'plan_after');

  IF (SELECT jsonb_agg(to_jsonb(p) ORDER BY object_kind, object_id, privilege, column_name)
        FROM public.ui_rpc_executor_privilege_plan_v1() p)
     IS DISTINCT FROM (SELECT value FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_after') THEN
    RAISE EXCEPTION 'Unexpected privilege change for the people behind a workflow';
  END IF;

  SELECT encode(sha256(convert_to(jsonb_object_agg(key, value ORDER BY key)::text, 'UTF8')), 'hex')
    INTO v_digest FROM public.marketplace_review_readback_state_v1;
  EXECUTE format('COMMENT ON TABLE public.marketplace_review_readback_state_v1 IS %L',
    'marketplace_review_readback_state_v1:sha256:' || v_digest);
END;
$receipt$;

COMMIT;
