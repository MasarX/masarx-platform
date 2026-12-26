-- Everyone manages the own profile and chooses which events reach them on which channel.
-- The choice is stored here and read again by the outbound sender just before each message leaves.
-- Nothing is sent until a person turns an event on, and only through a messaging provider of the organization.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

-------------------------------------------------------------------------------
-- 1) Events people can follow. Names, scopes and wording are lookup data; message_templates can replace the wording.
-------------------------------------------------------------------------------
INSERT INTO public.lookup_definitions (category, description)
VALUES ('user_notice_event', 'Events a person with an account can choose to be told about.')
ON CONFLICT DO NOTHING;
INSERT INTO public.lookup_values (lookup_definition_id, value, label, status, sort_order, metadata)
SELECT ld.id, v.value, v.label, 'active', v.sort_order, v.metadata::jsonb
  FROM public.lookup_definitions ld
  CROSS JOIN (VALUES
    ('shipment_delivered', 'Shipment delivered', 10,
      '{"scopes":["client","sender"],"text":{"en":"Shipment {{tracking_number}} was delivered.","ar":"تم تسليم الشحنة {{tracking_number}}."}}'),
    ('shipment_problem', 'Shipment problem', 20,
      '{"scopes":["client","sender"],"text":{"en":"Shipment {{tracking_number}} needs attention: {{status_label}}.","ar":"الشحنة {{tracking_number}} تحتاج إلى متابعة: {{status_label}}."}}'),
    ('request_reply', 'Reply to a request', 30,
      '{"scopes":["client","sender"],"text":{"en":"There is a new reply to your request. Open the Portal to read it.","ar":"وصل رد جديد على طلبك. افتح البوابة لقراءته."}}'),
    ('task_assigned', 'Task assigned', 40,
      '{"scopes":["tenant"],"text":{"en":"A task was assigned to you.","ar":"تم إسناد مهمة إليك."}}'),
    ('request_assigned', 'Request assigned', 50,
      '{"scopes":["tenant"],"text":{"en":"A support request was assigned to you.","ar":"تم إسناد طلب دعم إليك."}}'),
    -- Not an event to follow: the wording of the message that confirms a phone number.
    ('phone_code', 'Phone confirmation code', 60,
      '{"scopes":[],"text":{"en":"Your confirmation code is {{code}}. It works for 10 minutes. Do not share it.","ar":"رمز التأكيد هو {{code}}. يعمل لمدة 10 دقائق. لا تشاركه مع أحد."}}')
  ) AS v(value, label, sort_order, metadata)
 WHERE ld.category = 'user_notice_event'
ON CONFLICT (lookup_definition_id, value) DO NOTHING;

-------------------------------------------------------------------------------
-- 2) Stored choices. Only the functions below reach this table.
-------------------------------------------------------------------------------
CREATE TABLE public.user_account_preferences (
  user_id UUID PRIMARY KEY REFERENCES public.users(id) ON DELETE CASCADE,
  phone_number TEXT CHECK (phone_number ~ '^\+[1-9][0-9]{7,14}$'),
  -- Set when the person entered a code that was sent to this number. A changed number clears it.
  phone_verified_at TIMESTAMPTZ,
  language TEXT,
  notices JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(notices) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE public.user_account_preferences ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.user_account_preferences FROM PUBLIC, anon, authenticated, service_role;
CREATE POLICY user_account_preferences_internal ON public.user_account_preferences
  AS RESTRICTIVE FOR ALL TO service_role USING (false) WITH CHECK (false);
CREATE TRIGGER trg_user_account_preferences_set_updated_at BEFORE UPDATE ON public.user_account_preferences
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
INSERT INTO public.table_contracts (table_schema, table_name, created_at_required, updated_at_required, audit_enabled, notes)
VALUES ('public', 'user_account_preferences', TRUE, TRUE, FALSE,
  'Own phone number, message language and notice choices of each person. Reached only through my_account_v1 functions.');

-- One row for each code a person asked for. The code itself is made when the message leaves and only its hash is kept.
CREATE TABLE public.user_phone_codes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  phone_number TEXT NOT NULL,
  outbound_call_id UUID REFERENCES public.outbound_calls(id) ON DELETE SET NULL,
  code_hash TEXT,
  expires_at TIMESTAMPTZ,
  attempts SMALLINT NOT NULL DEFAULT 0,
  used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX idx_user_phone_codes_user ON public.user_phone_codes (user_id, created_at DESC);
CREATE INDEX idx_user_phone_codes_phone ON public.user_phone_codes (phone_number, created_at DESC);
CREATE INDEX idx_user_phone_codes_organization ON public.user_phone_codes (organization_id, created_at DESC);
CREATE INDEX idx_user_phone_codes_call ON public.user_phone_codes (outbound_call_id);
ALTER TABLE public.user_phone_codes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.user_phone_codes FROM PUBLIC, anon, authenticated, service_role;
CREATE POLICY user_phone_codes_internal ON public.user_phone_codes
  AS RESTRICTIVE FOR ALL TO service_role USING (false) WITH CHECK (false);
INSERT INTO public.table_contracts (table_schema, table_name, created_at_required, updated_at_required, audit_enabled, notes)
VALUES ('public', 'user_phone_codes', TRUE, FALSE, FALSE,
  'Hashed one-time codes that confirm a person''s own phone number. Reached only through my_account_phone_code functions.');

-------------------------------------------------------------------------------
-- 3) Owner-only helpers.
-------------------------------------------------------------------------------

