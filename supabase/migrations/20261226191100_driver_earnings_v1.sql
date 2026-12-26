-- Driver earnings: an organization may pay its drivers automatically for finished work.
--
-- It is OFF. No organization has a rule and no amount is filled in anywhere. The setting driver_earnings_policy
-- exists only for an organization that saves one, and only `enabled: true` pays.
--
-- Rules pay for a completed stop, a delivered shipment or a finished run, one amount each, in the organization's
-- currency, optionally from a start date.
--
-- How it works
--   1. The delivery writes one row in driver_earning_events when work is finished or undone. The row holds the
--      driver on the server's record and the settings version in force at that moment. Work that finishes while the
--      setting is off writes nothing, so turning it on never pays for the past.
--   2. A job, every minute, turns rows into wallet entries (finance_events, account_type driver_wallet). A failure
--      there stays on the row with its error and is tried again. It cannot stop or slow a delivery.
--   3. The ledger key is the kind of work, the work item and how many times it was paid before. The amount and the
--      settings version are not in it, so changing a rule never pays the same work again.
--   4. Undone work writes one opposite entry with the amount and currency of the original. It has the form that
--      ui_reverse_finance_event_v1 uses, so an entry reversed by hand is not reversed twice, in either order.
--      The balance may go below zero; withdrawals then refuse.
--
-- What counts
--   completed_stop      the server finalized the stop without an exception (a partial delivery counts)
--   delivered_shipment  the shipment became delivered
--   finished_run        the run became completed
-- Undone: the stop was finalized again with an exception, the shipment is no longer delivered (corrected, cancelled
-- or returned), or the run is no longer completed. The driver is the driver of the run, else of the shipment.
--
-- Effective grants: driver_earning_events is closed to PUBLIC, anon, authenticated and service_role. EXECUTE on the
-- three api functions and their public bodies goes to authenticated and service_role (read: finance.read, retry:
-- finance.write, own tenant only). Everything else is internal; the shipment trigger function also goes to
-- ui_rpc_executor, as every trigger of that table does. The rules are saved with the existing
-- ui_apply_settings_value_v1, which asks for the category's capability: finance.write.
BEGIN;
SET LOCAL lock_timeout = '10s';
SET LOCAL search_path TO public, extensions, pg_temp;

-- 1. Words and the setting ----------------------------------------------------------------------

INSERT INTO public.lookup_definitions (category, description, owner_role, approval_policy, is_mutable) VALUES
  ('driver_earning_kind', 'Work that an organization can pay its drivers for.', 'engineering', 'tier_1', FALSE),
  ('driver_earning_state', 'Where the pay for one piece of work stands.', 'engineering', 'tier_1', FALSE)
ON CONFLICT (category) DO NOTHING;
INSERT INTO public.lookup_values (lookup_definition_id, value, label, description, sort_order, status)
SELECT ld.id, v.value, v.label, v.description, v.sort_order, 'active'
FROM public.lookup_definitions ld
JOIN (VALUES
  ('driver_earning_kind', 'completed_stop', 'Completed stop', NULL, 10),
  ('driver_earning_kind', 'delivered_shipment', 'Delivered shipment', NULL, 20),
  ('driver_earning_kind', 'finished_run', 'Finished run', NULL, 30),
  ('driver_earning_state', 'waiting', 'Waiting', NULL, 10),
  ('driver_earning_state', 'credited', 'Paid into the wallet', NULL, 20),
  ('driver_earning_state', 'reversed', 'Taken back', NULL, 30),
  ('driver_earning_state', 'not_paid', 'Not paid', NULL, 40),
  ('driver_earning_state', 'failed', 'Failed, will be tried again', NULL, 50),
  ('driver_earning_state', 'settled', 'Done', NULL, 60),
  ('finance_event_type', 'driver_earning', 'Driver earning', 'Pay for finished work, from the driver earnings rules.', NULL)
) AS v(category, value, label, description, sort_order) ON v.category = ld.category
ON CONFLICT (lookup_definition_id, value) DO NOTHING;

INSERT INTO public.settings_category_registry (
  category, description, requires_schema, requires_global_default, side_effecting,
  safe_missing_behavior, allowed_scopes, request_capability
) VALUES (
  'driver_earnings_policy',
  'What an organization pays its drivers for finished work. Without it, nothing is paid automatically.',
  TRUE, FALSE, FALSE, 'return_null', '["tenant"]'::jsonb, 'finance.write'
) ON CONFLICT (category) DO NOTHING;

-- The amount is text, so it stays exact and can only be a plain decimal.
INSERT INTO public.schema_registry (category, version, schema, description, is_active) VALUES (
  'driver_earnings_policy', 1, $schema${
    "type": "object",
    "properties": {
      "enabled": {"type": "boolean"},
      "rules": {
        "type": "array", "maxItems": 3,
        "items": {
          "type": "object",
          "properties": {
            "kind": {"type": "string", "enum": ["completed_stop", "delivered_shipment", "finished_run"]},
            "amount": {"type": "string", "pattern": "^[0-9]{1,5}([.][0-9]{1,3})?$"},
            "currency": {"type": "string", "pattern": "^[A-Z]{3}$"},
            "starts_on": {"type": "string", "pattern": "^[0-9]{4}-[0-9]{2}-[0-9]{2}$"}
          },
          "required": ["kind", "amount", "currency"],
          "additionalProperties": false
        }
      }
    },
    "required": ["enabled", "rules"],
    "additionalProperties": false
  }$schema$::jsonb, 'What an organization pays its drivers for finished work', TRUE
) ON CONFLICT (category, version) DO NOTHING;

