-- Keep settlement decisions tied to an immutable person and complete, current evidence.
BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE OR REPLACE FUNCTION public.guard_driver_profile_settlement_identity_v1()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
BEGIN
  IF (TG_OP = 'DELETE' OR (TG_OP = 'UPDATE' AND NEW.user_id IS DISTINCT FROM OLD.user_id))
     AND EXISTS (
       SELECT 1
         FROM public.settlement_batches b
        WHERE b.organization_id = OLD.organization_id
          AND b.subject_id = OLD.id
          AND lower(COALESCE(b.subject_type, '')) = 'driver'
     )
  THEN
    RAISE EXCEPTION 'driver_profile_settlement_identity_locked: driver profile identity is referenced by a settlement'
      USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.guard_driver_profile_settlement_identity_v1() FROM PUBLIC, anon, authenticated, service_role;
DROP TRIGGER IF EXISTS trg_guard_driver_profile_settlement_identity_v1 ON public.driver_profiles;
CREATE TRIGGER trg_guard_driver_profile_settlement_identity_v1
  BEFORE UPDATE OF user_id OR DELETE ON public.driver_profiles
  FOR EACH ROW
  EXECUTE FUNCTION public.guard_driver_profile_settlement_identity_v1();

CREATE OR REPLACE FUNCTION public.guard_settlement_batch_shape_v1()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
BEGIN
  IF lower(COALESCE(NEW.scope_type, '')) = 'driver_shift'
     AND (lower(COALESCE(NEW.subject_type, '')) NOT IN ('driver', 'user') OR NEW.subject_id IS NULL)
  THEN
    RAISE EXCEPTION 'settlement_batch_driver_subject_required: driver-shift settlements require a person subject'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.guard_settlement_batch_shape_v1() FROM PUBLIC, anon, authenticated, service_role;
DROP TRIGGER IF EXISTS trg_guard_settlement_batch_shape_v1 ON public.settlement_batches;
CREATE TRIGGER trg_guard_settlement_batch_shape_v1
  BEFORE INSERT OR UPDATE OF scope_type, subject_type, subject_id ON public.settlement_batches
  FOR EACH ROW
  EXECUTE FUNCTION public.guard_settlement_batch_shape_v1();

CREATE OR REPLACE FUNCTION public.guard_settlement_batch_amount_metadata_v1()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
BEGIN
  IF (
       OLD.metadata->'expected_amount' IS DISTINCT FROM NEW.metadata->'expected_amount'
       OR OLD.metadata->'collected_amount' IS DISTINCT FROM NEW.metadata->'collected_amount'
       OR OLD.metadata->'variance_amount' IS DISTINCT FROM NEW.metadata->'variance_amount'
       OR OLD.metadata->'payment_collection_summary' IS DISTINCT FROM NEW.metadata->'payment_collection_summary'
     ) AND (
       OLD.status IS DISTINCT FROM 'open'
       OR EXISTS (
         SELECT 1
           FROM public.tasks t
           JOIN public.task_events e ON e.task_id = t.id
          WHERE t.resource_type = 'settlement_batch'
            AND t.resource_id = OLD.id
            AND t.organization_id = OLD.organization_id
            AND t.task_type_key IN ('cod_cashier_count', 'bank_deposit_bank_match')
            AND t.status = 'completed'
            AND e.event_type = 'status_changed'
            AND e.to_status = 'completed'
       )
     )
  THEN
    RAISE EXCEPTION 'settlement_batch_amount_locked: settlement amounts cannot be rewritten after lock or count evidence'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.guard_settlement_batch_amount_metadata_v1() FROM PUBLIC, anon, authenticated, service_role;
DROP TRIGGER IF EXISTS trg_guard_settlement_batch_amount_metadata_v1 ON public.settlement_batches;
CREATE TRIGGER trg_guard_settlement_batch_amount_metadata_v1
  BEFORE UPDATE OF metadata ON public.settlement_batches
  FOR EACH ROW
  EXECUTE FUNCTION public.guard_settlement_batch_amount_metadata_v1();

CREATE OR REPLACE FUNCTION public.guard_settlement_batch_finance_event_v1()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_batch public.settlement_batches%ROWTYPE;
  v_event public.finance_events%ROWTYPE;