-- The organization's messaging operation for one channel. An operation with a fixed body that has no place for
-- free text, such as an approved WhatsApp template, cannot carry a notice.
CREATE FUNCTION public.user_notice_route_v1(p_organization_id UUID, p_channel TEXT)
RETURNS public.operation_templates LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
  SELECT ot.*
    FROM public.operation_templates ot
    JOIN public.providers p ON p.id = ot.provider_id
   WHERE p.organization_id = p_organization_id AND p.provider_type = 'comms' AND p.enabled
     AND ot.call_type = CASE p_channel WHEN 'email' THEN 'comms_email' WHEN 'sms' THEN 'comms_sms'
                                       WHEN 'whatsapp' THEN 'comms_whatsapp' END
     AND (ot.body_template IS NULL OR ot.body_template::text ~ '\{\{\s*message_text\s*\}\}')
   ORDER BY p.priority_rank DESC, ot.updated_at DESC, ot.id
   LIMIT 1;
$function$;
REVOKE ALL ON FUNCTION public.user_notice_route_v1(UUID, TEXT) FROM PUBLIC, anon, authenticated, service_role;

-- Queue a call that belongs to no workflow step. Inside a running step the insert would otherwise attach to it
-- and finish it, so the step in progress is set aside and put back.
CREATE FUNCTION public.enqueue_detached_outbound_call_v1(p_call JSONB)
RETURNS UUID LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE
  v_run TEXT := COALESCE(current_setting('app.workflow_run_id', TRUE), '');
  v_step TEXT := COALESCE(current_setting('app.workflow_run_step_id', TRUE), '');
  v_id UUID;
BEGIN
  PERFORM set_config('app.workflow_run_step_id', '', TRUE);
  INSERT INTO public.outbound_calls (call_type, target_type, target_id, method, url, headers, body, correlation_id,
    shipment_id, context)
  VALUES (p_call->>'call_type', p_call->>'target_type', (p_call->>'target_id')::uuid, p_call->>'method', p_call->>'url',
    COALESCE(p_call->'headers', '{}'::jsonb), COALESCE(p_call->'body', '{}'::jsonb), gen_random_uuid(),
    (p_call->>'shipment_id')::uuid, COALESCE(p_call->'context', '{}'::jsonb))
  RETURNING id INTO v_id;
  PERFORM set_config('app.workflow_run_id', v_run, TRUE), set_config('app.workflow_run_step_id', v_step, TRUE);
  RETURN v_id;
END;
$function$;
REVOKE ALL ON FUNCTION public.enqueue_detached_outbound_call_v1(JSONB) FROM PUBLIC, anon, authenticated, service_role;