CREATE FUNCTION public.validate_driver_earnings_policy_v1()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_rule jsonb;
  v_kinds text[] := '{}';
BEGIN
  IF NEW.scope_type IS DISTINCT FROM 'tenant' OR NEW.scope_id IS NULL
     OR jsonb_typeof(NEW.value) IS DISTINCT FROM 'object'
     OR (NEW.value - ARRAY['enabled', 'rules']) <> '{}'::jsonb
     OR jsonb_typeof(NEW.value->'enabled') IS DISTINCT FROM 'boolean'
     OR jsonb_typeof(NEW.value->'rules') IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'driver_earnings_invalid_rules' USING ERRCODE = '22023';
  END IF;
  FOR v_rule IN SELECT value FROM jsonb_array_elements(NEW.value->'rules') LOOP
    IF jsonb_typeof(v_rule) IS DISTINCT FROM 'object'
       OR (v_rule - ARRAY['kind', 'amount', 'currency', 'starts_on']) <> '{}'::jsonb
       OR NOT public.is_active_lookup_value_v1('driver_earning_kind', v_rule->>'kind', TRUE)
       OR v_rule->>'kind' = ANY (v_kinds)
       OR jsonb_typeof(v_rule->'currency') IS DISTINCT FROM 'string'
       OR v_rule->>'currency' !~ '^[A-Z]{3}$' THEN
      RAISE EXCEPTION 'driver_earnings_invalid_rules' USING ERRCODE = '22023';
    END IF;
    v_kinds := v_kinds || (v_rule->>'kind');
    IF jsonb_typeof(v_rule->'amount') IS DISTINCT FROM 'string'
       OR v_rule->>'amount' !~ '^[0-9]{1,5}([.][0-9]{1,3})?$'
       OR (v_rule->>'amount')::numeric <= 0 THEN
      RAISE EXCEPTION 'driver_earnings_invalid_amount' USING ERRCODE = '22023';
    END IF;
    IF v_rule ? 'starts_on' THEN
      IF jsonb_typeof(v_rule->'starts_on') IS DISTINCT FROM 'string'
         OR v_rule->>'starts_on' !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
         OR NOT pg_input_is_valid(v_rule->>'starts_on', 'date') THEN
        RAISE EXCEPTION 'driver_earnings_invalid_start_date' USING ERRCODE = '22023';
      END IF;
    END IF;
    -- Turning it off must always work, also after the organization changed its currency.
    IF (NEW.value->>'enabled')::boolean
       AND v_rule->>'currency' IS DISTINCT FROM public.shipment_create_currency_v1(NEW.scope_id) THEN
      RAISE EXCEPTION 'driver_earnings_currency_mismatch' USING ERRCODE = '22023';
    END IF;
  END LOOP;
  IF (NEW.value->>'enabled')::boolean AND cardinality(v_kinds) = 0 THEN
    RAISE EXCEPTION 'driver_earnings_rule_required' USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public.validate_driver_earnings_policy_v1() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER validate_driver_earnings_policy_v1
  BEFORE INSERT OR UPDATE OF category, value ON public.settings_versions
  FOR EACH ROW WHEN (NEW.category = 'driver_earnings_policy')
  EXECUTE FUNCTION public.validate_driver_earnings_policy_v1();

-- 2. What happened to the work ------------------------------------------------------------------

CREATE TABLE public.driver_earning_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  rule_kind text NOT NULL,
  work_item_id uuid NOT NULL,
  -- True when the work was finished, false when it was undone.
  finished boolean NOT NULL,
  driver_user_id uuid,
  settings_version_id uuid,
  state text NOT NULL DEFAULT 'waiting',
  -- Why nothing was paid.
  reason text,
  -- 1 for the first time this work was paid, 2 when it was undone and then done again.
  attempt integer CHECK (attempt > 0),
  amount numeric CHECK (amount > 0),
  currency text,
  finance_event_id uuid,
  reversal_finance_event_id uuid,
  failures integer NOT NULL DEFAULT 0,
  last_error text,
  next_try_at timestamptz NOT NULL DEFAULT now(),
  occurred_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE public.driver_earning_events IS
  'Finished and undone driver work of organizations that pay automatically, and what the wallet job did with it.';
CREATE INDEX driver_earning_events_item_idx
  ON public.driver_earning_events (organization_id, rule_kind, work_item_id, id);
CREATE INDEX driver_earning_events_open_idx
  ON public.driver_earning_events (id) WHERE state IN ('waiting', 'failed');
CREATE INDEX driver_earning_events_list_idx ON public.driver_earning_events (organization_id, id DESC);
-- One piece of work is never paid twice at the same time, nor twice for the same attempt.
CREATE UNIQUE INDEX driver_earning_events_one_credit_idx
  ON public.driver_earning_events (organization_id, rule_kind, work_item_id) WHERE state = 'credited';
CREATE UNIQUE INDEX driver_earning_events_attempt_idx
  ON public.driver_earning_events (organization_id, rule_kind, work_item_id, attempt) WHERE attempt IS NOT NULL;
CREATE TRIGGER trg_driver_earning_events_set_updated_at BEFORE UPDATE ON public.driver_earning_events
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

ALTER TABLE public.driver_earning_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.driver_earning_events FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.driver_earning_events TO postgres;
CREATE POLICY driver_earning_events_service ON public.driver_earning_events FOR ALL TO service_role
  USING (true) WITH CHECK (true);

INSERT INTO public.table_contracts (
  table_schema, table_name, created_at_required, updated_at_required, audit_enabled, notes
) VALUES ('public', 'driver_earning_events', TRUE, TRUE, FALSE,
  'Reached only through the driver earnings functions. Every wallet entry is recorded in decision_log.');
