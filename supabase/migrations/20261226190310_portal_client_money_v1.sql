-- Cash, payout statements and invoices for the client or sender they belong to.
-- Five reads return named columns only. They need client_statements.read or client_invoices.read, take the
-- client or sender from the session, and never return finance events, drivers, branches or another client's rows.
-- The prior release keeps working: only new functions, and drafts leave the client and sender invoice reads.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

-- Caller scope for these reads. Exactly one of client_id and sender_id is set.
CREATE OR REPLACE FUNCTION public.client_money_scope_v1(
  p_resource text,
  OUT organization_id uuid,
  OUT client_id uuid,
  OUT sender_id uuid
)
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_scope TEXT := public.current_user_scope_type();
BEGIN
  organization_id := public.current_user_org_id();
  IF auth.uid() IS NULL OR organization_id IS NULL THEN
    RAISE EXCEPTION 'client_money: authentication_required' USING ERRCODE = '42501';
  END IF;
  IF v_scope = 'client' THEN
    client_id := public.current_user_client_id();
  ELSIF v_scope = 'sender' THEN
    sender_id := public.current_user_sender_id();
  END IF;
  IF client_id IS NULL AND sender_id IS NULL THEN
    RAISE EXCEPTION 'client_money: client_scope_required' USING ERRCODE = '42501';
  END IF;
  IF NOT public.user_has_resource_capability_v1(p_resource, 'read') THEN
    RAISE EXCEPTION 'client_money: capability_denied' USING ERRCODE = '42501';
  END IF;
END;
$function$;
REVOKE ALL ON FUNCTION public.client_money_scope_v1(text) FROM PUBLIC, anon, authenticated, service_role;

-- Statements a client or sender may see: the operator approved or posted them, and they name that client or
-- sender. Branch, driver shift and contractor batches are the operator's own records.
CREATE OR REPLACE FUNCTION public.client_statements_visible_v1(p_organization_id uuid, p_client_id uuid, p_sender_id uuid)
 RETURNS TABLE(id uuid, kind text, status text, sender_id uuid, period_start_at timestamptz, period_end_at timestamptz, created_at timestamptz, updated_at timestamptz)
 LANGUAGE sql
 STABLE
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
  SELECT sb.id, sb.kind, sb.status, sb.sender_id, sb.window_start_at, sb.window_end_at, sb.created_at, sb.updated_at
    FROM public.settlement_batches sb
   WHERE sb.organization_id = p_organization_id
     AND sb.kind IN ('cod', 'payout')
     AND sb.scope_type IN ('client_cycle', 'accounting_period')
     AND sb.status IN ('approved', 'posted')
     AND CASE
           WHEN p_sender_id IS NOT NULL THEN sb.sender_id = p_sender_id
           WHEN p_client_id IS NOT NULL THEN
             COALESCE(sb.client_id, p_client_id) = p_client_id
             AND (sb.sender_id IS NULL AND sb.client_id IS NOT NULL
               OR EXISTS (SELECT 1 FROM public.senders s WHERE s.id = sb.sender_id AND s.client_id = p_client_id))
           ELSE FALSE
         END;