-- Whether the holder of this number told the organization to stop on this channel, under any client. Recipients may
-- be stored with 00 or in the local form (see normalize_phone_number_e164_v1).
CREATE FUNCTION public.user_phone_opted_out_v1(p_organization_id UUID, p_phone_number TEXT, p_channel TEXT)
RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
  SELECT EXISTS (
    SELECT 1 FROM public.recipients r
     WHERE r.organization_id = p_organization_id
       AND public.normalize_phone_number(r.phone_number) = ANY (ARRAY[
         public.normalize_phone_number(p_phone_number),
         '00' || public.normalize_phone_number(p_phone_number),
         CASE WHEN p_phone_number LIKE '+966%' THEN '0' || substr(p_phone_number, 5) END])
       AND (COALESCE(r.communication_preferences->(p_channel || '_opt_in'), 'true'::jsonb) <> 'true'::jsonb
         OR COALESCE(r.communication_preferences #> ARRAY[p_channel, 'enabled'], 'true'::jsonb) <> 'true'::jsonb
         OR EXISTS (SELECT 1 FROM public.recipient_preferences rp
              WHERE rp.recipient_id = r.id AND rp.channel = p_channel AND rp.opted_out)));
$function$;
REVOKE ALL ON FUNCTION public.user_phone_opted_out_v1(UUID, TEXT, TEXT) FROM PUBLIC, anon, authenticated, service_role;

-- Queue one message to one person in that person's language. Returns NULL when there is no way to send it.
CREATE FUNCTION public.user_notice_queue_v1(p_event TEXT, p_user_id UUID, p_channel TEXT, p_values JSONB, p_context JSONB)
RETURNS UUID LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE
  v_person RECORD;
  v_wording JSONB;
  v_route public.operation_templates;
  v_text TEXT;
  v_context JSONB;
  v_body JSONB;
BEGIN
  SELECT u.organization_id, u.email, u.full_name, p.phone_number, COALESCE(p.language, 'en') AS language INTO v_person
    FROM public.users u JOIN public.user_account_preferences p ON p.user_id = u.id WHERE u.id = p_user_id;
  v_route := public.user_notice_route_v1(v_person.organization_id, p_channel);
  IF v_route.id IS NULL OR (p_channel <> 'email' AND v_person.phone_number IS NULL) THEN RETURN NULL; END IF;
  SELECT lv.metadata->'text' INTO v_wording FROM public.lookup_values lv
    JOIN public.lookup_definitions ld ON ld.id = lv.lookup_definition_id
   WHERE ld.category = 'user_notice_event' AND lv.value = p_event AND lv.organization_id IS NULL;
  v_context := jsonb_strip_nulls(p_values || jsonb_build_object(
    'recipient_name', v_person.full_name, 'channel', p_channel,
    'status_label', p_values->'status_labels'->v_person.language,
    'recipient_email', CASE WHEN p_channel = 'email' THEN v_person.email END,
    'recipient_phone', CASE WHEN p_channel <> 'email' THEN v_person.phone_number END)) - 'status_labels';
  SELECT mt.body_template INTO v_text FROM public.message_templates mt
   WHERE mt.organization_id = v_person.organization_id AND mt.template_name = 'user_notice.' || p_event
     AND mt.channel = p_channel AND mt.language = v_person.language AND NOT mt.archived
     -- A confirmation message is useless without its code.
     AND (p_event <> 'phone_code' OR mt.body_template ~ '\{\{\s*code\s*\}\}')
   ORDER BY mt.updated_at DESC LIMIT 1;
  v_text := public.render_template(to_jsonb(COALESCE(v_text, v_wording->>v_person.language, v_wording->>'en')), v_context) #>> '{}';
  IF NULLIF(btrim(v_text), '') IS NULL THEN RETURN NULL; END IF;
  v_context := v_context || jsonb_build_object('message_text', v_text);
  v_body := CASE WHEN v_route.body_template IS NULL THEN jsonb_build_object('message_text', v_text,
      'recipient', jsonb_strip_nulls(jsonb_build_object('phone_number', v_context->'recipient_phone', 'email', v_context->'recipient_email')))
    ELSE public.render_template(v_route.body_template, v_context) END;
  RETURN public.enqueue_detached_outbound_call_v1(jsonb_build_object(
    'call_type', v_route.call_type, 'target_type', 'provider', 'target_id', v_route.provider_id,
    'method', v_route.method, 'url', v_route.url_template,
    'headers', COALESCE(public.render_template(v_route.headers_template, v_context), '{}'::jsonb), 'body', v_body,
    'context', jsonb_build_object('source', 'user_notice', 'notice_event', p_event, 'notice_user_id', p_user_id,
      'organization_id', v_person.organization_id, 'channel', p_channel, 'operation_template_id', v_route.id) || p_context));
END;
$function$;
REVOKE ALL ON FUNCTION public.user_notice_queue_v1(TEXT, UUID, TEXT, JSONB, JSONB) FROM PUBLIC, anon, authenticated, service_role;

-- Tell every person who follows the event and may see its subject. p_user_id names one person; otherwise the
-- people of the client, and of the sender when the subject has one.
CREATE FUNCTION public.user_notice_send_v1(p_event TEXT, p_organization_id UUID, p_client_id UUID, p_sender_id UUID,
  p_user_id UUID, p_values JSONB DEFAULT '{}'::jsonb)
RETURNS INTEGER LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE
  v_person RECORD;
  v_event JSONB;
  v_sent INTEGER := 0;
BEGIN
  SELECT lv.metadata INTO v_event FROM public.lookup_values lv
    JOIN public.lookup_definitions ld ON ld.id = lv.lookup_definition_id
   WHERE ld.category = 'user_notice_event' AND lv.value = p_event AND lv.status = 'active' AND lv.organization_id IS NULL;
  IF v_event IS NULL THEN RETURN 0; END IF;

  FOR v_person IN
    SELECT u.id, p.phone_number, p.phone_verified_at, c.channel
      FROM public.users u
      JOIN public.user_account_preferences p ON p.user_id = u.id
      CROSS JOIN LATERAL jsonb_array_elements_text(p.notices->p_event) AS c(channel)
     WHERE u.organization_id = p_organization_id AND u.status = 'active' AND v_event->'scopes' ? u.access_scope_type
       AND CASE WHEN p_user_id IS NOT NULL THEN u.id = p_user_id
             ELSE (u.access_scope_type = 'client' AND u.access_scope_id = p_client_id)
               OR (u.access_scope_type = 'sender' AND u.access_scope_id = p_sender_id) END
       -- Nobody needs a message about the own action.
       AND u.id IS DISTINCT FROM auth.uid()
  LOOP
    -- A number gets messages only after its holder confirmed it, and never after an opt-out.
    CONTINUE WHEN v_person.channel <> 'email' AND (v_person.phone_verified_at IS NULL
      OR public.user_phone_opted_out_v1(p_organization_id, v_person.phone_number, v_person.channel));
    IF public.user_notice_queue_v1(p_event, v_person.id, v_person.channel, p_values, CASE WHEN v_person.channel = 'email' THEN '{}'::jsonb
        ELSE jsonb_build_object('phone_verified', extract(epoch FROM v_person.phone_verified_at)::text) END) IS NOT NULL THEN
      v_sent := v_sent + 1;
    END IF;
  END LOOP;
  RETURN v_sent;
END;
$function$;
REVOKE ALL ON FUNCTION public.user_notice_send_v1(TEXT, UUID, UUID, UUID, UUID, JSONB) FROM PUBLIC, anon, authenticated, service_role;

-------------------------------------------------------------------------------
-- 4) What starts a notice. A notice that cannot be queued never stops the work it reports.
-------------------------------------------------------------------------------
CREATE FUNCTION public.user_notice_on_change_v1()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE
  v_case RECORD;