INSERT INTO public.lookup_column_contracts (table_schema, table_name, column_name, lookup_category) VALUES
  ('public', 'driver_earning_events', 'rule_kind', 'driver_earning_kind'),
  ('public', 'driver_earning_events', 'state', 'driver_earning_state')
ON CONFLICT ON CONSTRAINT lookup_column_contracts_unique DO NOTHING;

-- Only adds a row, so a delivery never waits for the wallet job. If even that fails, the delivery still goes through
-- and the decision log says so.
CREATE FUNCTION public.note_driver_work_v1(
  p_organization_id uuid, p_rule_kind text, p_work_item_id uuid, p_finished boolean, p_driver_user_id uuid DEFAULT NULL
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
BEGIN
  IF p_finished THEN
    INSERT INTO public.driver_earning_events(organization_id, rule_kind, work_item_id, finished, driver_user_id,
      settings_version_id, occurred_at)
    SELECT p_organization_id, p_rule_kind, p_work_item_id, TRUE, p_driver_user_id, s.settings_version_id, clock_timestamp()
    FROM public.settings s
    WHERE s.category = 'driver_earnings_policy' AND s.scope_type = 'tenant' AND s.scope_id = p_organization_id
      AND s.cached_value->'enabled' = 'true'::jsonb;
  ELSE
    INSERT INTO public.driver_earning_events(organization_id, rule_kind, work_item_id, finished, occurred_at)
    SELECT p_organization_id, p_rule_kind, p_work_item_id, FALSE, clock_timestamp()
    WHERE EXISTS (SELECT 1 FROM public.driver_earning_events e WHERE e.organization_id = p_organization_id
      AND e.rule_kind = p_rule_kind AND e.work_item_id = p_work_item_id AND e.finished);
  END IF;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'driver_earning_not_noted % % %: %', p_rule_kind, p_work_item_id, SQLSTATE, SQLERRM;
  BEGIN
    PERFORM public.log_decision(
      p_organization_id := p_organization_id, p_decision_category := 'finance',
      p_resource_type := 'driver_earning', p_resource_id := p_work_item_id,
      p_decision_point := 'driver_earning_note', p_decision_outcome := 'failed',
      p_performed_by_system := 'note_driver_work_v1',
      p_decision_inputs := jsonb_build_object('rule_kind', p_rule_kind, 'finished', p_finished,
        'driver_user_id', p_driver_user_id, 'error_code', SQLSTATE));
  EXCEPTION WHEN OTHERS THEN NULL;
  END;
END;
$function$;
REVOKE ALL ON FUNCTION public.note_driver_work_v1(uuid, text, uuid, boolean, uuid)
  FROM PUBLIC, anon, authenticated, service_role;

-- A stop: the finalize step writes one shipment action for each accepted answer about the stop.
CREATE FUNCTION public.driver_work_from_stop_v1()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_stop record;
  v_visit_failed boolean;
BEGIN
  SELECT rs.id, rr.driver_user_id INTO v_stop
  FROM public.route_stops rs JOIN public.route_runs rr ON rr.id = rs.route_run_id
  WHERE rs.id::text = NEW.action_data->>'route_stop_id'
    AND rs.shipment_id = NEW.shipment_id AND rs.organization_id = NEW.organization_id;
  IF FOUND THEN
    -- The reasons the finalize step itself reads as an exception. A partial delivery is one of them, but is work done.
    v_visit_failed := NEW.canonical_status IN ('delivery_failed', 'pickup_failed', 'cancelled') OR EXISTS (
      SELECT 1 FROM public.lookup_values lv JOIN public.lookup_definitions ld ON ld.id = lv.lookup_definition_id
      WHERE ld.category = 'dispatch_exception_reason' AND lv.value = NEW.action_data->>'outcome_reason'
        AND lv.metadata->>'delivery_progress_kind' IS DISTINCT FROM 'partial');
    PERFORM public.note_driver_work_v1(NEW.organization_id, 'completed_stop', v_stop.id,
      NOT v_visit_failed, v_stop.driver_user_id);
  END IF;
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'driver_work_from_stop_v1 %: %', NEW.id, SQLERRM;
  RETURN NULL;
END;
$function$;
REVOKE ALL ON FUNCTION public.driver_work_from_stop_v1() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER trg_shipment_actions_driver_work_v1
  AFTER INSERT ON public.shipment_actions
  FOR EACH ROW WHEN (NEW.action_data ? 'stop_kind' AND NEW.action_data ? 'task_event_id')
  EXECUTE FUNCTION public.driver_work_from_stop_v1();

-- A shipment. This runs at the end of the transaction, when the stop that delivered it is on record.
CREATE FUNCTION public.driver_work_from_shipment_v1()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_delivery record;
  v_by_stop_now boolean;
BEGIN
  -- The stop that last delivered this shipment.
  SELECT rs.id AS stop_id, rr.driver_user_id, sa."timestamp" AS at, sa.created_at INTO v_delivery
  FROM public.shipment_actions sa
  JOIN public.route_stops rs ON rs.id::text = sa.action_data->>'route_stop_id' AND rs.shipment_id = sa.shipment_id
  JOIN public.route_runs rr ON rr.id = rs.route_run_id
  WHERE sa.shipment_id = NEW.id AND sa.organization_id = NEW.organization_id AND sa.canonical_status = 'delivered'
    AND sa.action_data ? 'stop_kind' AND sa.action_data ? 'task_event_id'
  ORDER BY sa."timestamp" DESC, sa.created_at DESC
  LIMIT 1;
  v_by_stop_now := COALESCE(v_delivery.created_at = now(), FALSE);

  IF NEW.status = 'delivered' THEN
    PERFORM public.note_driver_work_v1(NEW.organization_id, 'delivered_shipment', NEW.id, TRUE,
      CASE WHEN v_by_stop_now THEN v_delivery.driver_user_id ELSE NEW.driver_user_id END);
    -- A correction that is itself corrected gives the stop back to the driver who made it, unless the shipment is
    -- with somebody else now or a later visit failed.
    IF NOT v_by_stop_now AND v_delivery.stop_id IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM public.shipment_actions sa WHERE sa.shipment_id = NEW.id
         AND sa.action_data->>'route_stop_id' = v_delivery.stop_id::text AND sa.action_data ? 'task_event_id'
         AND sa."timestamp" > v_delivery.at)
       AND EXISTS (
         SELECT 1 FROM (
           SELECT e.finished FROM public.driver_earning_events e
           WHERE e.organization_id = NEW.organization_id AND e.rule_kind = 'completed_stop'
             AND e.work_item_id = v_delivery.stop_id ORDER BY e.id DESC LIMIT 1) latest
         WHERE NOT latest.finished)
       AND NEW.driver_user_id = (
         SELECT e.driver_user_id FROM public.driver_earning_events e
         WHERE e.organization_id = NEW.organization_id AND e.rule_kind = 'completed_stop'
           AND e.work_item_id = v_delivery.stop_id AND e.finished ORDER BY e.id DESC LIMIT 1) THEN
      PERFORM public.note_driver_work_v1(NEW.organization_id, 'completed_stop', v_delivery.stop_id, TRUE, NEW.driver_user_id);
    END IF;
  ELSE
    PERFORM public.note_driver_work_v1(NEW.organization_id, 'delivered_shipment', NEW.id, FALSE);
    IF v_delivery.stop_id IS NOT NULL THEN
      PERFORM public.note_driver_work_v1(NEW.organization_id, 'completed_stop', v_delivery.stop_id, FALSE);
    END IF;
  END IF;
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'driver_work_from_shipment_v1 %: %', NEW.id, SQLERRM;
  RETURN NULL;
