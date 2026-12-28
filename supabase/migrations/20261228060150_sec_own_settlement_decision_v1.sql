-- Nobody approves, rejects or posts a settlement about themselves, on any way.
--
-- The check sits on the status of the settlement, so it covers every function that decides one:
--   * A person who decides directly must not be the person the settlement is about.
--   * A workflow step may decide a settlement about a person only when somebody else has worked on it: in the same run, a
--     completed count, bank match or approval task for exactly this settlement. If the run has several of them, every one
--     must be completed by somebody else. Who started, built, changed, scheduled or activated the workflow does not matter.
--   * A settlement about a client, a company or a branch is decided as before.
--
-- The proof is the last completion in task_events. Only transition_task_v1() records a person there, and it takes the
-- signed-in one. The task must come from a task step of the run, not only name the run: anybody who may create a task
-- chooses its metadata.
--
-- A refused run ends with the reason, and the settlement waits as it was. Somebody else can then decide it directly.
BEGIN;
SET LOCAL lock_timeout = '10s';

-- An earlier form of this check asked who was behind the run. This one takes its place.
DROP TRIGGER IF EXISTS trg_guard_own_settlement_v1 ON public.settlement_batches;
DROP FUNCTION IF EXISTS public.guard_own_settlement_v1();

CREATE FUNCTION public.guard_settlement_subject_v1()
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
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.status IS NOT DISTINCT FROM OLD.status THEN
    RETURN NEW;
  END IF;

  -- The records tell whether the subject is a person, whatever subject_type says. A driver may be named by the profile.
  SELECT COALESCE(array_agg(u.id), '{}') INTO v_subject
    FROM public.users u
   WHERE u.id = NEW.subject_id
      OR u.id IN (SELECT d.user_id FROM public.driver_profiles d WHERE d.id = NEW.subject_id);
  IF v_subject = '{}' AND COALESCE(lower(NEW.subject_type), '') NOT IN ('driver', 'user') THEN
    RETURN NEW;
  END IF;

  IF v_step IS NULL THEN
    -- Not auth.uid(): an Edge Function signs in with a name instead of a user id, and it is no person.
    IF public.mapping_studio_try_uuid_v1(COALESCE(
         NULLIF(current_setting('request.jwt.claim.sub', TRUE), ''),
         NULLIF(current_setting('request.jwt.claims', TRUE), '')::jsonb->>'sub'
       )) = ANY (v_subject) THEN
      RAISE EXCEPTION 'settlement_own_decision: a settlement is decided by somebody else than the person it is about'
        USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  SELECT s.workflow_run_id INTO v_run FROM public.workflow_run_steps s WHERE s.id = v_step;

  SELECT count(*) FILTER (WHERE done.by_user IS NOT NULL AND NOT done.by_user = ANY (v_subject)),
         count(*) FILTER (WHERE done.by_user IS NULL OR done.by_user = ANY (v_subject))
    INTO v_by_others, v_not_by_others
    FROM public.tasks t
    LEFT JOIN LATERAL (
      SELECT e.actor_user_id AS by_user
        FROM public.task_events e
       WHERE e.task_id = t.id AND e.event_type = 'status_changed' AND e.to_status = 'completed'
       ORDER BY e.task_version DESC
       LIMIT 1
    ) done ON TRUE
   WHERE t.resource_type = 'settlement_batch'
     AND t.resource_id = NEW.id
     AND t.organization_id = NEW.organization_id
     AND t.status = 'completed'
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
  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.guard_settlement_subject_v1() FROM PUBLIC, anon, authenticated, service_role;

COMMENT ON FUNCTION public.guard_settlement_subject_v1() IS
  'Refuses to approve, reject or post a settlement by the person it is about, and by a workflow run in which nobody else counted, matched or approved it.';

CREATE TRIGGER trg_guard_settlement_subject_v1
  BEFORE INSERT OR UPDATE OF status ON public.settlement_batches
  FOR EACH ROW
  WHEN (NEW.status IN ('approved', 'canceled', 'posted') AND NEW.subject_id IS NOT NULL)
  EXECUTE FUNCTION public.guard_settlement_subject_v1();

COMMIT;