$function$;
REVOKE ALL ON FUNCTION public.client_statements_visible_v1(uuid, uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;

-- Lines of visible statements, one per real movement of the client's money.
-- * An event about a shipment counts only when that shipment is in the caller's scope.
-- * A reversal (ui_reverse_finance_event_v1) is an adjustment that copies the original's metadata; it counts as
--   the original's type with the opposite sign.
-- * A transfer writes one event per side under one transfer_id; only the side on the client or sender account counts.
CREATE OR REPLACE FUNCTION public.client_statement_events_v1(p_organization_id uuid, p_client_id uuid, p_sender_id uuid, p_statement_ids uuid[])
 RETURNS TABLE(statement_id uuid, line_kind text, amount numeric, currency text, occurred_at timestamptz, shipment_id uuid, tracking_number text, client_reference_number text, is_reversal boolean)
 LANGUAGE sql
 STABLE
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
  WITH event AS (
    SELECT link.settlement_batch_id, fe.id, fe.subject_type, fe.subject_id, fe.account_type, fe.account_id, fe.metadata,
           fe.amount, upper(btrim(fe.currency)) AS currency, fe.occurred_at,
           kind.is_reversal,
           lower(CASE WHEN kind.is_reversal THEN COALESCE(fe.metadata->>'original_event_type', '') ELSE fe.event_type END) AS event_type
      FROM public.settlement_batch_finance_events link
      JOIN public.finance_events fe
        ON fe.organization_id = link.organization_id
       AND fe.id = link.finance_event_id
       AND fe.occurred_at = link.finance_occurred_at
     CROSS JOIN LATERAL (SELECT lower(fe.event_type) = 'adjustment'
        AND NULLIF(fe.metadata->>'reverses_finance_event_id', '') IS NOT NULL AS is_reversal) kind
     WHERE link.organization_id = p_organization_id
       AND link.settlement_batch_id = ANY (p_statement_ids)
  ), line AS (
    SELECT event.*, sh.id AS shipment_id, sh.tracking_number, sh.client_reference_number,
           row_number() OVER (
             PARTITION BY event.settlement_batch_id, event.event_type, event.is_reversal,
                          COALESCE(NULLIF(event.metadata->>'transfer_id', ''), event.id::text)
             ORDER BY (event.metadata->>'side' = 'to') DESC NULLS LAST, event.id) AS leg
      FROM event
      LEFT JOIN public.shipments sh
        ON event.subject_type = 'shipment'
       AND sh.id = event.subject_id
       AND sh.organization_id = p_organization_id
       AND CASE WHEN p_sender_id IS NOT NULL THEN sh.sender_id = p_sender_id ELSE sh.client_id = p_client_id END
     WHERE (event.event_type IN ('cod_collected', 'fee', 'charge', 'tax', 'refund', 'payout')
            OR (event.event_type = 'adjustment' AND event.metadata->>'adjustment_type' = 'cod_collected_amount'))
       AND (event.subject_type IS DISTINCT FROM 'shipment' OR sh.id IS NOT NULL)
       AND (NULLIF(event.metadata->>'transfer_id', '') IS NULL
         OR (lower(event.account_type) = 'client' AND (event.account_id IS NULL
              OR event.account_id = COALESCE(p_client_id, (SELECT s.client_id FROM public.senders s WHERE s.id = p_sender_id))))
         OR (lower(event.account_type) = 'sender' AND (event.account_id IS NULL
              OR EXISTS (SELECT 1 FROM public.senders s WHERE s.id = event.account_id
                          AND CASE WHEN p_sender_id IS NOT NULL THEN s.id = p_sender_id ELSE s.client_id = p_client_id END))))
  )
  SELECT line.settlement_batch_id,
         CASE WHEN line.event_type IN ('fee', 'charge', 'tax') THEN 'fee' ELSE line.event_type END,
         CASE WHEN line.is_reversal THEN -1 ELSE 1 END
           * CASE WHEN line.event_type = 'adjustment'
                  THEN COALESCE(NULLIF(line.metadata->>'adjustment_amount', '')::numeric, 0)
                  ELSE line.amount END,
         line.currency, line.occurred_at, line.shipment_id, line.tracking_number, line.client_reference_number, line.is_reversal
    FROM line
   WHERE line.leg = 1;
$function$;
REVOKE ALL ON FUNCTION public.client_statement_events_v1(uuid, uuid, uuid, uuid[]) FROM PUBLIC, anon, authenticated, service_role;

-- Whether money really went out: the statement is posted and, in that currency, its payouts are not reversed.
-- A payout statement may be posted without a payout event; a cash batch without one only closed the cash count.
CREATE OR REPLACE FUNCTION public.client_statement_paid_v1(p_status text, p_kind text, p_payouts bigint, p_payout_total numeric)
 RETURNS boolean
 LANGUAGE sql
 IMMUTABLE
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
  SELECT COALESCE(p_status = 'posted'
    AND CASE WHEN COALESCE(p_payouts, 0) > 0 THEN p_payout_total > 0 ELSE p_kind = 'payout' END, FALSE);
$function$;
REVOKE ALL ON FUNCTION public.client_statement_paid_v1(text, text, bigint, numeric) FROM PUBLIC, anon, authenticated, service_role;

-------------------------------------------------------------------------------
-- 1) Cash on delivery, one row per shipment and currency.
-------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.client_cash_list_v1(p_input jsonb DEFAULT '{}'::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_input JSONB := CASE WHEN jsonb_typeof(p_input) = 'object' THEN p_input ELSE '{}'::jsonb END;
  v_scope RECORD;
  v_search TEXT := upper(NULLIF(btrim(COALESCE(v_input->>'search', '')), ''));
  v_state TEXT := NULLIF(v_input->>'state', '');
  v_limit INT;
  v_offset INT;
  v_result JSONB;
BEGIN
  SELECT * INTO v_scope FROM public.client_money_scope_v1('client_statements');
  IF COALESCE(v_state, 'awaiting') NOT IN ('awaiting', 'collected', 'difference', 'paid_out')
     OR COALESCE(v_input->>'limit', '50') !~ '^[0-9]{1,4}$'
     OR COALESCE(v_input->>'offset', '0') !~ '^[0-9]{1,8}$' THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'invalid_request'));
  END IF;
  v_limit := LEAST(GREATEST(COALESCE(v_input->>'limit', '50')::INT, 1), 200);
  v_offset := COALESCE(v_input->>'offset', '0')::INT;

  WITH scoped AS MATERIALIZED (
    SELECT s.id, s.tracking_number, s.client_reference_number, s.status, s.sender_id,
           s.cod_amount, s.cod_currency, s.created_at
      FROM public.shipments s
     WHERE s.organization_id = v_scope.organization_id
       AND ((v_scope.sender_id IS NOT NULL AND s.sender_id = v_scope.sender_id)
         OR (v_scope.sender_id IS NULL AND s.client_id = v_scope.client_id))
  ), payment AS (
    SELECT DISTINCT ON (sa.shipment_id)
           sa.shipment_id, sa.payment_expected_amount, sa.payment_collected_amount, sa.payment_collection_method,
           sa.payment_currency, sa."timestamp" AS collected_at
      FROM public.shipment_actions sa
      JOIN scoped ON scoped.id = sa.shipment_id
     WHERE sa.payment_expected_amount IS NOT NULL
        OR sa.payment_collected_amount IS NOT NULL
        OR sa.payment_collection_outcome IS NOT NULL
     ORDER BY sa.shipment_id, (sa.payment_collected_amount IS NOT NULL) DESC, sa."timestamp" DESC NULLS LAST, sa.id
  ), adjustment AS (
    -- Corrections of the collected amount and reversals, per currency. A reversed collection counts only against
    -- cash recorded on the shipment; the finance event itself is never added on top of it.
    SELECT fe.subject_id AS shipment_id, upper(btrim(fe.currency)) AS currency,
           sum(CASE WHEN kind.is_reversal THEN -1 ELSE 1 END
             * CASE WHEN fe.metadata->>'adjustment_type' = 'cod_collected_amount'
                    THEN COALESCE(NULLIF(fe.metadata->>'adjustment_amount', '')::numeric, 0) ELSE fe.amount END) AS amount
      FROM public.finance_events fe
      JOIN scoped ON scoped.id = fe.subject_id
      LEFT JOIN payment p ON p.shipment_id = fe.subject_id
     CROSS JOIN LATERAL (SELECT NULLIF(fe.metadata->>'reverses_finance_event_id', '') IS NOT NULL AS is_reversal) kind
     WHERE fe.organization_id = v_scope.organization_id
       AND fe.subject_type = 'shipment'
       AND fe.event_type = 'adjustment'
       AND (fe.metadata->>'adjustment_type' = 'cod_collected_amount'
         OR (kind.is_reversal AND fe.metadata->>'original_event_type' = 'cod_collected' AND p.payment_collected_amount > 0))
     GROUP BY fe.subject_id, upper(btrim(fe.currency))
  ), visible AS MATERIALIZED (
    SELECT * FROM public.client_statements_visible_v1(v_scope.organization_id, v_scope.client_id, v_scope.sender_id)
  ), line AS MATERIALIZED (
    SELECT * FROM public.client_statement_events_v1(v_scope.organization_id, v_scope.client_id, v_scope.sender_id,
      COALESCE((SELECT array_agg(visible.id) FROM visible), '{}'))
  ), payout AS (
    SELECT line.statement_id, line.currency, sum(line.amount) AS total
      FROM line WHERE line.line_kind = 'payout' GROUP BY line.statement_id, line.currency
  ), cod_line AS (
    -- Only the shipment's own cash puts it on a statement; a fee about the same shipment does not.
    SELECT line.shipment_id, line.currency, line.statement_id, visible.created_at, sum(line.amount) AS amount,
           public.client_statement_paid_v1(visible.status, visible.kind,
             (SELECT count(*) FROM payout WHERE payout.statement_id = visible.id), max(payout.total)) AS paid
      FROM line
      JOIN visible ON visible.id = line.statement_id
      LEFT JOIN payout ON payout.statement_id = line.statement_id AND payout.currency = line.currency
     WHERE line.shipment_id IS NOT NULL AND line.line_kind IN ('cod_collected', 'adjustment')
     GROUP BY line.shipment_id, line.currency, line.statement_id, visible.id, visible.status, visible.kind, visible.created_at
  ), statement AS (
    SELECT cod_line.shipment_id, cod_line.currency,
           (array_agg(cod_line.statement_id ORDER BY cod_line.paid DESC, cod_line.created_at DESC, cod_line.statement_id))[1] AS statement_id,
           COALESCE(sum(cod_line.amount) FILTER (WHERE cod_line.paid), 0) AS paid
      FROM cod_line GROUP BY cod_line.shipment_id, cod_line.currency
  ), money AS (
    -- One row per shipment in its own currency, and one more for a correction made in another currency.
    SELECT s.id, own.currency, TRUE AS is_own
      FROM scoped s
      LEFT JOIN payment p ON p.shipment_id = s.id
     CROSS JOIN LATERAL (SELECT upper(btrim(COALESCE(p.payment_currency, s.cod_currency))) AS currency) own
    UNION ALL
    SELECT s.id, a.currency, FALSE
      FROM adjustment a
      JOIN scoped s ON s.id = a.shipment_id
      LEFT JOIN payment p ON p.shipment_id = s.id
     WHERE a.currency IS DISTINCT FROM upper(btrim(COALESCE(p.payment_currency, s.cod_currency)))
  ), amounts AS (
    SELECT s.id, s.tracking_number, s.client_reference_number, s.status AS shipment_status, sender.name AS sender_name,
           s.created_at, p.collected_at, p.payment_collection_method AS method, m.currency, own.expected,
           CASE WHEN own.collected IS NOT NULL OR a.amount IS NOT NULL
                THEN COALESCE(own.collected, 0) + COALESCE(a.amount, 0) END AS collected,
           a.amount AS adjustment, st.statement_id, COALESCE(st.paid, 0) AS paid
      FROM money m
      JOIN scoped s ON s.id = m.id
      LEFT JOIN payment p ON p.shipment_id = s.id
     CROSS JOIN LATERAL (SELECT CASE WHEN m.is_own THEN COALESCE(p.payment_expected_amount, s.cod_amount, 0) ELSE 0 END AS expected,
                                CASE WHEN m.is_own THEN p.payment_collected_amount END AS collected) own
      LEFT JOIN adjustment a ON a.shipment_id = s.id AND a.currency = m.currency
      LEFT JOIN statement st ON st.shipment_id = s.id AND st.currency = m.currency
      LEFT JOIN public.senders sender ON sender.id = s.sender_id
     WHERE own.expected > 0
        OR COALESCE(own.collected, 0) > 0
        OR (m.is_own AND COALESCE(s.cod_amount, 0) > 0)
        OR a.amount IS NOT NULL
  ), rows AS MATERIALIZED (
    SELECT amounts.*,
           CASE
             WHEN collected IS NULL THEN 'awaiting'
             WHEN paid > 0 AND paid >= collected THEN 'paid_out'
             WHEN collected <> expected THEN 'difference'
             ELSE 'collected'
           END AS state
      FROM amounts
     -- Cash is no longer expected on a cancelled or returned shipment.
     WHERE collected IS NOT NULL OR shipment_status NOT IN ('cancelled', 'canceled', 'returned', 'return_to_origin')
  ), filtered AS MATERIALIZED (
    SELECT * FROM rows
     WHERE (v_state IS NULL OR state = v_state)
       AND (v_search IS NULL
         OR strpos(upper(COALESCE(tracking_number, '')), v_search) > 0
         OR strpos(upper(COALESCE(client_reference_number, '')), v_search) > 0)
  )
  SELECT jsonb_build_object(
    'ok', TRUE,
    'total', (SELECT count(*) FROM filtered),
    'summary', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
               'currency', sums.currency, 'awaiting', sums.awaiting, 'collected', sums.collected,
               'paid_out', sums.paid_out, 'not_paid_out', sums.collected - sums.paid_out) ORDER BY sums.currency)
        FROM (SELECT currency,
                     COALESCE(sum(expected) FILTER (WHERE state = 'awaiting'), 0) AS awaiting,
                     COALESCE(sum(collected), 0) AS collected,
                     COALESCE(sum(paid), 0) AS paid_out
                FROM rows GROUP BY currency) sums), '[]'::jsonb),
    'items', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
               'shipment_id', page.id, 'tracking_number', page.tracking_number,
               'client_reference_number', page.client_reference_number, 'shipment_status', page.shipment_status,
               'sender_name', page.sender_name, 'currency', page.currency, 'expected', page.expected,
               'collected', page.collected, 'adjustment', page.adjustment,
               'difference', page.collected - page.expected, 'method', page.method, 'state', page.state,
               'collected_at', page.collected_at, 'created_at', page.created_at, 'statement_id', page.statement_id)
             ORDER BY page.sort_at DESC, page.id, page.currency)
        FROM (SELECT filtered.*, COALESCE(collected_at, created_at) AS sort_at FROM filtered
               ORDER BY COALESCE(collected_at, created_at) DESC, id, currency LIMIT v_limit OFFSET v_offset) page), '[]'::jsonb)
  ) INTO v_result;
  RETURN v_result;