END;
$function$;
REVOKE ALL ON FUNCTION public.driver_work_from_shipment_v1() FROM PUBLIC, anon, authenticated, service_role;
-- Console edits shipments through this role, which must reach every trigger of the table.
GRANT EXECUTE ON FUNCTION public.driver_work_from_shipment_v1() TO ui_rpc_executor;
CREATE CONSTRAINT TRIGGER trg_shipments_driver_work_v1
  AFTER UPDATE OF status ON public.shipments
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status AND 'delivered' IN (OLD.status, NEW.status))
  EXECUTE FUNCTION public.driver_work_from_shipment_v1();

CREATE FUNCTION public.driver_work_from_run_v1()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
BEGIN
  PERFORM public.note_driver_work_v1(NEW.organization_id, 'finished_run', NEW.id, NEW.status = 'completed', NEW.driver_user_id);
  RETURN NULL;
END;
$function$;
REVOKE ALL ON FUNCTION public.driver_work_from_run_v1() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER trg_route_runs_driver_work_v1
  AFTER UPDATE OF status ON public.route_runs
  FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status AND 'completed' IN (OLD.status, NEW.status))
  EXECUTE FUNCTION public.driver_work_from_run_v1();

-- 3. Wallet entries -----------------------------------------------------------------------------

CREATE FUNCTION public.apply_driver_earning_event_v1(p_event public.driver_earning_events)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_credit public.driver_earning_events%ROWTYPE;
  v_original public.finance_events%ROWTYPE;
  v_version public.settings_versions%ROWTYPE;
  v_rule jsonb;
  v_reason text;
  v_attempt integer;
  v_key text;
  v_resolution_id uuid;
  v_decision_id uuid;
  v_entry record;