BEGIN
  IF TG_ARGV[0] = 'shipment' THEN
    PERFORM public.user_notice_send_v1(
      CASE WHEN NEW.status = 'delivered' THEN 'shipment_delivered' ELSE 'shipment_problem' END,
      NEW.organization_id, NEW.client_id, NEW.sender_id, NULL, jsonb_build_object('tracking_number', NEW.tracking_number,
        'status_labels', CASE NEW.status
          WHEN 'delivery_failed' THEN '{"en":"delivery failed","ar":"تعذر التسليم"}'
          WHEN 'pickup_failed' THEN '{"en":"pickup failed","ar":"تعذر الاستلام"}'
          WHEN 'return_to_origin' THEN '{"en":"returning to the sender","ar":"في طريق الإرجاع إلى المرسل"}'
          ELSE '{}' END::jsonb));
  ELSIF TG_ARGV[0] = 'reply' THEN
    SELECT organization_id, client_id, sender_id INTO v_case FROM public.support_cases WHERE id = NEW.support_case_id;
    PERFORM public.user_notice_send_v1('request_reply', v_case.organization_id, v_case.client_id, v_case.sender_id, NULL);
  ELSIF TG_ARGV[0] = 'task' THEN
    PERFORM public.user_notice_send_v1('task_assigned', NEW.organization_id, NULL, NULL, NEW.assigned_to);
  ELSE
    PERFORM public.user_notice_send_v1('request_assigned', NEW.organization_id, NULL, NULL, NEW.assigned_to);
  END IF;
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'user_notice_failed: % %', TG_ARGV[0], SQLSTATE;
  RETURN NULL;
END;
$function$;
REVOKE ALL ON FUNCTION public.user_notice_on_change_v1() FROM PUBLIC, anon, authenticated, service_role;
-- Every write trigger is in the executor privilege plan; it cannot be called directly.
GRANT EXECUTE ON FUNCTION public.user_notice_on_change_v1() TO ui_rpc_executor;

CREATE TRIGGER trg_shipments_user_notice_v1 AFTER UPDATE OF status ON public.shipments FOR EACH ROW
  WHEN (OLD.status IS DISTINCT FROM NEW.status AND NEW.status IN ('delivered', 'delivery_failed', 'pickup_failed', 'return_to_origin'))
  EXECUTE FUNCTION public.user_notice_on_change_v1('shipment');
CREATE TRIGGER trg_support_messages_user_notice_v1 AFTER INSERT ON public.support_messages FOR EACH ROW
  WHEN (NEW.direction = 'outbound' AND NEW.channel <> 'internal')
  EXECUTE FUNCTION public.user_notice_on_change_v1('reply');
CREATE TRIGGER trg_tasks_user_notice_insert_v1 AFTER INSERT ON public.tasks FOR EACH ROW
  WHEN (NEW.assigned_to IS NOT NULL) EXECUTE FUNCTION public.user_notice_on_change_v1('task');
CREATE TRIGGER trg_tasks_user_notice_v1 AFTER UPDATE OF assigned_to ON public.tasks FOR EACH ROW
  WHEN (NEW.assigned_to IS NOT NULL AND OLD.assigned_to IS DISTINCT FROM NEW.assigned_to)
  EXECUTE FUNCTION public.user_notice_on_change_v1('task');
CREATE TRIGGER trg_support_cases_user_notice_v1 AFTER UPDATE OF assigned_to ON public.support_cases FOR EACH ROW
  WHEN (NEW.assigned_to IS NOT NULL AND OLD.assigned_to IS DISTINCT FROM NEW.assigned_to)
  EXECUTE FUNCTION public.user_notice_on_change_v1('request');

-------------------------------------------------------------------------------
-- 5) Confirming a phone number.
-------------------------------------------------------------------------------

-- Only the latest code of an active person, for the number that is still saved, within 10 minutes and 5 tries.
CREATE FUNCTION public.user_phone_code_usable_v1(p_code public.user_phone_codes)
RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
  SELECT p_code.used_at IS NULL AND p_code.attempts < 5
    AND COALESCE(p_code.expires_at, p_code.created_at + INTERVAL '10 minutes') > clock_timestamp()
    AND NOT EXISTS (SELECT 1 FROM public.user_phone_codes later WHERE later.user_id = p_code.user_id AND later.created_at > p_code.created_at)
    AND EXISTS (SELECT 1 FROM public.users u JOIN public.user_account_preferences p ON p.user_id = u.id
      WHERE u.id = p_code.user_id AND u.status = 'active' AND u.organization_id = p_code.organization_id
        AND p.phone_number = p_code.phone_number);
$function$;
REVOKE ALL ON FUNCTION public.user_phone_code_usable_v1(public.user_phone_codes) FROM PUBLIC, anon, authenticated, service_role;