END;
$function$;

-------------------------------------------------------------------------------
-- 2) Payout statements.
-------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.client_statements_list_v1(p_input jsonb DEFAULT '{}'::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_input JSONB := CASE WHEN jsonb_typeof(p_input) = 'object' THEN p_input ELSE '{}'::jsonb END;
  v_scope RECORD;
  v_status TEXT := NULLIF(v_input->>'status', '');
  v_limit INT;
  v_offset INT;
  v_total BIGINT;
  v_ids UUID[];
  v_items JSONB;
BEGIN
  SELECT * INTO v_scope FROM public.client_money_scope_v1('client_statements');
  IF COALESCE(v_status, 'posted') NOT IN ('approved', 'posted')
     OR COALESCE(v_input->>'limit', '50') !~ '^[0-9]{1,4}$'
     OR COALESCE(v_input->>'offset', '0') !~ '^[0-9]{1,8}$' THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'invalid_request'));
  END IF;
  v_limit := LEAST(GREATEST(COALESCE(v_input->>'limit', '50')::INT, 1), 200);
  v_offset := COALESCE(v_input->>'offset', '0')::INT;

  SELECT count(*) INTO v_total
    FROM public.client_statements_visible_v1(v_scope.organization_id, v_scope.client_id, v_scope.sender_id) st
   WHERE v_status IS NULL OR st.status = v_status;
  SELECT array_agg(page.id) INTO v_ids FROM (
    SELECT st.id
      FROM public.client_statements_visible_v1(v_scope.organization_id, v_scope.client_id, v_scope.sender_id) st
     WHERE v_status IS NULL OR st.status = v_status
     ORDER BY COALESCE(st.period_end_at, st.created_at) DESC, st.id LIMIT v_limit OFFSET v_offset) page;

  WITH totals AS (
    SELECT per.statement_id, jsonb_agg(to_jsonb(per) - 'statement_id' - 'payouts' ORDER BY per.currency) AS amounts,
           sum(per.payouts)::bigint AS payouts, max(per.paid) AS paid
      FROM (SELECT e.statement_id, e.currency,
                   sum(e.amount) FILTER (WHERE e.line_kind = 'cod_collected') AS collected,
                   sum(e.amount) FILTER (WHERE e.line_kind = 'adjustment') AS adjustments,
                   sum(e.amount) FILTER (WHERE e.line_kind = 'fee') AS fees,
                   sum(e.amount) FILTER (WHERE e.line_kind = 'refund') AS refunds,
                   sum(e.amount) FILTER (WHERE e.line_kind = 'payout') AS paid,
                   count(*) FILTER (WHERE e.line_kind = 'payout') AS payouts
              FROM public.client_statement_events_v1(v_scope.organization_id, v_scope.client_id, v_scope.sender_id, COALESCE(v_ids, '{}')) e
             GROUP BY e.statement_id, e.currency) per
     GROUP BY per.statement_id
  )
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
           'id', st.id, 'status', st.status, 'sender_name', sender.name,
           'paid_out', public.client_statement_paid_v1(st.status, st.kind, totals.payouts, totals.paid),
           'period_start_at', st.period_start_at, 'period_end_at', st.period_end_at,
           'created_at', st.created_at, 'updated_at', st.updated_at,
           'amounts', COALESCE(totals.amounts, '[]'::jsonb))
         ORDER BY COALESCE(st.period_end_at, st.created_at) DESC, st.id), '[]'::jsonb)
    INTO v_items
    FROM public.client_statements_visible_v1(v_scope.organization_id, v_scope.client_id, v_scope.sender_id) st
    LEFT JOIN totals ON totals.statement_id = st.id
    LEFT JOIN public.senders sender ON sender.id = st.sender_id
   WHERE st.id = ANY (COALESCE(v_ids, '{}'));

  RETURN jsonb_build_object('ok', TRUE, 'total', v_total, 'items', v_items);