BEGIN
  SELECT * INTO v_credit FROM public.driver_earning_events e
  WHERE e.organization_id = p_event.organization_id AND e.rule_kind = p_event.rule_kind
    AND e.work_item_id = p_event.work_item_id AND e.state = 'credited';

  IF NOT p_event.finished THEN
    IF v_credit.id IS NULL THEN
      UPDATE public.driver_earning_events SET state = 'settled', last_error = NULL WHERE id = p_event.id;
      RETURN;
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended(
      v_credit.organization_id::text || ':' || v_credit.driver_user_id::text || ':' || v_credit.currency, 0));
    -- The same lock as a reversal by hand.
    PERFORM pg_advisory_xact_lock(hashtextextended(
      format('ui_reverse_finance_event_v1:%s:%s', v_credit.organization_id, v_credit.finance_event_id), 0));
    SELECT * INTO STRICT v_original FROM public.finance_events fe
    WHERE fe.id = v_credit.finance_event_id AND fe.organization_id = v_credit.organization_id;
    SELECT fe.id AS finance_event_id INTO v_entry FROM public.finance_events fe
    WHERE fe.organization_id = v_original.organization_id AND fe.account_type = 'driver_wallet'
      AND fe.account_id = v_original.account_id AND fe.event_type = 'adjustment'
      AND fe.metadata->>'reverses_finance_event_id' = v_original.id::text
    LIMIT 1;
    IF NOT FOUND THEN
      v_decision_id := public.log_decision(
        p_organization_id := v_original.organization_id, p_decision_category := 'finance',
        p_resource_type := 'finance_event', p_resource_id := v_original.id,
        p_decision_point := 'driver_earning_reversal', p_decision_outcome := 'recorded',
        p_performed_by_system := 'process_driver_earnings_v1',
        p_decision_inputs := jsonb_build_object('rule_kind', p_event.rule_kind, 'work_item_id', p_event.work_item_id,
          'attempt', v_credit.attempt, 'driver_user_id', v_original.account_id, 'amount', v_original.amount,
          'currency', v_original.currency, 'undone_at', p_event.occurred_at),
        p_settings_resolution_id := v_original.settings_resolution_id);
      SELECT * INTO v_entry FROM public.record_finance_event_v1(jsonb_build_object(
        'organization_id', v_original.organization_id, 'event_type', 'adjustment', 'direction', 'out',
        'amount', v_original.amount, 'currency', v_original.currency, 'account_type', 'driver_wallet',
        'account_id', v_original.account_id, 'subject_type', v_original.subject_type,
        'subject_id', v_original.subject_id, 'decision_log_id', v_decision_id,
        'settings_resolution_id', v_original.settings_resolution_id,
        'idempotency_key', v_original.idempotency_key || ':reversal',
        'metadata', v_original.metadata || jsonb_build_object('reversal', TRUE,
          'reverses_finance_event_id', v_original.id, 'reverses_finance_occurred_at', v_original.occurred_at,
          'original_event_type', v_original.event_type, 'original_direction', v_original.direction)));
      IF NOT v_entry.created THEN
        RAISE EXCEPTION 'driver_earning_entry_exists' USING ERRCODE = '23505';
      END IF;
    END IF;
    UPDATE public.driver_earning_events SET state = 'reversed', reversal_finance_event_id = v_entry.finance_event_id
    WHERE id = v_credit.id;
    UPDATE public.driver_earning_events SET state = 'settled', last_error = NULL WHERE id = p_event.id;
    RETURN;
  END IF;

  SELECT * INTO v_version FROM public.settings_versions sv
  WHERE sv.id = p_event.settings_version_id AND sv.category = 'driver_earnings_policy'
    AND sv.scope_type = 'tenant' AND sv.scope_id = p_event.organization_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'driver_earning_rules_not_found' USING ERRCODE = 'P0002';
  END IF;
  SELECT rule INTO v_rule FROM jsonb_array_elements(v_version.value->'rules') rule WHERE rule->>'kind' = p_event.rule_kind;
  v_reason := CASE
    WHEN v_credit.id IS NOT NULL THEN 'already_paid'
    WHEN v_rule IS NULL THEN 'no_rule'
    WHEN v_rule ? 'starts_on' AND (v_rule->>'starts_on')::date > (p_event.occurred_at
      AT TIME ZONE COALESCE(public.organization_timezone_v1(p_event.organization_id), 'UTC'))::date THEN 'before_start'
    WHEN NOT EXISTS (SELECT 1 FROM public.driver_profiles d WHERE d.user_id = p_event.driver_user_id
      AND d.organization_id = p_event.organization_id) THEN 'no_driver'
    WHEN v_rule->>'currency' IS DISTINCT FROM public.shipment_create_currency_v1(p_event.organization_id)
      THEN 'currency_changed'
  END;
  IF v_reason IS NOT NULL THEN
    UPDATE public.driver_earning_events SET state = 'not_paid', reason = v_reason, last_error = NULL WHERE id = p_event.id;
    RETURN;
  END IF;

  SELECT COALESCE(max(e.attempt), 0) + 1 INTO v_attempt FROM public.driver_earning_events e
  WHERE e.organization_id = p_event.organization_id AND e.rule_kind = p_event.rule_kind
    AND e.work_item_id = p_event.work_item_id;
  v_key := format('driver-earning:%s:%s:%s', p_event.rule_kind, p_event.work_item_id, v_attempt);
  PERFORM pg_advisory_xact_lock(hashtextextended(
    p_event.organization_id::text || ':' || p_event.driver_user_id::text || ':' || (v_rule->>'currency'), 0));
  v_resolution_id := public.log_settings_resolution(
    p_organization_id := p_event.organization_id, p_category := 'driver_earnings_policy',
    p_winning_scope_type := v_version.scope_type, p_winning_scope_id := v_version.scope_id,
    p_winning_settings_id := (SELECT s.id FROM public.settings s WHERE s.category = 'driver_earnings_policy'
      AND s.scope_type = 'tenant' AND s.scope_id = p_event.organization_id),
    p_winning_settings_version_id := v_version.id, p_winning_version := v_version.version,
    p_scope_path := jsonb_build_array(jsonb_build_object('scope_type', 'tenant', 'scope_id', p_event.organization_id)),
    p_inputs := jsonb_build_object('rule_kind', p_event.rule_kind, 'work_item_id', p_event.work_item_id));
  v_decision_id := public.log_decision(
    p_organization_id := p_event.organization_id, p_decision_category := 'finance',
    p_resource_type := 'user', p_resource_id := p_event.driver_user_id,
    p_decision_point := 'driver_earning', p_decision_outcome := 'recorded',
    p_performed_by_system := 'process_driver_earnings_v1',
    p_decision_inputs := jsonb_build_object('rule', v_rule, 'work_item_id', p_event.work_item_id, 'attempt', v_attempt,
      'finished_at', p_event.occurred_at, 'settings_version_id', v_version.id, 'settings_version', v_version.version),
    p_settings_resolution_id := v_resolution_id);
  -- The subject is not the shipment, so no client or cash report can take this for money of the shipment.
  SELECT * INTO v_entry FROM public.record_finance_event_v1(jsonb_build_object(
    'organization_id', p_event.organization_id, 'event_type', 'driver_earning', 'direction', 'in',
    'amount', v_rule->>'amount', 'currency', v_rule->>'currency', 'account_type', 'driver_wallet',
    'account_id', p_event.driver_user_id, 'subject_type', 'driver_earning', 'subject_id', p_event.work_item_id,
    'decision_log_id', v_decision_id, 'settings_resolution_id', v_resolution_id, 'idempotency_key', v_key,
    'metadata', jsonb_build_object('rule_kind', p_event.rule_kind, 'work_item_id', p_event.work_item_id,
      'attempt', v_attempt, 'finished_at', p_event.occurred_at, 'settings_version_id', v_version.id,
      'settings_version', v_version.version)));
  IF NOT v_entry.created THEN
    RAISE EXCEPTION 'driver_earning_entry_exists' USING ERRCODE = '23505';
  END IF;
  UPDATE public.driver_earning_events SET state = 'credited', reason = NULL, attempt = v_attempt,
    amount = (v_rule->>'amount')::numeric, currency = v_rule->>'currency',
    finance_event_id = v_entry.finance_event_id, last_error = NULL
  WHERE id = p_event.id;