BEGIN
  SELECT * INTO v_batch
    FROM public.settlement_batches b
   WHERE b.id = NEW.settlement_batch_id
     AND b.organization_id = NEW.organization_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'settlement_batch_finance_event_batch_missing' USING ERRCODE = '23503';
  END IF;

  SELECT * INTO v_event
    FROM public.finance_events fe
   WHERE fe.id = NEW.finance_event_id
     AND fe.organization_id = NEW.organization_id
     AND fe.occurred_at = NEW.finance_occurred_at;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'settlement_batch_finance_event_finance_event_missing' USING ERRCODE = '23503';
  END IF;

  IF EXISTS (
    SELECT 1
      FROM public.settlement_batch_finance_events prior
      JOIN public.settlement_batches prior_batch
        ON prior_batch.id = prior.settlement_batch_id
       AND prior_batch.organization_id = prior.organization_id
     WHERE prior.organization_id = NEW.organization_id
       AND prior.finance_event_id = NEW.finance_event_id
       AND prior.finance_occurred_at = NEW.finance_occurred_at
       AND prior.settlement_batch_id <> NEW.settlement_batch_id
       AND lower(COALESCE(prior_batch.status, '')) NOT IN ('canceled', 'cancelled')
  ) THEN
    RAISE EXCEPTION 'settlement_batch_finance_event_already_attached: finance event is already in an active settlement'
      USING ERRCODE = '23505';
  END IF;

  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.guard_settlement_batch_finance_event_v1() FROM PUBLIC, anon, authenticated, service_role;
DROP TRIGGER IF EXISTS trg_guard_settlement_batch_finance_event_v1 ON public.settlement_batch_finance_events;
CREATE TRIGGER trg_guard_settlement_batch_finance_event_v1
  BEFORE INSERT OR UPDATE OF settlement_batch_id, organization_id, finance_event_id, finance_occurred_at ON public.settlement_batch_finance_events
  FOR EACH ROW
  EXECUTE FUNCTION public.guard_settlement_batch_finance_event_v1();