END;
$function$;

CREATE OR REPLACE FUNCTION public.client_statement_get_v1(p_statement_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_scope RECORD;
  v_statement RECORD;
  v_lines JSONB;
  v_total BIGINT;
  v_amounts JSONB;
  v_paid BOOLEAN;
BEGIN
  SELECT * INTO v_scope FROM public.client_money_scope_v1('client_statements');
  SELECT st.*, sender.name AS sender_name, org.name AS issuer_name, c.name AS client_name
    INTO v_statement
    FROM public.client_statements_visible_v1(v_scope.organization_id, v_scope.client_id, v_scope.sender_id) st
    JOIN public.organizations org ON org.id = v_scope.organization_id
    LEFT JOIN public.senders sender ON sender.id = st.sender_id
    LEFT JOIN public.clients c ON c.id = COALESCE(v_scope.client_id, sender.client_id)
   WHERE st.id = p_statement_id;
  -- Missing, not approved yet, and someone else's give the same answer.
  IF v_statement.id IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'statement_not_found'));
  END IF;

  WITH events AS MATERIALIZED (
    SELECT e.* FROM public.client_statement_events_v1(
      v_scope.organization_id, v_scope.client_id, v_scope.sender_id, ARRAY[v_statement.id]) e
  )
  SELECT (SELECT count(*) FROM events),
         (SELECT COALESCE(jsonb_agg(to_jsonb(line) ORDER BY line.occurred_at, line.tracking_number), '[]'::jsonb)
            FROM (SELECT line_kind AS kind, amount, currency, occurred_at, shipment_id, tracking_number, client_reference_number, is_reversal
                    FROM events ORDER BY occurred_at, tracking_number LIMIT 1000) line),
         (SELECT COALESCE(jsonb_agg(to_jsonb(per) ORDER BY per.currency), '[]'::jsonb)
            FROM (SELECT currency,
                         sum(amount) FILTER (WHERE line_kind = 'cod_collected') AS collected,
                         sum(amount) FILTER (WHERE line_kind = 'adjustment') AS adjustments,
                         sum(amount) FILTER (WHERE line_kind = 'fee') AS fees,
                         sum(amount) FILTER (WHERE line_kind = 'refund') AS refunds,
                         sum(amount) FILTER (WHERE line_kind = 'payout') AS paid
                    FROM events GROUP BY currency) per),
         (SELECT public.client_statement_paid_v1(v_statement.status, v_statement.kind, sum(paid.payouts)::bigint, max(paid.total))
            FROM (SELECT count(*) AS payouts, sum(amount) AS total FROM events WHERE line_kind = 'payout' GROUP BY currency) paid)
    INTO v_total, v_lines, v_amounts, v_paid;

  RETURN jsonb_build_object('ok', TRUE, 'statement', jsonb_build_object(
    'id', v_statement.id, 'status', v_statement.status, 'paid_out', v_paid, 'issuer_name', v_statement.issuer_name,
    'client_name', v_statement.client_name, 'sender_name', v_statement.sender_name,
    'period_start_at', v_statement.period_start_at, 'period_end_at', v_statement.period_end_at,
    'created_at', v_statement.created_at, 'updated_at', v_statement.updated_at,
    'amounts', v_amounts, 'line_total', v_total, 'lines', v_lines));