END;
$function$;
REVOKE ALL ON FUNCTION public.apply_driver_earning_event_v1(public.driver_earning_events)
  FROM PUBLIC, anon, authenticated, service_role;

-- Oldest first; an item's later rows wait for its earlier ones. One caller at a time, so wallet locks never cross.
CREATE FUNCTION public.process_driver_earnings_v1(p_organization_id uuid DEFAULT NULL, p_limit integer DEFAULT 500)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_event public.driver_earning_events%ROWTYPE;
  v_done integer := 0;
  v_failed integer := 0;
  v_message text;
BEGIN
  IF p_organization_id IS NULL THEN
    IF NOT pg_try_advisory_xact_lock(hashtextextended('process_driver_earnings_v1', 0)) THEN
      RETURN jsonb_build_object('status', 'busy');
    END IF;
  ELSE
    PERFORM pg_advisory_xact_lock(hashtextextended('process_driver_earnings_v1', 0));
  END IF;
  WHILE v_done + v_failed < LEAST(GREATEST(COALESCE(p_limit, 500), 1), 2000) LOOP
    SELECT e.* INTO v_event FROM public.driver_earning_events e
    WHERE e.state IN ('waiting', 'failed') AND e.next_try_at <= clock_timestamp()
      AND (p_organization_id IS NULL OR e.organization_id = p_organization_id)
      AND NOT EXISTS (SELECT 1 FROM public.driver_earning_events earlier
        WHERE earlier.organization_id = e.organization_id AND earlier.rule_kind = e.rule_kind
          AND earlier.work_item_id = e.work_item_id AND earlier.id < e.id AND earlier.state IN ('waiting', 'failed'))
    ORDER BY e.id LIMIT 1;
    EXIT WHEN NOT FOUND;
    BEGIN
      PERFORM public.apply_driver_earning_event_v1(v_event);
      v_done := v_done + 1;
    EXCEPTION WHEN OTHERS THEN
      v_message := left(SQLSTATE || ' ' || SQLERRM, 500);
      v_failed := v_failed + 1;
      UPDATE public.driver_earning_events SET state = 'failed', failures = failures + 1, last_error = v_message,
        next_try_at = clock_timestamp() + LEAST(interval '1 minute' * power(2, LEAST(v_event.failures, 10)), interval '6 hours')
      WHERE id = v_event.id;
    END;
  END LOOP;
  RETURN jsonb_build_object('status', 'done', 'processed', v_done, 'failed', v_failed);
END;
$function$;
REVOKE ALL ON FUNCTION public.process_driver_earnings_v1(uuid, integer) FROM PUBLIC, anon, authenticated, service_role;
SELECT cron.schedule('driver_earnings_tick', '* * * * *', 'SELECT public.process_driver_earnings_v1()');

-- 4. What people see ----------------------------------------------------------------------------

-- What a wallet entry is, for the breakdown in Console and in the driver app.
CREATE FUNCTION public.driver_wallet_entry_key_v1(p_event_type text, p_metadata jsonb)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path TO public, pg_temp
AS $function$
  SELECT CASE
    WHEN p_event_type = 'driver_earning' THEN 'earning_' || COALESCE(p_metadata->>'rule_kind', 'other')
    WHEN p_event_type = 'adjustment' AND p_metadata->>'original_event_type' = 'driver_earning' THEN 'earning_taken_back'
    ELSE p_event_type
  END;
$function$;
REVOKE ALL ON FUNCTION public.driver_wallet_entry_key_v1(text, jsonb) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.ui_driver_earnings_v1(p_limit integer DEFAULT 500)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_org constant uuid := public.current_user_org_id();
  v_limit constant integer := LEAST(GREATEST(COALESCE(p_limit, 500), 1), 1000);
