BEGIN;
SET LOCAL lock_timeout = '30s';

CREATE OR REPLACE FUNCTION public.fieldops_cash_drop_route_totals_v1(
  p_organization_id UUID,
  p_route_run_id UUID
)
RETURNS TABLE (currency TEXT, collected_amount NUMERIC)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path TO public, extensions, pg_temp
AS $$
  WITH stop_base AS (
    SELECT
      upper(COALESCE(
        NULLIF(btrim(collection.currency), ''),
        NULLIF(btrim(s.cod_currency), '')
      )) AS recorded_currency,
      s.cod_amount,
      COALESCE(collection.amount, 0) AS collected_amount
    FROM public.route_stops rs
    JOIN public.shipments s
      ON s.id = rs.shipment_id
     AND s.organization_id = rs.organization_id
     AND s.client_id = rs.client_id
    LEFT JOIN LATERAL (
      SELECT sa.action_data
      FROM public.shipment_actions sa
      WHERE sa.organization_id = rs.organization_id
        AND sa.client_id = rs.client_id
        AND sa.shipment_id = rs.shipment_id
        AND sa.action_data->>'route_stop_id' = rs.id::text
      ORDER BY sa.timestamp DESC, sa.created_at DESC, sa.id DESC
      LIMIT 1
    ) latest_action ON TRUE
    -- The generated amount and currency columns can resolve from different branches.
    LEFT JOIN LATERAL (
      SELECT (candidate.payment->>'collected_amount')::numeric AS amount,
             candidate.payment->>'currency' AS currency
      FROM (VALUES
        (1, latest_action.action_data #> '{delivery_completion,payment_collection}'),
        (2, latest_action.action_data #> '{task_event_payload,payment_collection}'),
        (3, latest_action.action_data #> '{task_event_payload,delivery_completion,payment_collection}')
      ) AS candidate(priority, payment)
      WHERE candidate.payment->>'collected_amount' ~ '^-?[0-9]+([.][0-9]+)?$'
      ORDER BY candidate.priority
      LIMIT 1
    ) collection ON TRUE
    WHERE rs.organization_id = p_organization_id
      AND rs.route_run_id = p_route_run_id
  ), stop_currency AS (
    SELECT CASE WHEN recorded_currency ~ '^[A-Z]{3}$' THEN recorded_currency END AS currency,
           cod_amount, collected_amount
    FROM stop_base
  )
  -- An expected-only currency is eligible for signing but contributes no collected total.
  SELECT stop_currency.currency,
         SUM(stop_currency.collected_amount) FILTER (WHERE stop_currency.collected_amount <> 0)
  FROM stop_currency
  WHERE stop_currency.collected_amount <> 0
     OR (stop_currency.cod_amount > 0 AND stop_currency.currency IS NOT NULL)
  GROUP BY stop_currency.currency;
$$;

REVOKE ALL ON FUNCTION public.fieldops_cash_drop_route_totals_v1(UUID, UUID)
  FROM PUBLIC, anon, authenticated, service_role;

COMMIT;
