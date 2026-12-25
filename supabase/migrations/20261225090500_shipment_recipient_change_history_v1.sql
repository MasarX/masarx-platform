-- Record every change of a shipment's recipient.
--
-- shipment_set_recipient_v1 writes a shipment action and ends the previous recipient's tracking sessions.
-- The resource editor (ui_update_resource_v1) and imports can change shipments.recipient_id too, and left
-- neither. This trigger covers those paths and stays silent when the action is already there.
--
-- It runs at the end of the transaction, after shipment_set_recipient_v1 has written its own action.
--
-- Effective grants: none on the trigger function for PUBLIC, anon or authenticated.
BEGIN;
SET LOCAL lock_timeout = '30s';
SET LOCAL search_path TO public, extensions, pg_temp;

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

DROP TRIGGER IF EXISTS trg_shipments_recipient_change_history_v1 ON public.shipments;
CREATE CONSTRAINT TRIGGER trg_shipments_recipient_change_history_v1
  AFTER UPDATE OF recipient_id ON public.shipments
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  WHEN (OLD.recipient_id IS DISTINCT FROM NEW.recipient_id)
  EXECUTE FUNCTION public.shipment_recipient_change_history_v1();

COMMIT;