-- Make the code as its message leaves, so the queue never holds it. When a message is tried again it carries a new
-- code, and only the newest one works. NULL when the code can no longer be used.
CREATE FUNCTION public.user_phone_code_dispatch_body_v1(p_job_id UUID, p_body JSONB)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE
  v_row public.user_phone_codes;
  v_code TEXT := lpad((('x' || encode(gen_random_bytes(6), 'hex'))::bit(48)::bigint % 1000000)::text, 6, '0');
BEGIN
  SELECT * INTO v_row FROM public.user_phone_codes WHERE outbound_call_id = p_job_id FOR UPDATE;
  IF v_row.id IS NULL OR public.user_phone_code_usable_v1(v_row) IS NOT TRUE OR strpos(p_body::text, '__USER_PHONE_CODE__') = 0 THEN
    RETURN NULL;
  END IF;
  UPDATE public.user_phone_codes SET code_hash = crypt(v_code, gen_salt('bf', 8)), expires_at = clock_timestamp() + INTERVAL '10 minutes'
   WHERE id = v_row.id;
  RETURN replace(p_body::text, '__USER_PHONE_CODE__', v_code)::jsonb;
END;
$function$;
REVOKE ALL ON FUNCTION public.user_phone_code_dispatch_body_v1(UUID, JSONB) FROM PUBLIC, anon, authenticated, service_role;