BEGIN
  IF auth.uid() IS NULL OR v_org IS NULL OR public.current_user_scope_type() IS DISTINCT FROM 'tenant' THEN
    RAISE EXCEPTION 'driver_earnings_forbidden' USING ERRCODE = '42501';
  END IF;
  PERFORM public.assert_capability_v1('finance.read', 'tenant', v_org);
  RETURN jsonb_build_object(
    'organization_id', v_org,
    'currency', public.shipment_create_currency_v1(v_org),
    'policy', (SELECT sv.value || jsonb_build_object('version', sv.version, 'changed_at', sv.created_at,
        'changed_by_name', (SELECT u.full_name FROM public.users u WHERE u.id = sv.requested_by AND u.organization_id = v_org))
      FROM public.settings s JOIN public.settings_versions sv ON sv.id = s.settings_version_id AND sv.scope_hash = s.scope_hash
      WHERE s.category = 'driver_earnings_policy' AND s.scope_type = 'tenant' AND s.scope_id = v_org),
    'failed', (SELECT count(*) FROM public.driver_earning_events e WHERE e.organization_id = v_org AND e.state = 'failed'),
    -- An undone piece of work shows as "taken back" on its own row; it has a row only when that failed.
    'total', (SELECT count(*) FROM public.driver_earning_events e
      WHERE e.organization_id = v_org AND (e.finished OR e.state = 'failed')),
    'items', (SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'id', page.id::text, 'kind', page.rule_kind, 'finished', page.finished, 'state', page.state,
        'reason', page.reason, 'occurred_at', page.occurred_at, 'amount', page.amount::text, 'currency', page.currency,
        'driver_name', COALESCE(NULLIF(btrim(u.full_name), ''), u.email), 'driver_code', dp.driver_code,
        'tracking_number', sh.tracking_number, 'run_date', rr.planned_date
      ) ORDER BY (page.state = 'failed') DESC, page.id DESC), '[]'::jsonb)
      FROM (SELECT e.* FROM public.driver_earning_events e
        WHERE e.organization_id = v_org AND (e.finished OR e.state = 'failed')
        ORDER BY (e.state = 'failed') DESC, e.id DESC LIMIT v_limit) page
      LEFT JOIN public.route_stops rs ON page.rule_kind = 'completed_stop' AND rs.id = page.work_item_id AND rs.organization_id = v_org
      LEFT JOIN public.shipments sh ON sh.organization_id = v_org
        AND sh.id = CASE page.rule_kind WHEN 'delivered_shipment' THEN page.work_item_id ELSE rs.shipment_id END
      LEFT JOIN public.route_runs rr ON page.rule_kind = 'finished_run' AND rr.id = page.work_item_id AND rr.organization_id = v_org
      LEFT JOIN public.users u ON u.id = page.driver_user_id AND u.organization_id = v_org
      LEFT JOIN LATERAL (SELECT d.driver_code FROM public.driver_profiles d
        WHERE d.user_id = page.driver_user_id AND d.organization_id = v_org LIMIT 1) dp ON TRUE));
END;
$function$;

CREATE FUNCTION public.ui_driver_wallet_breakdown_v1(p_driver_user_id uuid, p_currency text)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_org constant uuid := public.current_user_org_id();
BEGIN
  IF auth.uid() IS NULL OR v_org IS NULL OR public.current_user_scope_type() IS DISTINCT FROM 'tenant' THEN
    RAISE EXCEPTION 'driver_earnings_forbidden' USING ERRCODE = '42501';
  END IF;
  PERFORM public.assert_capability_v1('finance.read', 'tenant', v_org);
  RETURN (SELECT COALESCE(jsonb_agg(jsonb_build_object('key', part.key, 'count', part.entries, 'amount', part.amount::text)
      ORDER BY part.key), '[]'::jsonb)
    FROM (
      SELECT public.driver_wallet_entry_key_v1(fe.event_type, fe.metadata) AS key, count(*) AS entries,
        sum(CASE fe.direction WHEN 'in' THEN fe.amount ELSE -fe.amount END) AS amount
      FROM public.finance_events fe
      WHERE fe.organization_id = v_org AND fe.account_type = 'driver_wallet' AND fe.account_id = p_driver_user_id
        AND upper(fe.currency) = upper(btrim(p_currency))
      GROUP BY 1) part);
END;
$function$;

-- Tries the failed rows of the caller's organization again now.
CREATE FUNCTION public.ui_retry_driver_earnings_v1()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_org constant uuid := public.current_user_org_id();
  v_result jsonb;
BEGIN
  IF auth.uid() IS NULL OR v_org IS NULL OR public.current_user_scope_type() IS DISTINCT FROM 'tenant' THEN
    RAISE EXCEPTION 'driver_earnings_forbidden' USING ERRCODE = '42501';
  END IF;
  PERFORM public.assert_capability_v1('finance.write', 'tenant', v_org);
  -- Taken here too, so the rows below are not in the hands of the job.
  PERFORM pg_advisory_xact_lock(hashtextextended('process_driver_earnings_v1', 0));
  UPDATE public.driver_earning_events SET next_try_at = now() WHERE organization_id = v_org AND state = 'failed';
  v_result := public.process_driver_earnings_v1(v_org, 200);
  PERFORM public.log_decision(
    p_organization_id := v_org, p_decision_category := 'finance', p_resource_type := 'organization',
    p_resource_id := v_org, p_decision_point := 'driver_earnings_retry', p_decision_outcome := 'recorded',
    p_performed_by_system := 'ui_retry_driver_earnings_v1',
    p_decision_inputs := v_result || jsonb_build_object('actor_user_id', auth.uid()));
  RETURN v_result || jsonb_build_object('still_failed', (SELECT count(*) FROM public.driver_earning_events e
    WHERE e.organization_id = v_org AND e.state = 'failed'));
END;
$function$;

CREATE FUNCTION api.ui_driver_earnings_v1(p_limit integer DEFAULT 500)
RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER SET search_path TO public, extensions, pg_temp
AS $function$ SELECT public.ui_driver_earnings_v1(p_limit); $function$;
CREATE FUNCTION api.ui_driver_wallet_breakdown_v1(p_driver_user_id uuid, p_currency text)
RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER SET search_path TO public, extensions, pg_temp
AS $function$ SELECT public.ui_driver_wallet_breakdown_v1(p_driver_user_id, p_currency); $function$;
CREATE FUNCTION api.ui_retry_driver_earnings_v1()
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO public, extensions, pg_temp
AS $function$ SELECT public.ui_retry_driver_earnings_v1(); $function$;

