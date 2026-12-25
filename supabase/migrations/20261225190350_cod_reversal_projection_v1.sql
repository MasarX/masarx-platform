-- Reversed finance events in the staff cash-on-delivery views.
-- ui_reverse_finance_event_v1 writes an adjustment that copies the original's metadata, amount and settlement link.
-- cod_entries and the settlement collection summary added a reversed correction a second time and kept a reversed
-- collection or handover. A reversal now counts as the original with the opposite sign.
-- Both bodies are the current definitions with that one change; columns, options, signature and grants stay the same.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

CREATE OR REPLACE VIEW public.cod_entries WITH (security_invoker = true) AS
 WITH direct_remitted AS (
         SELECT fe.organization_id,
            fe.subject_id,
            sum(
                CASE
                    WHEN (((CASE WHEN fe.event_type = 'adjustment' THEN fe.metadata ->> 'original_event_type' ELSE fe.event_type END) = 'deposit'::text) OR (((CASE WHEN fe.event_type = 'adjustment' THEN fe.metadata ->> 'original_event_type' ELSE fe.event_type END) = 'cod_handover'::text) AND (COALESCE(NULLIF((fe.metadata ->> 'side'::text), ''::text), 'to'::text) = 'to'::text))) THEN (CASE WHEN fe.event_type = 'adjustment' THEN - fe.amount ELSE fe.amount END)
                    ELSE (0)::numeric
                END) AS remitted_amount
           FROM finance_events fe
          WHERE ((fe.subject_type = 'shipment'::text) AND ((fe.event_type = ANY (ARRAY['deposit'::text, 'cod_handover'::text]))
            OR (fe.event_type = 'adjustment' AND NULLIF(fe.metadata ->> 'reverses_finance_event_id', '') IS NOT NULL AND fe.metadata ->> 'original_event_type' IN ('deposit', 'cod_handover'))))
          GROUP BY fe.organization_id, fe.subject_id
        ), settlement_batch_remitted AS (
         SELECT fe.organization_id,
            ((sb.metadata ->> 'shipment_id'::text))::uuid AS subject_id,
            sum(
                CASE
                    WHEN (((CASE WHEN fe.event_type = 'adjustment' THEN fe.metadata ->> 'original_event_type' ELSE fe.event_type END) = 'deposit'::text) OR (((CASE WHEN fe.event_type = 'adjustment' THEN fe.metadata ->> 'original_event_type' ELSE fe.event_type END) = 'cod_handover'::text) AND (COALESCE(NULLIF((fe.metadata ->> 'side'::text), ''::text), 'to'::text) = 'to'::text))) THEN (CASE WHEN fe.event_type = 'adjustment' THEN - fe.amount ELSE fe.amount END)
                    ELSE (0)::numeric
                END) AS remitted_amount
           FROM ((finance_events fe
             JOIN settlement_batch_finance_events sbfe ON (((sbfe.organization_id = fe.organization_id) AND (sbfe.finance_event_id = fe.id) AND (sbfe.finance_occurred_at = fe.occurred_at))))
             JOIN settlement_batches sb ON (((sb.organization_id = sbfe.organization_id) AND (sb.id = sbfe.settlement_batch_id))))
          WHERE ((fe.subject_type = 'settlement_batch'::text) AND (fe.subject_id = sb.id) AND ((fe.event_type = ANY (ARRAY['deposit'::text, 'cod_handover'::text]))
            OR (fe.event_type = 'adjustment' AND NULLIF(fe.metadata ->> 'reverses_finance_event_id', '') IS NOT NULL AND fe.metadata ->> 'original_event_type' IN ('deposit', 'cod_handover'))) AND (COALESCE((sb.metadata ->> 'shipment_id'::text), ''::text) ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'::text))
          GROUP BY fe.organization_id, ((sb.metadata ->> 'shipment_id'::text))::uuid
        ), remitted AS (
         SELECT combined.organization_id,
            combined.subject_id,
            sum(combined.remitted_amount) AS remitted_amount
           FROM ( SELECT direct_remitted.organization_id,
                    direct_remitted.subject_id,
                    direct_remitted.remitted_amount
                   FROM direct_remitted
                UNION ALL
                 SELECT settlement_batch_remitted.organization_id,
                    settlement_batch_remitted.subject_id,
                    settlement_batch_remitted.remitted_amount
                   FROM settlement_batch_remitted) combined
          GROUP BY combined.organization_id, combined.subject_id
        ), adjustments AS (
         SELECT fe.organization_id,
            fe.subject_id,
            sum(
                CASE
                    WHEN fe.metadata ->> 'adjustment_type' IS DISTINCT FROM 'cod_collected_amount' THEN 0::numeric
                    WHEN NULLIF(fe.metadata ->> 'reverses_finance_event_id', '') IS NOT NULL THEN - COALESCE(NULLIF(fe.metadata ->> 'adjustment_amount', '')::numeric, 0::numeric)
                    ELSE COALESCE(NULLIF(fe.metadata ->> 'adjustment_amount', '')::numeric, 0::numeric)
                END) AS adjustment_amount,
            sum(
                CASE
                    WHEN NULLIF(fe.metadata ->> 'reverses_finance_event_id', '') IS NOT NULL AND fe.metadata ->> 'original_event_type' = 'cod_collected' THEN fe.amount
                    ELSE 0::numeric
                END) AS reversed_collection_amount
           FROM finance_events fe
          WHERE ((fe.subject_type = 'shipment'::text) AND (fe.event_type = 'adjustment'::text) AND (((fe.metadata ->> 'adjustment_type'::text) = 'cod_collected_amount'::text)
            OR (NULLIF(fe.metadata ->> 'reverses_finance_event_id', '') IS NOT NULL AND fe.metadata ->> 'original_event_type' = 'cod_collected')))
          GROUP BY fe.organization_id, fe.subject_id
        ), action_route_keys AS (
         SELECT sa.id AS shipment_action_id,
                CASE
                    WHEN (COALESCE(NULLIF((sa.action_data ->> 'route_stop_id'::text), ''::text), NULLIF((sa.action_data #>> '{delivery_completion,route_stop_id}'::text[]), ''::text), NULLIF((sa.action_data #>> '{task_event_payload,route_stop_id}'::text[]), ''::text), NULLIF((sa.action_data #>> '{task_event_payload,delivery_completion,route_stop_id}'::text[]), ''::text)) ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'::text) THEN (COALESCE(NULLIF((sa.action_data ->> 'route_stop_id'::text), ''::text), NULLIF((sa.action_data #>> '{delivery_completion,route_stop_id}'::text[]), ''::text), NULLIF((sa.action_data #>> '{task_event_payload,route_stop_id}'::text[]), ''::text), NULLIF((sa.action_data #>> '{task_event_payload,delivery_completion,route_stop_id}'::text[]), ''::text)))::uuid
                    ELSE NULL::uuid
                END AS route_stop_id,
                CASE
                    WHEN (COALESCE(NULLIF((sa.action_data ->> 'route_run_id'::text), ''::text), NULLIF((sa.action_data #>> '{delivery_completion,route_run_id}'::text[]), ''::text), NULLIF((sa.action_data #>> '{task_event_payload,route_run_id}'::text[]), ''::text), NULLIF((sa.action_data #>> '{task_event_payload,delivery_completion,route_run_id}'::text[]), ''::text)) ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'::text) THEN (COALESCE(NULLIF((sa.action_data ->> 'route_run_id'::text), ''::text), NULLIF((sa.action_data #>> '{delivery_completion,route_run_id}'::text[]), ''::text), NULLIF((sa.action_data #>> '{task_event_payload,route_run_id}'::text[]), ''::text), NULLIF((sa.action_data #>> '{task_event_payload,delivery_completion,route_run_id}'::text[]), ''::text)))::uuid
                    ELSE NULL::uuid
                END AS route_run_id
           FROM shipment_actions sa
        ), route_context AS (
         SELECT ark.shipment_action_id,
            rr.branch_id AS route_branch_id,
            rr.driver_user_id AS route_driver_user_id
           FROM ((action_route_keys ark
             LEFT JOIN route_stops rs ON ((rs.id = ark.route_stop_id)))
             LEFT JOIN route_runs rr ON ((rr.id = COALESCE(rs.route_run_id, ark.route_run_id))))
        ), base AS (
         SELECT sa.id,
            sa.organization_id,
            sa.shipment_id,
            COALESCE(sa.payment_currency, s.cod_currency) AS currency,
            sa."timestamp" AS collected_at,
            sa.created_at,
            s.tracking_number,
            COALESCE(s.branch_id, rc.route_branch_id) AS branch_id,
            COALESCE(s.driver_user_id, rc.route_driver_user_id) AS driver_user_id,
            COALESCE(sa.payment_expected_amount, s.cod_amount, (0)::numeric) AS expected_amount,
            (COALESCE(sa.payment_collected_amount, (0)::numeric) + COALESCE(a.adjustment_amount, (0)::numeric) - CASE WHEN sa.payment_collected_amount > 0 THEN COALESCE(a.reversed_collection_amount, 0::numeric) ELSE 0::numeric END) AS collected_amount,
            COALESCE(r.remitted_amount, (0)::numeric) AS remitted_amount,
            (COALESCE(sa.payment_variance_amount, (COALESCE(sa.payment_collected_amount, (0)::numeric) - COALESCE(sa.payment_expected_amount, s.cod_amount, (0)::numeric))) + COALESCE(a.adjustment_amount, (0)::numeric) - CASE WHEN sa.payment_collected_amount > 0 THEN COALESCE(a.reversed_collection_amount, 0::numeric) ELSE 0::numeric END) AS discrepancy_amount,
            COALESCE(sa.payment_has_discrepancy, false) AS payment_has_discrepancy
           FROM ((((shipment_actions sa
             LEFT JOIN shipments s ON ((s.id = sa.shipment_id)))
             LEFT JOIN route_context rc ON ((rc.shipment_action_id = sa.id)))
             LEFT JOIN remitted r ON (((r.organization_id = sa.organization_id) AND (r.subject_id = sa.shipment_id))))
             LEFT JOIN adjustments a ON (((a.organization_id = sa.organization_id) AND (a.subject_id = sa.shipment_id))))
          WHERE ((sa.payment_expected_amount IS NOT NULL) OR (sa.payment_collected_amount IS NOT NULL) OR (sa.payment_collection_outcome IS NOT NULL))
        )
 SELECT id,
    organization_id,
    'shipment'::text AS subject_type,
    shipment_id AS subject_id,
    shipment_id,
    currency,
    collected_at,
    created_at,
    jsonb_strip_nulls(jsonb_build_object('tracking', tracking_number, 'expected', expected_amount, 'collected', collected_amount, 'remitted', remitted_amount, 'status',
        CASE
            WHEN (payment_has_discrepancy OR (COALESCE(discrepancy_amount, (0)::numeric) <> (0)::numeric)) THEN 'shortfall'::text
            WHEN ((remitted_amount >= collected_amount) AND (collected_amount > (0)::numeric)) THEN 'remitted'::text
            WHEN (collected_amount > (0)::numeric) THEN 'collected'::text
            ELSE 'pending'::text
        END, 'driver', NULL, 'branch_id', branch_id, 'driver_user_id', driver_user_id, 'settlement_context_ready', ((branch_id IS NOT NULL) AND (driver_user_id IS NOT NULL)), 'discrepancy', discrepancy_amount)) AS metadata
   FROM base b;

CREATE OR REPLACE FUNCTION public.compute_cod_payment_collection_summary_v1(p_organization_id uuid, p_branch_id uuid DEFAULT NULL::uuid, p_subject_type text DEFAULT NULL::text, p_subject_id uuid DEFAULT NULL::uuid, p_window_start_at timestamp with time zone DEFAULT NULL::timestamp with time zone, p_window_end_at timestamp with time zone DEFAULT NULL::timestamp with time zone)
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
  WITH candidate_actions AS (
    SELECT
      rs.id AS route_stop_id,
      rr.id AS route_run_id,
      rr.driver_user_id,
      rr.branch_id,
      sa.shipment_id,
      sa.payment_expected_amount AS expected_amount,
      sa.payment_collected_amount AS collected_amount,
      sa.payment_variance_amount AS variance_amount,
      sa.payment_collection_outcome AS outcome,
      sa.payment_has_discrepancy AS has_discrepancy,
      sa.payment_discrepancy_kind AS discrepancy_kind,
      sa.payment_currency AS currency,
      COALESCE(sa.timestamp, sa.created_at) AS payment_recorded_at,
      row_number() OVER (
        PARTITION BY rs.id
        ORDER BY COALESCE(sa.timestamp, sa.created_at) DESC, sa.created_at DESC, sa.id DESC
      ) AS rn
    FROM public.shipment_actions sa
    JOIN public.route_stops rs
      ON rs.id = COALESCE(
        NULLIF(sa.action_data->>'route_stop_id', '')::uuid,
        NULLIF(sa.action_data #>> '{delivery_completion,route_stop_id}', '')::uuid
      )
    JOIN public.route_runs rr
      ON rr.id = rs.route_run_id
    WHERE sa.organization_id = p_organization_id
      AND sa.payment_collection_outcome IS NOT NULL
      AND (p_branch_id IS NULL OR rr.branch_id = p_branch_id)
      AND (
        p_subject_type IS NULL
        OR p_subject_id IS NULL
        OR (
          lower(COALESCE(p_subject_type, '')) IN ('driver', 'user')
          AND rr.driver_user_id = p_subject_id
        )
        OR (
          lower(COALESCE(p_subject_type, '')) = 'branch'
          AND rr.branch_id = p_subject_id
        )
      )
      AND (p_window_start_at IS NULL OR COALESCE(sa.timestamp, sa.created_at) >= p_window_start_at)
      AND (p_window_end_at IS NULL OR COALESCE(sa.timestamp, sa.created_at) <= p_window_end_at)
  ),
  latest_actions AS (
    SELECT *
    FROM candidate_actions
    WHERE rn = 1
  ),
  direct_remitted_by_shipment AS (
    SELECT
      fe.organization_id,
      fe.subject_id AS shipment_id,
      SUM(
        CASE
          WHEN (CASE WHEN fe.event_type = 'adjustment' THEN fe.metadata ->> 'original_event_type' ELSE fe.event_type END) = 'deposit'
            OR (
              (CASE WHEN fe.event_type = 'adjustment' THEN fe.metadata ->> 'original_event_type' ELSE fe.event_type END) = 'cod_handover'
              AND COALESCE(NULLIF(fe.metadata->>'side', ''), 'to') = 'to'
            )
            THEN (CASE WHEN fe.event_type = 'adjustment' THEN - fe.amount ELSE fe.amount END)
          ELSE 0
        END
      ) AS remitted_amount
    FROM public.finance_events fe
    WHERE fe.subject_type = 'shipment'
      AND fe.organization_id = p_organization_id
      AND (fe.event_type IN ('deposit', 'cod_handover')
        OR (fe.event_type = 'adjustment' AND NULLIF(fe.metadata ->> 'reverses_finance_event_id', '') IS NOT NULL AND fe.metadata ->> 'original_event_type' IN ('deposit', 'cod_handover')))
    GROUP BY fe.organization_id, fe.subject_id
  ),
  settlement_batch_remitted_by_shipment AS (
    SELECT
      fe.organization_id,
      (sb.metadata->>'shipment_id')::uuid AS shipment_id,
      SUM(
        CASE
          WHEN (CASE WHEN fe.event_type = 'adjustment' THEN fe.metadata ->> 'original_event_type' ELSE fe.event_type END) = 'deposit'
            OR (
              (CASE WHEN fe.event_type = 'adjustment' THEN fe.metadata ->> 'original_event_type' ELSE fe.event_type END) = 'cod_handover'
              AND COALESCE(NULLIF(fe.metadata->>'side', ''), 'to') = 'to'
            )
            THEN (CASE WHEN fe.event_type = 'adjustment' THEN - fe.amount ELSE fe.amount END)
          ELSE 0
        END
      ) AS remitted_amount
    FROM public.finance_events fe
    JOIN public.settlement_batch_finance_events sbfe
      ON sbfe.organization_id = fe.organization_id
     AND sbfe.finance_event_id = fe.id
     AND sbfe.finance_occurred_at = fe.occurred_at
    JOIN public.settlement_batches sb
      ON sb.organization_id = sbfe.organization_id
     AND sb.id = sbfe.settlement_batch_id
    WHERE fe.subject_type = 'settlement_batch'
      AND fe.subject_id = sb.id
      AND fe.organization_id = p_organization_id
      AND (fe.event_type IN ('deposit', 'cod_handover')
        OR (fe.event_type = 'adjustment' AND NULLIF(fe.metadata ->> 'reverses_finance_event_id', '') IS NOT NULL AND fe.metadata ->> 'original_event_type' IN ('deposit', 'cod_handover')))
      AND COALESCE(sb.metadata->>'shipment_id', '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    GROUP BY fe.organization_id, (sb.metadata->>'shipment_id')::uuid
  ),
  remitted_by_shipment AS (
    SELECT
      combined.organization_id,
      combined.shipment_id,
      SUM(combined.remitted_amount) AS remitted_amount
    FROM (
      SELECT organization_id, shipment_id, remitted_amount
      FROM direct_remitted_by_shipment
      UNION ALL
      SELECT organization_id, shipment_id, remitted_amount
      FROM settlement_batch_remitted_by_shipment
    ) combined
    GROUP BY combined.organization_id, combined.shipment_id
  ),
  adjustments_by_shipment AS (
    SELECT
      fe.organization_id,
      fe.subject_id AS shipment_id,
      SUM(CASE
        WHEN fe.metadata->>'adjustment_type' IS DISTINCT FROM 'cod_collected_amount' THEN 0
        WHEN NULLIF(fe.metadata->>'reverses_finance_event_id', '') IS NOT NULL THEN -COALESCE(NULLIF(fe.metadata->>'adjustment_amount', '')::numeric, 0)
        ELSE COALESCE(NULLIF(fe.metadata->>'adjustment_amount', '')::numeric, 0)
      END) AS adjustment_amount,
      SUM(CASE
        WHEN NULLIF(fe.metadata->>'reverses_finance_event_id', '') IS NOT NULL AND fe.metadata->>'original_event_type' = 'cod_collected' THEN fe.amount
        ELSE 0
      END) AS reversed_collection_amount
    FROM public.finance_events fe
    WHERE fe.subject_type = 'shipment'
      AND fe.organization_id = p_organization_id
      AND fe.event_type = 'adjustment'
      AND (fe.metadata->>'adjustment_type' = 'cod_collected_amount'
        OR (NULLIF(fe.metadata->>'reverses_finance_event_id', '') IS NOT NULL AND fe.metadata->>'original_event_type' = 'cod_collected'))
    GROUP BY fe.organization_id, fe.subject_id
  )
  SELECT jsonb_strip_nulls(
    jsonb_build_object(
      'stop_count', COUNT(*)::int,
      'matched_stop_count', COUNT(*) FILTER (
        WHERE COALESCE(has_discrepancy, FALSE) IS FALSE
          AND COALESCE(outcome, '') <> 'refused'
          AND COALESCE(variance_amount, 0) + COALESCE(a.correction_amount, 0) = 0
      )::int,
      'discrepancy_count', COUNT(*) FILTER (
        WHERE COALESCE(has_discrepancy, FALSE) IS TRUE
           OR COALESCE(outcome, '') = 'refused'
           OR COALESCE(variance_amount, 0) + COALESCE(a.correction_amount, 0) <> 0
      )::int,
      'refused_count', COUNT(*) FILTER (WHERE COALESCE(outcome, '') = 'refused')::int,
      'expected_amount', COALESCE(SUM(la.expected_amount), 0),
      'collected_amount', COALESCE(SUM(COALESCE(la.collected_amount, 0) + COALESCE(a.correction_amount, 0)), 0),
      'remitted_amount', COALESCE(SUM(COALESCE(r.remitted_amount, 0)), 0),
      'variance_amount', COALESCE(SUM(COALESCE(la.variance_amount, 0) + COALESCE(a.correction_amount, 0)), 0),
      'outstanding_amount', COALESCE(SUM(GREATEST(COALESCE(la.expected_amount, 0) - (COALESCE(la.collected_amount, 0) + COALESCE(a.correction_amount, 0)), 0)), 0),
      'currency', NULLIF(MAX(la.currency), ''),
      'latest_recorded_at', MAX(la.payment_recorded_at)
    )
  )
  FROM latest_actions la
  LEFT JOIN remitted_by_shipment r
    ON r.organization_id = p_organization_id
   AND r.shipment_id = la.shipment_id
  LEFT JOIN LATERAL (
    SELECT adj.adjustment_amount
           - CASE WHEN la.collected_amount > 0 THEN adj.reversed_collection_amount ELSE 0 END AS correction_amount
      FROM adjustments_by_shipment adj
     WHERE adj.organization_id = p_organization_id
       AND adj.shipment_id = la.shipment_id
  ) a ON TRUE;
$function$;
REVOKE ALL ON FUNCTION public.compute_cod_payment_collection_summary_v1(uuid, uuid, text, uuid, timestamptz, timestamptz) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.compute_cod_payment_collection_summary_v1(uuid, uuid, text, uuid, timestamptz, timestamptz) TO authenticated, service_role;

COMMIT;