END;
$function$;

-------------------------------------------------------------------------------
-- 3) Invoices issued to the client.
-------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.client_invoices_list_v1(p_input jsonb DEFAULT '{}'::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_input JSONB := CASE WHEN jsonb_typeof(p_input) = 'object' THEN p_input ELSE '{}'::jsonb END;
  v_scope RECORD;
  v_search TEXT := upper(NULLIF(btrim(COALESCE(v_input->>'search', '')), ''));
  v_state TEXT := NULLIF(v_input->>'state', '');
  v_limit INT;
  v_offset INT;
  v_result JSONB;
BEGIN
  SELECT * INTO v_scope FROM public.client_money_scope_v1('client_invoices');
  IF COALESCE(v_state, 'due') NOT IN ('due', 'overdue', 'paid', 'refunded', 'void')
     OR COALESCE(v_input->>'limit', '50') !~ '^[0-9]{1,4}$'
     OR COALESCE(v_input->>'offset', '0') !~ '^[0-9]{1,8}$' THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'invalid_request'));
  END IF;
  v_limit := LEAST(GREATEST(COALESCE(v_input->>'limit', '50')::INT, 1), 200);
  v_offset := COALESCE(v_input->>'offset', '0')::INT;

  WITH invoices AS MATERIALIZED (
    SELECT i.id, i.invoice_number, i.currency, i.total, i.amount_paid, i.amount_due,
           i.issued_at, i.due_at, i.paid_at, i.created_at, sender.name AS sender_name,
           CASE
             WHEN i.status IN ('void', 'voided') THEN 'void'
             WHEN i.status = 'refunded' THEN 'refunded'
             WHEN i.status = 'paid' THEN 'paid'
             WHEN i.status = 'overdue' OR (i.due_at < now() AND COALESCE(i.amount_due, i.total) > 0) THEN 'overdue'
             ELSE 'due'
           END AS state
      FROM public.billing_invoices i
      LEFT JOIN public.senders sender ON sender.id = i.sender_id
     WHERE i.organization_id = v_scope.organization_id
       AND i.status <> 'draft'
       AND ((v_scope.sender_id IS NOT NULL AND i.sender_id = v_scope.sender_id)
         OR (v_scope.sender_id IS NULL AND i.client_id = v_scope.client_id))
  ), filtered AS MATERIALIZED (
    SELECT * FROM invoices
     WHERE (v_state IS NULL OR state = v_state)
       AND (v_search IS NULL OR strpos(upper(COALESCE(invoice_number, '')), v_search) > 0)
  )
  SELECT jsonb_build_object(
    'ok', TRUE,
    'total', (SELECT count(*) FROM filtered),
    'summary', COALESCE((
      SELECT jsonb_agg(to_jsonb(sums) ORDER BY sums.currency)
        FROM (SELECT currency,
                     COALESCE(sum(COALESCE(amount_due, total)) FILTER (WHERE state IN ('due', 'overdue')), 0) AS due,
                     COALESCE(sum(COALESCE(amount_due, total)) FILTER (WHERE state = 'overdue'), 0) AS overdue
                FROM invoices GROUP BY currency) sums), '[]'::jsonb),
    'items', COALESCE((
      SELECT jsonb_agg(to_jsonb(page) - 'created_at' ORDER BY COALESCE(page.issued_at, page.created_at) DESC, page.id)
        FROM (SELECT * FROM filtered
               ORDER BY COALESCE(issued_at, created_at) DESC, id LIMIT v_limit OFFSET v_offset) page), '[]'::jsonb)
  ) INTO v_result;
  RETURN v_result;
