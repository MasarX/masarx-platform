-- Run inside a read-only transaction after fencing every legacy writer.
SET LOCAL statement_timeout = '8s';
SET LOCAL search_path = pg_catalog;

SELECT EXISTS (SELECT FROM pg_extension WHERE extname = 'pg_net')
  OR to_regnamespace('net') IS NOT NULL AS pg_net_present \gset

\if :pg_net_present
  SELECT (SELECT count(*) FROM net.http_request_queue) AS queued_or_sending,
         (SELECT count(*) FROM net._http_response) AS retained_responses \gset
\else
  \set queued_or_sending 0
  \set retained_responses 0
\endif

WITH backlog AS (
  SELECT :queued_or_sending::bigint AS queued_or_sending,
         :retained_responses::bigint AS retained_responses,
         (SELECT count(*) FROM public.outbound_calls
          WHERE status NOT IN ('completed', 'permanently_failed', 'skipped', 'cancelled')
            AND CASE WHEN pg_input_is_valid(context->>'async_request_id', 'bigint')
                     THEN (context->>'async_request_id')::bigint > 0 ELSE false END) AS unsettled_jobs
)
SELECT queued_or_sending = 0 AND retained_responses = 0 AND unsettled_jobs = 0 AS pg_net_drain_clear,
       to_jsonb(backlog) AS pg_net_drain_report
FROM backlog \gset
