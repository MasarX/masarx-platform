BEGIN;
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
SELECT plan(8);

SELECT is(
  ARRAY(
    SELECT t.tgfoid::regprocedure
    FROM pg_trigger t
    WHERE t.tgrelid = 'public.shipment_actions'::regclass
      AND (t.tgtype & 7) = 7  -- row-level BEFORE INSERT
      AND t.tgenabled IN ('O', 'A')
      AND t.tgfoid IN (
        'public.normalize_route_stop_delivery_attempt_action_v1()'::regprocedure,
        'public.sync_shipment_action_delivery_attempt_columns_v1()'::regprocedure
      )
    ORDER BY t.tgname::text COLLATE "C"
  ),
  ARRAY[
    'public.normalize_route_stop_delivery_attempt_action_v1()'::regprocedure,
    'public.sync_shipment_action_delivery_attempt_columns_v1()'::regprocedure
  ],
  'shipment action inserts run normalization before timestamp sync'
);

CREATE TEMP TABLE attempt_fixture AS
SELECT gen_random_uuid() AS org, gen_random_uuid() AS branch, gen_random_uuid() AS client,
       gen_random_uuid() AS route, gen_random_uuid() AS stop, gen_random_uuid() AS shipment,
       gen_random_uuid() AS legacy_attempt, gen_random_uuid() AS populated_attempt,
       gen_random_uuid() AS malformed_attempt, gen_random_uuid() AS other_action,
       gen_random_uuid() AS console_attempt, now() AS action_at;

INSERT INTO public.organizations (id, name, slug)
SELECT org, 'Delivery attempt fixture', 'pgt-attempt-' || org FROM attempt_fixture;
INSERT INTO public.branches (id, organization_id, code, name, timezone)
SELECT branch, org, 'pgt-' || left(branch::text, 8), 'Attempt branch', 'UTC' FROM attempt_fixture;
INSERT INTO public.clients (id, organization_id, name, slug, status)
SELECT client, org, 'Attempt client', 'pgt-attempt-' || client, 'active' FROM attempt_fixture;
INSERT INTO public.shipments (id, organization_id, client_id, tracking_number, service_type, status)
SELECT shipment, org, client, 'PGT' || upper(left(shipment::text, 12)), 'delivery', 'out_for_delivery'
FROM attempt_fixture;
INSERT INTO public.route_runs (id, organization_id, branch_id, status, planned_date)
SELECT route, org, branch, 'in_progress', action_at::date FROM attempt_fixture;
INSERT INTO public.route_stops (id, organization_id, route_run_id, client_id, shipment_id, sequence_order, stop_kind)
SELECT stop, org, route, client, shipment, 1, 'delivery' FROM attempt_fixture;

-- Restore the previous trigger configuration inside this rolled-back test.
DROP TRIGGER trg_shipment_actions_delivery_attempt_insert_sync ON public.shipment_actions;
CREATE OR REPLACE TRIGGER trg_shipment_actions_delivery_attempt_columns_sync
  BEFORE INSERT OR UPDATE OF action_data ON public.shipment_actions
  FOR EACH ROW
  EXECUTE FUNCTION public.sync_shipment_action_delivery_attempt_columns_v1();

INSERT INTO public.shipment_actions (
  id, shipment_id, organization_id, client_id, action_type, action_category, canonical_status, action_data, timestamp
)
SELECT a.id, f.shipment, f.org, f.client, 'exception', 'exception', 'delivery_failed', a.data, f.action_at
FROM attempt_fixture f
CROSS JOIN LATERAL (VALUES
  (f.legacy_attempt, jsonb_build_object('route_stop_id', f.stop, 'outcome_reason', 'access_restricted')),
  (f.populated_attempt, jsonb_build_object('delivery_attempt', jsonb_build_object('attempted_at', f.action_at))),
  (f.malformed_attempt, '{"delivery_attempt":{"attempted_at":"invalid"}}'::jsonb),
  (f.other_action, '{}'::jsonb)
) AS a(id, data);

-- Give the already populated row a distinct timestamp to detect any overwrite.
UPDATE public.shipment_actions
SET delivery_attempted_at = f.action_at - interval '1 minute'
FROM attempt_fixture f WHERE id = f.populated_attempt;

SELECT ok(a.delivery_attempted_at IS NULL AND
          (a.action_data #>> '{delivery_attempt,attempted_at}')::timestamptz = f.action_at,
  'the previous trigger order leaves a normalized Console failure with a missing timestamp')
FROM attempt_fixture f JOIN public.shipment_actions a ON a.id = f.legacy_attempt;

\set attempt_migration ../../migrations/20261205200000_fix_delivery_attempt_trigger_order_v1.sql
\ir :attempt_migration
\ir :attempt_migration

SELECT is(a.delivery_attempted_at, f.action_at, 'the migration backfills the normalized historical timestamp')
FROM attempt_fixture f JOIN public.shipment_actions a ON a.id = f.legacy_attempt;
SELECT is(a.delivery_attempted_at, f.action_at - interval '1 minute', 'the migration preserves existing timestamps')
FROM attempt_fixture f JOIN public.shipment_actions a ON a.id = f.populated_attempt;
SELECT is(count(*) FILTER (WHERE a.delivery_attempted_at IS NULL), 2::bigint,
  'the migration leaves missing and malformed timestamps unset')
FROM attempt_fixture f JOIN public.shipment_actions a ON a.id IN (f.malformed_attempt, f.other_action);

INSERT INTO public.shipment_actions (
  id, shipment_id, organization_id, client_id, action_type, action_category, canonical_status, action_data, timestamp
)
SELECT console_attempt, shipment, org, client, 'exception', 'exception', 'delivery_failed',
       jsonb_build_object('route_stop_id', stop, 'outcome_reason', 'access_restricted'), action_at
FROM attempt_fixture;

SELECT ok(a.delivery_attempted_at = f.action_at
          AND a.delivery_attempted_at = (a.action_data #>> '{delivery_attempt,attempted_at}')::timestamptz,
  'a new Console failure copies the normalized attempted_at into delivery_attempted_at')
FROM attempt_fixture f JOIN public.shipment_actions a ON a.id = f.console_attempt;
SELECT ok(a.delivery_attempt_outcome = 'not_delivered'
          AND a.delivery_attempt_reason = 'access_restricted'
          AND a.dispatch_exception_reason = 'access_restricted'
          AND a.delivery_attempt_count = (a.action_data #>> '{delivery_attempt,attempt_count}')::int
          AND a.delivery_attempt_eligible = (a.action_data #>> '{delivery_attempt,eligible}')::boolean
          AND a.delivery_attempt_ndr_action = a.action_data #>> '{delivery_attempt,ndr_action}'
          AND a.route_stop_outcome = 'attempted',
  'generated columns still reflect the normalized attempt')
FROM attempt_fixture f JOIN public.shipment_actions a ON a.id = f.console_attempt;

UPDATE public.shipment_actions a
SET action_data = jsonb_set(a.action_data, '{delivery_attempt,attempted_at}', to_jsonb(f.action_at + interval '1 minute'))
FROM attempt_fixture f WHERE a.id = f.console_attempt;
SELECT is(a.delivery_attempted_at, f.action_at + interval '1 minute', 'updating action_data still syncs the timestamp')
FROM attempt_fixture f JOIN public.shipment_actions a ON a.id = f.console_attempt;

SELECT * FROM finish();
ROLLBACK;
