-- Finishing a task that decides something needs the permission of the decision.
--
-- Everybody who works on tasks can finish one: that asks only for tasks.complete. For most tasks this is right, because
-- the task records work that was done. A few tasks decide instead: the workflow that waits for them approves a
-- settlement, moves money or closes a stock difference. guard_task_decision_v1() asks for these tasks what the direct
-- decision asks for, whichever way the task is finished, rejected or canceled.
--
-- task_decision_right_v1() lists them. The list is code and not a setting, because an organization can override the
-- catalog of task types, and the people it limits could then change it. A test fails when a shipped workflow waits for a
-- task and then changes money, settings or stock without an entry here or a stated reason.
--
-- Nobody decides about their own cash: the person a settlement is about does not count it and does not approve it.
--
-- Open tasks and waiting settlements are not touched. They go on as soon as somebody with the permission decides.
-- Settings and access changes have their own check in settings_approval_operator_task_resolve_v1.
BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE FUNCTION public.task_decision_right_v1(p_task_type_key TEXT)
RETURNS TEXT
LANGUAGE sql
IMMUTABLE
SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
  SELECT CASE p_task_type_key
    WHEN 'cod_manager_approval' THEN 'settlements.write'
    WHEN 'bank_deposit_manager_approval' THEN 'settlements.write'
    WHEN 'bank_deposit_bank_match' THEN 'finance.write'
    WHEN 'warehouse_supervisor_approval' THEN 'warehouse.write'
    WHEN 'warehouse_scan_supervisor_approval' THEN 'warehouse.write'
    WHEN 'geocoding_manual_review' THEN 'manual_review.resolve'
  END;
$function$;

CREATE FUNCTION public.guard_task_decision_v1()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_right TEXT := COALESCE(public.task_decision_right_v1(OLD.task_type_key), public.task_decision_right_v1(NEW.task_type_key));
  v_person UUID := auth.uid();
BEGIN
  IF (v_right IS NULL AND NEW.task_type_key <> 'cod_cashier_count')
     OR lower(NEW.status) NOT IN ('completed', 'approved', 'rejected', 'canceled', 'cancelled') THEN
    RETURN NEW;
  END IF;

  -- A review that was decided on its own page takes its task along.
  IF NEW.task_type_key = 'geocoding_manual_review' AND EXISTS (
    SELECT 1 FROM public.manual_review_tasks m
     WHERE m.id = public.mapping_studio_try_uuid_v1(NEW.metadata->>'manual_review_task_id')
       AND m.organization_id = NEW.organization_id AND m.status NOT IN ('pending', 'assigned', 'escalated')
  ) THEN
    RETURN NEW;
  END IF;

  -- A settlement that was decided directly leaves an open approval task behind, which is then canceled.
  IF NEW.resource_type = 'settlement_batch' AND lower(NEW.status) IN ('canceled', 'cancelled') AND EXISTS (
    SELECT 1 FROM public.settlement_batches b
     WHERE b.id = NEW.resource_id AND b.organization_id = NEW.organization_id AND b.status NOT IN ('open', 'locked')
  ) THEN
    RETURN NEW;
  END IF;

  IF v_person IS NULL THEN
    -- A job can close such a task, but not decide in favor where money or stock depends on it.
    IF v_right IS NOT NULL AND NEW.task_type_key <> 'geocoding_manual_review' AND lower(NEW.status) IN ('completed', 'approved') THEN
      RAISE EXCEPTION 'task % needs a person who decides', NEW.task_type_key USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.resource_type = 'settlement_batch' AND EXISTS (
    SELECT 1 FROM public.settlement_batches b
     WHERE b.id = NEW.resource_id AND b.organization_id = NEW.organization_id AND b.subject_id = v_person
  ) THEN
    RAISE EXCEPTION 'task % cannot be decided by the person it is about', NEW.task_type_key USING ERRCODE = '42501';
  END IF;

  IF v_right IS NOT NULL AND NOT (
    COALESCE(public.current_user_scope_type() IN ('tenant', 'platform'), FALSE) AND public.user_has_capability_v1(v_right)
  ) THEN
    RAISE EXCEPTION 'task % requires % capability', NEW.task_type_key, v_right USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.task_decision_right_v1(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.task_decision_right_v1(TEXT) TO service_role;
REVOKE ALL ON FUNCTION public.guard_task_decision_v1() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.guard_task_decision_v1() TO service_role;

CREATE TRIGGER trg_guard_task_decision_v1
  BEFORE UPDATE OF status ON public.tasks
  FOR EACH ROW WHEN (NEW.status IS DISTINCT FROM OLD.status)
  EXECUTE FUNCTION public.guard_task_decision_v1();

COMMIT;