CREATE OR REPLACE FUNCTION public.guard_settlement_subject_v1()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_step UUID := public.mapping_studio_try_uuid_v1(current_setting('masarx.workflow_run_step_id', TRUE));
  v_subject UUID[];
  v_run UUID;
  v_by_others INT;
  v_not_by_others INT;
  v_lock_at TIMESTAMPTZ;
  v_needs_fresh_evidence BOOLEAN := FALSE;
  v_has_post_lock_manager BOOLEAN := FALSE;
  v_count RECORD;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.status IS NOT DISTINCT FROM OLD.status THEN
    RETURN NEW;
  END IF;

  -- Resolve both the persisted subject and people represented by linked ledger events.
  SELECT COALESCE(array_agg(DISTINCT u.id), '{}') INTO v_subject
    FROM public.users u
   WHERE u.id = NEW.subject_id
      OR EXISTS (
        SELECT 1 FROM public.driver_profiles d
         WHERE d.id = NEW.subject_id AND d.user_id = u.id
      )
      OR EXISTS (
        SELECT 1
          FROM public.settlement_batch_finance_events sbfe
          JOIN public.finance_events fe
            ON fe.id = sbfe.finance_event_id
           AND fe.organization_id = sbfe.organization_id
           AND fe.occurred_at = sbfe.finance_occurred_at
         WHERE sbfe.settlement_batch_id = NEW.id
           AND sbfe.organization_id = NEW.organization_id
           AND (
             (lower(COALESCE(fe.account_type, '')) = 'user' AND fe.account_id = u.id)
             OR (lower(COALESCE(fe.account_type, '')) = 'driver' AND (
               fe.account_id = u.id
               OR EXISTS (SELECT 1 FROM public.driver_profiles d2 WHERE d2.id = fe.account_id AND d2.user_id = u.id)
             ))
             OR (lower(COALESCE(fe.subject_type, '')) = 'user' AND fe.subject_id = u.id)
             OR (lower(COALESCE(fe.subject_type, '')) = 'driver' AND (
               fe.subject_id = u.id
               OR EXISTS (SELECT 1 FROM public.driver_profiles d3 WHERE d3.id = fe.subject_id AND d3.user_id = u.id)
             ))
           )
      );

  IF v_subject = '{}' AND lower(COALESCE(NEW.subject_type, '')) NOT IN ('driver', 'user') THEN
    RETURN NEW;
  END IF;

  IF v_step IS NULL THEN
    IF public.signed_in_person_v1() = ANY (v_subject) THEN
      RAISE EXCEPTION 'settlement_own_decision: a settlement is decided by somebody else than the person it is about'
        USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  SELECT s.workflow_run_id INTO v_run FROM public.workflow_run_steps s WHERE s.id = v_step;

  SELECT count(*) FILTER (WHERE t.status = 'completed' AND done.by_user IS NOT NULL AND NOT done.by_user = ANY (v_subject)),
         count(*) FILTER (WHERE t.status IS DISTINCT FROM 'completed' OR done.by_user IS NULL OR done.by_user = ANY (v_subject))
    INTO v_by_others, v_not_by_others
    FROM public.tasks t
    LEFT JOIN LATERAL (
      SELECT e.actor_user_id AS by_user
        FROM public.task_events e
       WHERE e.task_id = t.id AND e.event_type = 'status_changed' AND e.to_status = 'completed'
       ORDER BY e.task_version DESC, e.created_at DESC, e.id DESC
       LIMIT 1
    ) done ON TRUE
   WHERE t.resource_type = 'settlement_batch'
     AND t.resource_id = NEW.id
     AND t.organization_id = NEW.organization_id
     AND t.task_type_key IN ('cod_cashier_count', 'cod_manager_approval', 'bank_deposit_bank_match', 'bank_deposit_manager_approval')
     AND t.metadata->>'parent_workflow_run_id' = v_run::text
     AND EXISTS (
       SELECT 1
         FROM public.workflow_run_steps s
        WHERE s.workflow_run_id = v_run
          AND s.handler_key IN ('task_enqueue', 'task_enqueue_dynamic', 'task_enqueue_many')
          AND (s.operation_result->>'task_id' = t.id::text OR s.operation_result->'task_ids' ? t.id::text)
     );

  IF v_not_by_others > 0 THEN
    RAISE EXCEPTION 'settlement_needs_other_person: a count, match or approval in this run was not completed by somebody else than the person the settlement is about'
      USING ERRCODE = '42501';
  ELSIF v_by_others = 0 THEN
    RAISE EXCEPTION 'settlement_needs_other_person: nobody else than the person the settlement is about has counted, matched or approved it in this run'
      USING ERRCODE = '42501';
  END IF;

  SELECT max(e.created_at) INTO v_lock_at
    FROM public.settlement_events e
   WHERE e.settlement_batch_id = NEW.id
     AND e.organization_id = NEW.organization_id
     AND e.to_status = 'locked';

  FOR v_count IN
    SELECT t.id, t.task_type_key, done.created_at AS completed_at, done.payload
      FROM public.tasks t
      JOIN LATERAL (
        SELECT e.created_at, e.payload, e.actor_user_id
          FROM public.task_events e
         WHERE e.task_id = t.id AND e.event_type = 'status_changed' AND e.to_status = 'completed'
         ORDER BY e.task_version DESC, e.created_at DESC, e.id DESC
         LIMIT 1
      ) done ON TRUE
     WHERE t.resource_type = 'settlement_batch'
       AND t.resource_id = NEW.id
       AND t.organization_id = NEW.organization_id
       AND t.task_type_key IN ('cod_cashier_count', 'bank_deposit_bank_match')
       AND t.status = 'completed'
       AND t.metadata->>'parent_workflow_run_id' = v_run::text
       AND EXISTS (
         SELECT 1 FROM public.workflow_run_steps s
          WHERE s.workflow_run_id = v_run
            AND s.handler_key IN ('task_enqueue', 'task_enqueue_dynamic', 'task_enqueue_many')
            AND (s.operation_result->>'task_id' = t.id::text OR s.operation_result->'task_ids' ? t.id::text)
       )
  LOOP
    IF v_lock_at IS NOT NULL AND v_count.completed_at < v_lock_at
       AND EXISTS (
         SELECT 1
           FROM public.settlement_batch_finance_events sbfe
           JOIN public.finance_events fe
             ON fe.id = sbfe.finance_event_id
            AND fe.organization_id = sbfe.organization_id
            AND fe.occurred_at = sbfe.finance_occurred_at
          WHERE sbfe.settlement_batch_id = NEW.id
            AND fe.event_type <> 'cod_handover'
            AND sbfe.created_at > v_count.completed_at
       )
    THEN
      v_needs_fresh_evidence := TRUE;
    END IF;
  END LOOP;

  IF v_needs_fresh_evidence AND v_lock_at IS NOT NULL THEN
    SELECT EXISTS (
      SELECT 1
        FROM public.tasks t
        JOIN LATERAL (
          SELECT e.created_at, e.actor_user_id
            FROM public.task_events e
           WHERE e.task_id = t.id AND e.event_type = 'status_changed' AND e.to_status = 'completed'
           ORDER BY e.task_version DESC, e.created_at DESC, e.id DESC
           LIMIT 1
        ) done ON TRUE
       WHERE t.resource_type = 'settlement_batch'
         AND t.resource_id = NEW.id
         AND t.organization_id = NEW.organization_id
         AND t.status = 'completed'
         AND t.task_type_key IN ('cod_manager_approval', 'bank_deposit_manager_approval')
         AND t.metadata->>'parent_workflow_run_id' = v_run::text
         AND done.created_at >= v_lock_at
         AND done.actor_user_id IS NOT NULL
         AND NOT done.actor_user_id = ANY (v_subject)
    ) INTO v_has_post_lock_manager;
    IF NOT v_has_post_lock_manager THEN
      RAISE EXCEPTION 'settlement_needs_other_person: changed settlement amounts require a post-lock manager decision'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.guard_settlement_subject_v1() FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION public.guard_settlement_subject_v1() IS
  'Refuses settlement decisions by the person represented by the subject or linked ledger events, and requires complete current workflow evidence.';