-------------------------------------------------------------------------------
-- 6) The sender reads the choice again before each message leaves.
-------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.should_skip_outbound_call_for_opt_out(p_call_type text, p_shipment_id uuid, p_context jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'workflow_handlers', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_call_type TEXT := COALESCE(p_call_type, '');
  v_allow_opted_out_send BOOLEAN := FALSE;
  v_recipient_id UUID := NULL;
  v_opted_out BOOLEAN := FALSE;
BEGIN
  -- A message to a person with an account follows that person's own choice at the moment it is sent.
  IF p_context->>'source' = 'user_notice' THEN
    IF EXISTS (
      SELECT 1 FROM public.users u
        JOIN public.user_account_preferences p ON p.user_id = u.id
       WHERE u.id::text = p_context->>'notice_user_id' AND u.status = 'active'
         AND p.notices->(p_context->>'notice_event') ? (p_context->>'channel')
         -- The number must still be the confirmed one the message was written for, and its holder must not have opted out.
         AND (p_context->>'channel' = 'email' OR (
           extract(epoch FROM p.phone_verified_at)::text = p_context->>'phone_verified'
           AND NOT public.user_phone_opted_out_v1(u.organization_id, p.phone_number, p_context->>'channel')))
    ) THEN
      RETURN jsonb_build_object('skip', FALSE, 'channel', p_context->>'channel');
    END IF;
    RETURN jsonb_build_object('skip', TRUE, 'reason', 'user_turned_off', 'channel', p_context->>'channel');
  END IF;

  -- A code goes only to the number it was asked for, while it can still be used.
  IF p_context->>'source' = 'user_phone_code' THEN
    IF EXISTS (
      SELECT 1 FROM public.user_phone_codes c
       WHERE c.id::text = p_context->>'phone_code_id' AND public.user_phone_code_usable_v1(c)
         AND NOT public.user_phone_opted_out_v1(c.organization_id, c.phone_number, p_context->>'channel')
    ) THEN
      RETURN jsonb_build_object('skip', FALSE, 'channel', p_context->>'channel');
    END IF;
    RETURN jsonb_build_object('skip', TRUE, 'reason', 'phone_code_ended', 'channel', p_context->>'channel');
  END IF;

  IF v_call_type <> 'comms_whatsapp' THEN
    RETURN jsonb_build_object('skip', FALSE);
  END IF;

  v_allow_opted_out_send := COALESCE(NULLIF(p_context->>'allow_opted_out_send', '')::BOOLEAN, FALSE);
  IF v_allow_opted_out_send THEN
    RETURN jsonb_build_object('skip', FALSE, 'reason', 'allow_opted_out_send');
  END IF;

  BEGIN
    v_recipient_id := NULLIF(p_context->>'recipient_id', '')::UUID;
  EXCEPTION
    WHEN others THEN
      v_recipient_id := NULL;
  END;

  IF v_recipient_id IS NULL AND p_shipment_id IS NOT NULL THEN
    SELECT recipient_id
      INTO v_recipient_id
      FROM public.shipments
     WHERE id = p_shipment_id;
  END IF;

  IF v_recipient_id IS NULL THEN
    RETURN jsonb_build_object('skip', FALSE, 'reason', 'recipient_unresolved');
  END IF;

  SELECT bool_or(opted_out)
    INTO v_opted_out
    FROM public.recipient_preferences
   WHERE recipient_id IN (SELECT public.recipient_same_number_ids_v1(v_recipient_id))
     AND channel = 'whatsapp';

  v_opted_out := COALESCE(v_opted_out, FALSE);
  IF v_opted_out THEN
    RETURN jsonb_build_object(
      'skip', TRUE,
      'reason', 'recipient_opted_out',
      'recipient_id', v_recipient_id,
      'channel', 'whatsapp'
    );
  END IF;

  RETURN jsonb_build_object(
    'skip', FALSE,
    'recipient_id', v_recipient_id,
    'channel', 'whatsapp'
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.should_skip_outbound_call_for_opt_out(TEXT, UUID, JSONB) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.should_skip_outbound_call_for_opt_out(TEXT, UUID, JSONB) TO anon, authenticated, service_role;

-------------------------------------------------------------------------------
-- 7) The person's own page.
-------------------------------------------------------------------------------
CREATE FUNCTION public.my_account_v1()
RETURNS JSONB LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE
  v_user public.users;
  v_pref public.user_account_preferences;
BEGIN
  SELECT * INTO v_user FROM public.users WHERE id = auth.uid() AND status = 'active';
  IF v_user.id IS NULL THEN
    RAISE EXCEPTION 'my_account:not_allowed' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_pref FROM public.user_account_preferences WHERE user_id = v_user.id;
  RETURN jsonb_build_object(
    'user_id', v_user.id, 'email', v_user.email, 'full_name', v_user.full_name,
    'phone_number', v_pref.phone_number, 'phone_confirmed', v_pref.phone_verified_at IS NOT NULL, 'language', v_pref.language,
    'notices', COALESCE(v_pref.notices, '{}'::jsonb),
    'events', COALESCE((SELECT jsonb_agg(lv.value ORDER BY lv.sort_order, lv.value)
      FROM public.lookup_values lv JOIN public.lookup_definitions ld ON ld.id = lv.lookup_definition_id
     WHERE ld.category = 'user_notice_event' AND lv.status = 'active' AND lv.organization_id IS NULL
       AND lv.metadata->'scopes' ? v_user.access_scope_type), '[]'::jsonb),
    'channels', COALESCE((SELECT jsonb_agg(c ORDER BY ord) FROM unnest(ARRAY['email', 'whatsapp', 'sms']) WITH ORDINALITY x(c, ord)
     WHERE (public.user_notice_route_v1(v_user.organization_id, c)).id IS NOT NULL), '[]'::jsonb));
END;
$function$;

-- Only the keys that are present change. A null phone number or language clears it.
CREATE FUNCTION public.my_account_update_v1(p_args JSONB)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE
  v_account JSONB := public.my_account_v1();
  v_user_id UUID := auth.uid();
  v_name TEXT := btrim(p_args->>'full_name');
  v_phone TEXT := CASE WHEN p_args ? 'phone_number' THEN NULLIF(regexp_replace(p_args->>'phone_number', '[\s()-]', '', 'g'), '')
                       ELSE v_account->>'phone_number' END;
  v_language TEXT := CASE WHEN p_args ? 'language' THEN p_args->>'language' ELSE v_account->>'language' END;
  v_notices JSONB := '{}'::jsonb;
  v_event TEXT;
  v_channels JSONB;
  v_fields JSONB;
BEGIN
  IF p_args ? 'full_name' AND COALESCE(length(v_name), 0) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'my_account:invalid_name' USING ERRCODE = '22023';
  END IF;
  IF v_phone IS NOT NULL AND v_phone !~ '^\+[1-9][0-9]{7,14}$' THEN
    RAISE EXCEPTION 'my_account:invalid_phone' USING ERRCODE = '22023';
  END IF;
  IF v_language IS NOT NULL AND NOT public.is_active_lookup_value_v1('language_code', v_language, TRUE) THEN
    RAISE EXCEPTION 'my_account:invalid_language' USING ERRCODE = '22023';
  END IF;
  IF p_args ? 'notices' THEN
    IF jsonb_typeof(p_args->'notices') IS DISTINCT FROM 'object' THEN
      RAISE EXCEPTION 'my_account:invalid_notices' USING ERRCODE = '22023';
    END IF;
    FOR v_event, v_channels IN SELECT key, value FROM jsonb_each(p_args->'notices') LOOP
      -- A channel the organization no longer has may stay chosen; it cannot be newly chosen.
      IF NOT v_account->'events' ? v_event OR jsonb_typeof(v_channels) <> 'array' OR EXISTS (
        SELECT 1 FROM jsonb_array_elements(v_channels) c
         WHERE jsonb_typeof(c) <> 'string' OR NOT (v_account->'channels' @> jsonb_build_array(c)
           OR COALESCE(v_account->'notices'->v_event, '[]'::jsonb) @> jsonb_build_array(c))) THEN
        RAISE EXCEPTION 'my_account:invalid_notices' USING ERRCODE = '22023';
      END IF;
      IF jsonb_array_length(v_channels) > 0 THEN
        v_notices := v_notices || jsonb_build_object(v_event,
          (SELECT jsonb_agg(DISTINCT c) FROM jsonb_array_elements(v_channels) c));
      END IF;
    END LOOP;
  ELSE
    v_notices := v_account->'notices';
  END IF;
  IF v_phone IS NULL AND jsonb_path_exists(v_notices, '$.*[*] ? (@ == "sms" || @ == "whatsapp")') THEN
    RAISE EXCEPTION 'my_account:phone_required' USING ERRCODE = '22023';
  END IF;
  -- A phone channel can be newly chosen only for a confirmed number. Earlier choices stay, and wait for the confirmation.
  IF (v_phone IS DISTINCT FROM v_account->>'phone_number' OR NOT (v_account->>'phone_confirmed')::boolean) AND EXISTS (
    SELECT 1 FROM jsonb_each(v_notices) n, jsonb_array_elements_text(n.value) c
     WHERE c <> 'email' AND NOT COALESCE(v_account->'notices'->n.key, '[]'::jsonb) ? c) THEN
    RAISE EXCEPTION 'my_account:phone_not_confirmed' USING ERRCODE = '22023';
  END IF;

  IF p_args ? 'full_name' AND v_name IS DISTINCT FROM v_account->>'full_name' THEN
    PERFORM public.update_user_profile_v1(jsonb_build_object('full_name', v_name));
  END IF;
  SELECT jsonb_agg(f) INTO v_fields FROM unnest(ARRAY[
    CASE WHEN v_phone IS DISTINCT FROM v_account->>'phone_number' THEN 'phone_number' END,
    CASE WHEN v_language IS DISTINCT FROM v_account->>'language' THEN 'language' END,
    CASE WHEN v_notices IS DISTINCT FROM v_account->'notices' THEN 'notices' END]) f WHERE f IS NOT NULL;
  IF v_fields IS NOT NULL THEN
    INSERT INTO public.user_account_preferences (user_id, phone_number, language, notices)
    VALUES (v_user_id, v_phone, v_language, v_notices)
    ON CONFLICT (user_id) DO UPDATE SET phone_number = EXCLUDED.phone_number,
      phone_verified_at = CASE WHEN EXCLUDED.phone_number = user_account_preferences.phone_number
        THEN user_account_preferences.phone_verified_at END, language = EXCLUDED.language, notices = EXCLUDED.notices;
    -- The record names the changed fields, never the phone number.
    INSERT INTO public.decision_log (organization_id, decision_category, resource_type, resource_id, decision_point,
      decision_outcome, decision_inputs, performed_by_system, correlation_id)
    SELECT u.organization_id, 'users.profile_update', 'user', u.id, 'my_account_update_v1', 'self_updated',
           jsonb_build_object('is_self', TRUE, 'fields', v_fields), 'my_account_update_v1', gen_random_uuid()
      FROM public.users u WHERE u.id = v_user_id;
  END IF;
  RETURN public.my_account_v1();
END;
$function$;

-- Send a code to the saved number through the organization's own messaging. At most 5 an hour for a person, 3 for a
-- number and 100 for an organization. A number that opted out counts too, so it cannot be probed without limit.
CREATE FUNCTION public.my_account_phone_code_send_v1(p_args JSONB)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE
  v_account JSONB := public.my_account_v1();
  v_user_id UUID := auth.uid();
  v_channel TEXT := p_args->>'channel';
  v_org UUID;
  v_phone TEXT;
  v_id UUID := gen_random_uuid();
  v_hour TIMESTAMPTZ := clock_timestamp() - INTERVAL '1 hour';
  v_call UUID;
BEGIN
  IF v_channel IS NULL OR v_channel NOT IN ('sms', 'whatsapp') OR NOT v_account->'channels' ? v_channel THEN
    RAISE EXCEPTION 'my_account:channel_unavailable' USING ERRCODE = '22023';
  END IF;
  -- Always person, number, organization, so two requests cannot wait for each other.
  PERFORM pg_advisory_xact_lock(hashtextextended('user_phone_code:user:' || v_user_id, 0));
  SELECT u.organization_id, p.phone_number INTO v_org, v_phone FROM public.users u
    JOIN public.user_account_preferences p ON p.user_id = u.id WHERE u.id = v_user_id AND p.phone_verified_at IS NULL;
  IF v_org IS NULL THEN
    -- Nothing is saved yet, or the number was confirmed in the meantime.
    v_account := public.my_account_v1();
    IF (v_account->>'phone_confirmed')::boolean THEN RETURN jsonb_build_object('ok', TRUE); END IF;
  END IF;
  IF v_phone IS NULL THEN
    RAISE EXCEPTION 'my_account:phone_required' USING ERRCODE = '22023';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('user_phone_code:phone:' || v_phone, 0));
  PERFORM pg_advisory_xact_lock(hashtextextended('user_phone_code:organization:' || v_org, 0));
  IF (SELECT count(*) FROM public.user_phone_codes WHERE user_id = v_user_id AND created_at > v_hour) >= 5
    OR (SELECT count(*) FROM public.user_phone_codes WHERE phone_number = v_phone AND created_at > v_hour) >= 3
    OR (SELECT count(*) FROM public.user_phone_codes WHERE organization_id = v_org AND created_at > v_hour) >= 100 THEN
    RAISE EXCEPTION 'my_account:too_many_codes' USING ERRCODE = '54000';
  END IF;
  DELETE FROM public.user_phone_codes WHERE user_id = v_user_id AND created_at < clock_timestamp() - INTERVAL '1 day';

  IF public.user_phone_opted_out_v1(v_org, v_phone, v_channel) THEN
    INSERT INTO public.user_phone_codes (id, organization_id, user_id, phone_number, used_at)
    VALUES (v_id, v_org, v_user_id, v_phone, clock_timestamp());
  ELSE
    v_call := public.user_notice_queue_v1('phone_code', v_user_id, v_channel, '{"code":"__USER_PHONE_CODE__"}',
      jsonb_build_object('source', 'user_phone_code', 'phone_code_id', v_id));
    IF v_call IS NULL THEN
      RAISE EXCEPTION 'my_account:channel_unavailable' USING ERRCODE = '22023';
    END IF;
    INSERT INTO public.user_phone_codes (id, organization_id, user_id, phone_number, outbound_call_id)
    VALUES (v_id, v_org, v_user_id, v_phone, v_call);
  END IF;
  INSERT INTO public.decision_log (organization_id, decision_category, resource_type, resource_id, decision_point,
    decision_outcome, decision_inputs, performed_by_system, correlation_id)
  VALUES (v_org, 'users.profile_update', 'user', v_user_id, 'my_account_phone_code_send_v1',
    CASE WHEN v_call IS NULL THEN 'refused' ELSE 'code_requested' END,
    jsonb_build_object('is_self', TRUE, 'channel', v_channel), 'my_account_phone_code_send_v1', gen_random_uuid());
  RETURN CASE WHEN v_call IS NULL THEN '{"ok":false,"error":{"code":"number_unavailable"}}'::jsonb ELSE '{"ok":true}'::jsonb END;