END;
$function$;

CREATE OR REPLACE FUNCTION public.client_invoice_get_v1(p_invoice_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_scope RECORD;
  v_invoice JSONB;
BEGIN
  SELECT * INTO v_scope FROM public.client_money_scope_v1('client_invoices');
  SELECT jsonb_build_object(
           'id', i.id, 'invoice_number', i.invoice_number, 'currency', i.currency,
           'state', CASE
             WHEN i.status IN ('void', 'voided') THEN 'void'
             WHEN i.status = 'refunded' THEN 'refunded'
             WHEN i.status = 'paid' THEN 'paid'
             WHEN i.status = 'overdue' OR (i.due_at < now() AND COALESCE(i.amount_due, i.total) > 0) THEN 'overdue'
             ELSE 'due'
           END,
           'issuer_name', org.name, 'client_name', c.name, 'sender_name', sender.name,
           'subtotal', i.subtotal, 'tax_total', i.tax_total, 'total', i.total,
           'amount_paid', i.amount_paid, 'amount_due', i.amount_due,
           'period_start_at', i.period_start_at, 'period_end_at', i.period_end_at,
           'issued_at', i.issued_at, 'due_at', i.due_at, 'paid_at', i.paid_at,
           'lines', COALESCE((
             SELECT jsonb_agg(jsonb_build_object(
                      'description', l.description, 'line_type', l.line_type, 'quantity', l.quantity,
                      'unit_price', l.unit_price, 'amount', l.amount, 'currency', l.currency)
                    ORDER BY l.created_at, l.id)
               FROM public.billing_invoice_lines l
              WHERE l.invoice_id = i.id AND l.organization_id = i.organization_id), '[]'::jsonb))
    INTO v_invoice
    FROM public.billing_invoices i
    JOIN public.organizations org ON org.id = i.organization_id
    JOIN public.clients c ON c.id = i.client_id
    LEFT JOIN public.senders sender ON sender.id = i.sender_id
   WHERE i.id = p_invoice_id
     AND i.organization_id = v_scope.organization_id
     AND i.status <> 'draft'
     AND ((v_scope.sender_id IS NOT NULL AND i.sender_id = v_scope.sender_id)
       OR (v_scope.sender_id IS NULL AND i.client_id = v_scope.client_id));
  -- Missing, draft and someone else's give the same answer.
  IF v_invoice IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'invoice_not_found'));
  END IF;
  RETURN jsonb_build_object('ok', TRUE, 'invoice', v_invoice);