DROP TRIGGER IF EXISTS trg_guard_settlement_subject_v1 ON public.settlement_batches;
CREATE TRIGGER trg_guard_settlement_subject_v1
  BEFORE INSERT OR UPDATE OF status ON public.settlement_batches
  FOR EACH ROW
  WHEN (NEW.status IN ('approved', 'canceled', 'posted'))
  EXECUTE FUNCTION public.guard_settlement_subject_v1();

-- Align task completion decisions with settlement subject resolution and keep terminal evidence terminal.
CREATE OR REPLACE FUNCTION public.guard_task_decision_v1()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_right TEXT := COALESCE(public.task_decision_right_v1(OLD.task_type_key), public.task_decision_right_v1(NEW.task_type_key));
  v_settlement BOOLEAN := lower(COALESCE(NEW.resource_type, '')) = 'settlement_batch';
  v_person UUID := public.signed_in_person_v1();
BEGIN
  IF v_settlement
     AND lower(NEW.status) IN ('open', 'pending', 'assigned', 'in_progress', 'awaiting_input', 'snoozed', 'escalated')
     AND lower(COALESCE(OLD.status, '')) IN ('completed', 'canceled', 'cancelled', 'rejected')
     AND NEW.task_type_key IN ('cod_cashier_count', 'cod_manager_approval', 'bank_deposit_bank_match', 'bank_deposit_manager_approval')
  THEN
    RAISE EXCEPTION 'task_decision_lifecycle: terminal settlement evidence cannot be reopened'
      USING ERRCODE = '42501';
  END IF;

  IF (v_right IS NULL AND COALESCE(OLD.task_type_key, '') <> 'cod_cashier_count' AND COALESCE(NEW.task_type_key, '') <> 'cod_cashier_count')
     OR lower(NEW.status) IN ('open', 'pending', 'assigned', 'in_progress', 'awaiting_input', 'snoozed', 'escalated') THEN
    RETURN NEW;
  END IF;

  IF NEW.task_type_key = 'geocoding_manual_review' AND EXISTS (
    SELECT 1 FROM public.manual_review_tasks m
     WHERE m.id = public.mapping_studio_try_uuid_v1(NEW.metadata->>'manual_review_task_id')
       AND m.organization_id = NEW.organization_id AND m.status NOT IN ('pending', 'assigned', 'escalated')
  ) THEN
    RETURN NEW;
  END IF;

  IF v_settlement AND lower(NEW.status) IN ('canceled', 'cancelled') AND EXISTS (
    SELECT 1 FROM public.settlement_batches b
     WHERE b.id = NEW.resource_id AND b.organization_id = NEW.organization_id AND b.status NOT IN ('open', 'locked')
  ) THEN
    RETURN NEW;
  END IF;

  IF NEW.task_type_key = 'dispatch_reschedule_pickup' AND lower(NEW.status) = 'completed'
     AND current_setting('app.pickup_reschedule_task_id', TRUE) = NEW.id::text THEN
    RETURN NEW;
  END IF;

  IF v_person IS NULL THEN
    IF (lower(NEW.status) IN ('canceled', 'cancelled') AND NEW.task_type_key <> 'geocoding_manual_review')
       OR (NEW.task_type_key IN ('dispatch_reattempt_delivery', 'dispatch_reschedule_delivery', 'dispatch_rto_pickup')
           AND lower(NEW.status) = 'completed' AND current_setting('app.dispatch_followup_task_id', TRUE) = NEW.id::text) THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'task % needs a person who decides', NEW.task_type_key USING ERRCODE = '42501';
  END IF;

  IF v_settlement AND EXISTS (
    SELECT 1
      FROM public.settlement_batches b
     WHERE b.id = NEW.resource_id
       AND b.organization_id = NEW.organization_id
       AND (
         b.subject_id = v_person
         OR (lower(COALESCE(b.subject_type, '')) = 'driver' AND EXISTS (
           SELECT 1 FROM public.driver_profiles dp WHERE dp.id = b.subject_id AND dp.user_id = v_person
         ))
       )
  ) THEN
    RAISE EXCEPTION 'task % cannot be decided by the person it is about', NEW.task_type_key USING ERRCODE = '42501';
  END IF;

  IF v_right IS NOT NULL AND NOT (
    COALESCE(public.current_user_scope_type() IN ('tenant', 'platform'), FALSE) AND (
      public.user_has_capability_v1(v_right)
      OR (v_right = 'shipments.write' AND NOT public.request_role_is_service_v1()
          AND public.user_has_permission_v1(v_right, NEW.organization_id))
    )
  ) THEN
    RAISE EXCEPTION 'task % requires % capability', NEW.task_type_key, v_right USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.guard_task_decision_v1() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.guard_task_decision_v1() TO service_role;

COMMIT;