END;
$function$;

-- A wrong code is an answer, not an error, because the try must stay counted.
CREATE FUNCTION public.my_account_phone_code_confirm_v1(p_args JSONB)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE
  v_account JSONB := public.my_account_v1();
  v_user_id UUID := auth.uid();
  v_code TEXT := translate(regexp_replace(p_args->>'code', '\s', '', 'g'), '٠١٢٣٤٥٦٧٨٩', '0123456789');
  v_row public.user_phone_codes;
BEGIN
  -- The number cannot change while its code is checked.
  PERFORM 1 FROM public.user_account_preferences WHERE user_id = v_user_id FOR UPDATE;
  SELECT * INTO v_row FROM public.user_phone_codes WHERE user_id = v_user_id ORDER BY created_at DESC LIMIT 1 FOR UPDATE;
  IF v_row.id IS NULL OR v_row.code_hash IS NULL OR public.user_phone_code_usable_v1(v_row) IS NOT TRUE THEN
    RETURN '{"ok":false,"error":{"code":"code_ended"}}'::jsonb;
  END IF;
  IF v_code IS NULL OR v_code !~ '^[0-9]{6}$' OR crypt(v_code, v_row.code_hash) <> v_row.code_hash THEN
    UPDATE public.user_phone_codes SET attempts = attempts + 1 WHERE id = v_row.id;
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', CASE WHEN v_row.attempts >= 4 THEN 'code_ended' ELSE 'code_wrong' END));
  END IF;
  UPDATE public.user_phone_codes SET used_at = clock_timestamp(), code_hash = NULL WHERE id = v_row.id;
  UPDATE public.user_account_preferences SET phone_verified_at = clock_timestamp() WHERE user_id = v_user_id;
  INSERT INTO public.decision_log (organization_id, decision_category, resource_type, resource_id, decision_point,
    decision_outcome, decision_inputs, performed_by_system, correlation_id)
  VALUES (v_row.organization_id, 'users.profile_update', 'user', v_user_id, 'my_account_phone_code_confirm_v1', 'phone_confirmed',
    '{"is_self":true}', 'my_account_phone_code_confirm_v1', gen_random_uuid());
  RETURN '{"ok":true}'::jsonb;