END;
$function$;

-- A draft is the operator's working copy. Lines and events follow, because their policies read this table.
ALTER POLICY billing_invoices_select ON public.billing_invoices
  USING (
    (SELECT public.is_platform_user())
    OR ((SELECT public.current_user_scope_type()) = 'tenant'
        AND organization_id = (SELECT public.current_user_org_id()))
    OR ((SELECT public.current_user_scope_type()) = 'client'
        AND status <> 'draft'
        AND client_id = (SELECT public.current_user_client_id()))
    OR ((SELECT public.current_user_scope_type()) = 'sender'
        AND status <> 'draft'
        AND sender_id IS NOT NULL
        AND sender_id = (SELECT public.current_user_sender_id()))
  );

-------------------------------------------------------------------------------
-- 4) Browser entry points.
-------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION api.client_cash_list_v1(p_input jsonb DEFAULT '{}'::jsonb)
 RETURNS jsonb LANGUAGE sql STABLE SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$ SELECT public.client_cash_list_v1(p_input); $function$;
CREATE OR REPLACE FUNCTION api.client_statements_list_v1(p_input jsonb DEFAULT '{}'::jsonb)
 RETURNS jsonb LANGUAGE sql STABLE SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$ SELECT public.client_statements_list_v1(p_input); $function$;
