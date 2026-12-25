-- Record every change of a shipment's recipient.
--
-- shipment_set_recipient_v1 writes a shipment action and ends the previous recipient's tracking sessions.
-- The resource editor (ui_update_resource_v1) and imports can change shipments.recipient_id too, and left
-- neither. This trigger covers those paths and stays silent when the action is already there.
--
-- It runs at the end of the transaction, after shipment_set_recipient_v1 has written its own action.
--
-- Effective grants: none on the trigger function for PUBLIC, anon or authenticated. ui_rpc_executor gets EXECUTE,
-- as on every trigger of a table that ui_update_resource_v1 writes, and its sealed plan receipt gains that entry.
BEGIN;
SET LOCAL lock_timeout = '30s';
SET LOCAL search_path TO public, extensions, pg_temp;

CREATE TEMP TABLE executor_plan_before ON COMMIT DROP AS
SELECT to_jsonb(p) AS entry FROM public.ui_rpc_executor_privilege_plan_v1() AS p;

CREATE OR REPLACE FUNCTION public.shipment_recipient_change_history_v1()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, workflow_handlers, extensions, pg_temp
AS $function$
DECLARE
  v_action_id UUID;
BEGIN
  IF EXISTS (
    SELECT 1
      FROM public.shipment_actions sa
     WHERE sa.shipment_id = NEW.id
       AND sa.client_id = NEW.client_id
       AND sa.action_type = 'recipient_update'
       AND sa.created_at >= transaction_timestamp()
       AND sa.action_data->>'recipient_id' IS NOT DISTINCT FROM NEW.recipient_id::text
       AND sa.action_data->>'previous_recipient_id' IS NOT DISTINCT FROM OLD.recipient_id::text
  ) THEN
    RETURN NULL;
  END IF;

  -- Open tracking links were verified with the previous recipient's phone.
  UPDATE public.tracking_sessions ts
     SET status = 'revoked',
         revoked_at = workflow_now()
   WHERE ts.shipment_id = NEW.id
     AND ts.client_id = NEW.client_id
     AND ts.organization_id = NEW.organization_id
     AND ts.status = 'active'
     AND ts.recipient_id IS DISTINCT FROM NEW.recipient_id;

  -- The insert trigger emits shipment_action.recipient_update.
  v_action_id := workflow_handlers.record_shipment_action_v1(
    p_shipment_id := NEW.id,
    p_action_type := 'recipient_update',
    p_action_category := 'administrative',
    p_action_data := jsonb_strip_nulls(jsonb_build_object(
      'previous_recipient_id', OLD.recipient_id,
      'recipient_id', NEW.recipient_id,
      'recipient_created', FALSE,
      'changed', TRUE,
      'actor_user_id', auth.uid(),
      'surface', 'direct_edit'
    )),
    p_performed_by_system := 'public.shipment_recipient_change_history_v1'
  );
  UPDATE public.shipment_actions sa
     SET performed_by_user_id = auth.uid()
   WHERE sa.id = v_action_id
     AND auth.uid() IS NOT NULL;
  RETURN NULL;
END;
$function$;

COMMENT ON FUNCTION public.shipment_recipient_change_history_v1()
  IS 'Trigger: records a recipient_update shipment action and ends old tracking sessions when shipments.recipient_id changes outside shipment_set_recipient_v1.';

REVOKE ALL ON FUNCTION public.shipment_recipient_change_history_v1() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.shipment_recipient_change_history_v1() TO ui_rpc_executor;

DROP TRIGGER IF EXISTS trg_shipments_recipient_change_history_v1 ON public.shipments;
CREATE CONSTRAINT TRIGGER trg_shipments_recipient_change_history_v1
  AFTER UPDATE OF recipient_id ON public.shipments
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  WHEN (OLD.recipient_id IS DISTINCT FROM NEW.recipient_id)
  EXECUTE FUNCTION public.shipment_recipient_change_history_v1();

-- Extend the sealed executor receipt with only this trigger function.
DO $receipt$
DECLARE
  prior_seal text;
  prior_before jsonb;
  prior_after jsonb;
  added jsonb := jsonb_build_array(jsonb_build_object(
    'object_kind', 'function', 'object_id', 'public.shipment_recipient_change_history_v1()'::regprocedure::oid,
    'privilege', 'EXECUTE', 'column_name', NULL));
  plan_delta jsonb;
  digest text;
BEGIN
  LOCK TABLE public.marketplace_review_readback_state_v1 IN EXCLUSIVE MODE;
  prior_seal := obj_description('public.marketplace_review_readback_state_v1'::regclass, 'pg_class');
  SELECT encode(pg_catalog.sha256(convert_to(jsonb_object_agg(key, value ORDER BY key)::text, 'UTF8')), 'hex')
    INTO digest FROM public.marketplace_review_readback_state_v1;
  IF prior_seal IS DISTINCT FROM 'marketplace_review_readback_state_v1:sha256:' || digest THEN
    RAISE EXCEPTION 'Executor plan receipt integrity mismatch';
  END IF;

  SELECT jsonb_agg(entry) INTO plan_delta FROM (
    SELECT to_jsonb(p) AS entry FROM public.ui_rpc_executor_privilege_plan_v1() AS p
    EXCEPT SELECT entry FROM executor_plan_before
  ) delta;
  IF plan_delta IS DISTINCT FROM added OR EXISTS (
    SELECT entry FROM executor_plan_before
    EXCEPT SELECT to_jsonb(p) FROM public.ui_rpc_executor_privilege_plan_v1() AS p
  ) THEN
    RAISE EXCEPTION 'Unexpected executor plan delta for shipment recipient history';
  END IF;

  SELECT value INTO STRICT prior_before FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_before';
  SELECT value INTO STRICT prior_after FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_after';
  INSERT INTO public.marketplace_review_readback_state_v1(key, value) VALUES (
    'shipment_recipient_change_history_extension_v1',
    jsonb_build_object('predecessor_seal', prior_seal, 'plan_before', prior_before, 'plan_after', prior_after, 'added', added)
  );
  UPDATE public.marketplace_review_readback_state_v1 SET value = (
    SELECT jsonb_agg(entry ORDER BY entry->>'object_kind', (entry->>'object_id')::oid,
      entry->>'privilege', entry->>'column_name')
    FROM jsonb_array_elements(value || added) AS plan(entry)
  ) WHERE key IN ('plan_before', 'plan_after');
  SELECT encode(pg_catalog.sha256(convert_to(jsonb_object_agg(key, value ORDER BY key)::text, 'UTF8')), 'hex')
    INTO digest FROM public.marketplace_review_readback_state_v1;
  EXECUTE format('COMMENT ON TABLE public.marketplace_review_readback_state_v1 IS %L',
    'marketplace_review_readback_state_v1:sha256:' || digest);
END;
$receipt$;

COMMIT;