END;
$function$;

CREATE FUNCTION api.my_account_v1() RETURNS JSONB LANGUAGE sql STABLE SET search_path TO public, pg_temp
AS $function$ SELECT public.my_account_v1() $function$;
CREATE FUNCTION api.my_account_update_v1(p_args JSONB) RETURNS JSONB LANGUAGE sql SET search_path TO public, pg_temp
AS $function$ SELECT public.my_account_update_v1(p_args) $function$;
REVOKE ALL ON FUNCTION public.my_account_v1() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.my_account_update_v1(JSONB) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION api.my_account_v1() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION api.my_account_update_v1(JSONB) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.my_account_v1() TO authenticated;
GRANT EXECUTE ON FUNCTION public.my_account_update_v1(JSONB) TO authenticated;
GRANT EXECUTE ON FUNCTION api.my_account_v1() TO authenticated;
GRANT EXECUTE ON FUNCTION api.my_account_update_v1(JSONB) TO authenticated;
CREATE FUNCTION api.my_account_phone_code_send_v1(p_args JSONB) RETURNS JSONB LANGUAGE sql SET search_path TO public, pg_temp
AS $function$ SELECT public.my_account_phone_code_send_v1(p_args) $function$;
CREATE FUNCTION api.my_account_phone_code_confirm_v1(p_args JSONB) RETURNS JSONB LANGUAGE sql SET search_path TO public, pg_temp
AS $function$ SELECT public.my_account_phone_code_confirm_v1(p_args) $function$;
REVOKE ALL ON FUNCTION public.my_account_phone_code_send_v1(JSONB) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.my_account_phone_code_send_v1(JSONB) TO authenticated;
REVOKE ALL ON FUNCTION api.my_account_phone_code_send_v1(JSONB) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.my_account_phone_code_send_v1(JSONB) TO authenticated;
REVOKE ALL ON FUNCTION public.my_account_phone_code_confirm_v1(JSONB) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.my_account_phone_code_confirm_v1(JSONB) TO authenticated;
REVOKE ALL ON FUNCTION api.my_account_phone_code_confirm_v1(JSONB) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.my_account_phone_code_confirm_v1(JSONB) TO authenticated;

COMMIT;