REVOKE ALL ON FUNCTION public.ui_driver_earnings_v1(integer) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.ui_driver_wallet_breakdown_v1(uuid, text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.ui_retry_driver_earnings_v1() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION api.ui_driver_earnings_v1(integer) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION api.ui_driver_wallet_breakdown_v1(uuid, text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION api.ui_retry_driver_earnings_v1() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.ui_driver_earnings_v1(integer) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.ui_driver_wallet_breakdown_v1(uuid, text) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.ui_retry_driver_earnings_v1() TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.ui_driver_earnings_v1(integer) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.ui_driver_wallet_breakdown_v1(uuid, text) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.ui_retry_driver_earnings_v1() TO authenticated, service_role;

-- Same as 20261226190110, but entries are grouped by what they are, carry their count, keep their decimals, and
-- pay that was taken back leaves the week's total.
CREATE OR REPLACE FUNCTION public.compute_fieldops_wallet_summary_v1(p_organization_id uuid, p_user_id uuid, p_currency text DEFAULT NULL::text)
RETURNS jsonb
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_currency TEXT := COALESCE(upper(NULLIF(btrim(p_currency), '')), public.shipment_create_currency_v1(p_organization_id));
  v_wallet JSONB;
  v_week_to_date NUMERIC := 0;
  v_breakdown JSONB := '[]'::jsonb;
BEGIN
  IF p_organization_id IS NULL OR p_user_id IS NULL THEN
    RETURN jsonb_build_object(
      'ledger_balance_sar', 0,
      'pending_withdrawal_sar', 0,
      'available_sar', 0,
      'week_to_date_sar', 0,
      'breakdown', '[]'::jsonb
    );
  END IF;
  v_wallet := public.compute_driver_wallet_summary_v1(p_organization_id, p_user_id, v_currency);

  SELECT COALESCE(sum(CASE fe.direction WHEN 'in' THEN fe.amount ELSE -fe.amount END), 0)
    INTO v_week_to_date
    FROM public.finance_events fe
   WHERE fe.organization_id = p_organization_id
     AND fe.account_type = 'driver_wallet'
     AND fe.account_id = p_user_id
     AND (fe.direction = 'in' OR public.driver_wallet_entry_key_v1(fe.event_type, fe.metadata) = 'earning_taken_back')
     AND upper(fe.currency) = v_currency
     AND fe.occurred_at >= date_trunc('week', now());

  SELECT COALESCE(
           jsonb_agg(
             jsonb_build_object(
               'id', 'finance-' || row.entry_key,
               'label', initcap(replace(row.entry_key, '_', ' ')),
               'meta', row.event_count::text || CASE WHEN row.event_count = 1 THEN ' event' ELSE ' events' END,
               'count', row.event_count,
               'sar', trim_scale(row.amount_sar)
             )
             ORDER BY row.entry_key
           ),
           '[]'::jsonb
         )
    INTO v_breakdown
    FROM (
      SELECT
        public.driver_wallet_entry_key_v1(fe.event_type, fe.metadata) AS entry_key,
        count(*) AS event_count,
        sum(CASE fe.direction WHEN 'in' THEN fe.amount ELSE -fe.amount END) AS amount_sar
      FROM public.finance_events fe
      WHERE fe.organization_id = p_organization_id
        AND fe.account_type = 'driver_wallet'
        AND fe.account_id = p_user_id
        AND upper(fe.currency) = v_currency
        AND fe.occurred_at >= date_trunc('day', now())
      GROUP BY 1
    ) row;

  RETURN jsonb_build_object(
    'currency', v_currency,
    'ledger_balance_sar', trunc((v_wallet->>'balance')::numeric)::int,
    'pending_withdrawal_sar', round((v_wallet->>'reserved_withdrawal')::numeric)::int,
    'available_sar', trunc((v_wallet->>'available')::numeric)::int,
    'week_to_date_sar', trunc(v_week_to_date)::int,
    'breakdown', v_breakdown
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.compute_fieldops_wallet_summary_v1(uuid, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.compute_fieldops_wallet_summary_v1(uuid, uuid, text) TO service_role;

-- The sealed list of what ui_rpc_executor may do names the shipment trigger function granted above.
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
    FROM unnest(ARRAY['public.driver_work_from_shipment_v1()']) signature;

  INSERT INTO public.marketplace_review_readback_state_v1(key, value)
  VALUES ('driver_earnings_v1', jsonb_build_object('predecessor_seal', v_seal,
    'plan_before', v_before, 'plan_after', v_after, 'added', v_added));
  UPDATE public.marketplace_review_readback_state_v1 SET value = (
    SELECT jsonb_agg(entry ORDER BY entry->>'object_kind', (entry->>'object_id')::oid,
      entry->>'privilege', entry->>'column_name')
    FROM jsonb_array_elements(value || v_added) entry
  ) WHERE key IN ('plan_before', 'plan_after');

  IF (SELECT jsonb_agg(to_jsonb(p) ORDER BY object_kind, object_id, privilege, column_name)
        FROM public.ui_rpc_executor_privilege_plan_v1() p)
     IS DISTINCT FROM (SELECT value FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_after') THEN
    RAISE EXCEPTION 'Unexpected privilege change for driver earnings';
  END IF;

  SELECT encode(sha256(convert_to(jsonb_object_agg(key, value ORDER BY key)::text, 'UTF8')), 'hex')
    INTO v_digest FROM public.marketplace_review_readback_state_v1;
  EXECUTE format('COMMENT ON TABLE public.marketplace_review_readback_state_v1 IS %L',
    'marketplace_review_readback_state_v1:sha256:' || v_digest);
END;
$receipt$;

COMMIT;