CREATE OR REPLACE FUNCTION api.client_statement_get_v1(p_statement_id uuid)
 RETURNS jsonb LANGUAGE sql STABLE SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$ SELECT public.client_statement_get_v1(p_statement_id); $function$;
CREATE OR REPLACE FUNCTION api.client_invoices_list_v1(p_input jsonb DEFAULT '{}'::jsonb)
 RETURNS jsonb LANGUAGE sql STABLE SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$ SELECT public.client_invoices_list_v1(p_input); $function$;
CREATE OR REPLACE FUNCTION api.client_invoice_get_v1(p_invoice_id uuid)
 RETURNS jsonb LANGUAGE sql STABLE SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$ SELECT public.client_invoice_get_v1(p_invoice_id); $function$;

REVOKE ALL ON FUNCTION public.client_cash_list_v1(jsonb), api.client_cash_list_v1(jsonb),
  public.client_statements_list_v1(jsonb), api.client_statements_list_v1(jsonb),
  public.client_statement_get_v1(uuid), api.client_statement_get_v1(uuid),
  public.client_invoices_list_v1(jsonb), api.client_invoices_list_v1(jsonb),
  public.client_invoice_get_v1(uuid), api.client_invoice_get_v1(uuid)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.client_cash_list_v1(jsonb), api.client_cash_list_v1(jsonb),
  public.client_statements_list_v1(jsonb), api.client_statements_list_v1(jsonb),
  public.client_statement_get_v1(uuid), api.client_statement_get_v1(uuid),
  public.client_invoices_list_v1(jsonb), api.client_invoices_list_v1(jsonb),
  public.client_invoice_get_v1(uuid), api.client_invoice_get_v1(uuid)
  TO authenticated;

COMMIT;
