BEGIN;
SET LOCAL search_path TO pg_catalog, extensions, public;
SELECT plan(14);

-- The replay has already passed the frozen boundary. Isolate one known
-- definition and compare the grant count before and after a reversible change.
SELECT jsonb_build_object('versions', '[]'::jsonb, 'net', 'unavailable', 'cron', 'unavailable',
  'hashes', jsonb_build_object('public.try_post_inline_outbound_wake_v1',
    encode(sha256(convert_to($body$
BEGIN
  PERFORM public.post_outbound_wake_v1(endpoint, true)
  FROM public.outbound_wake_relay_state_v1()
  WHERE endpoint_matches AND dispatch_enabled;
EXCEPTION WHEN others THEN
  RAISE WARNING 'outbound_inline_wake_enqueue_failed';
END;
$body$, 'UTF8')), 'hex'))) AS fixture
\gset
\setenv RECOVERY_EXPECTED :fixture
SAVEPOINT first_report;
SET LOCAL transaction_read_only = on;
\ir ../../../scripts/deploy/dev-recovery-report.sql
ROLLBACK TO SAVEPOINT first_report;
SELECT is(jsonb_array_length(:'recovery_report'::jsonb), 11, 'fixed aggregate result shape');
SELECT is(:'recovery_report'::jsonb->2, 'false'::jsonb, 'an empty baseline cannot match installed history');
SELECT is(:'recovery_report'::jsonb->4, '1'::jsonb, 'only the supplied predecessor body can match');
SELECT is(:'recovery_report'::jsonb->6, 'false'::jsonb, 'installed additions fail predecessor catalog comparison');
SELECT is(:'recovery_report'::jsonb->7, 'false'::jsonb, 'retired extension cannot match the predecessor');
SELECT is(:'recovery_report'::jsonb->8, 'false'::jsonb, 'unavailable net history cannot verify a version');
SELECT is(:'recovery_report'::jsonb->9, 'false'::jsonb, 'unavailable cron history cannot verify a version');
SELECT (:'recovery_report'::jsonb->>5)::integer AS initial_grants
\gset

CREATE OR REPLACE FUNCTION public.try_post_inline_outbound_wake_v1()
RETURNS void LANGUAGE plpgsql SET search_path TO pg_catalog, pg_temp
AS $$BEGIN RAISE EXCEPTION 'must never run'; END;$$;
REVOKE EXECUTE ON FUNCTION api.try_start_inline_outbound_wake_v1() FROM edge_api_caller_role;
-- Synthetic catalog rows have versions but no extension dependencies.
CREATE TEMP VIEW pg_extension AS
  SELECT * FROM (VALUES (0::oid, 'pg_net'::name, '0.1.2'), (0::oid, 'pg_cron'::name, '1.2.3'))
    AS fixture(oid, extname, extversion);
SET LOCAL search_path TO pg_temp, pg_catalog, extensions, public;
SELECT :'fixture'::jsonb || '{"net":"0.1.2","cron":"1.2.30"}'::jsonb AS compared
\gset
\setenv RECOVERY_EXPECTED :compared
SAVEPOINT second_report;
SET LOCAL transaction_read_only = on;
\ir ../../../scripts/deploy/dev-recovery-report.sql
ROLLBACK TO SAVEPOINT second_report;
SELECT is(:'recovery_report'::jsonb->4, '0'::jsonb, 'same signature with a different body fails');
SELECT is((:'recovery_report'::jsonb->>5)::integer, :initial_grants - 1, 'missing direct grant fails');
SELECT is(:'recovery_report'::jsonb->7, 'false'::jsonb, 'a matching version cannot establish membership');
SELECT is(:'recovery_report'::jsonb->8, 'true'::jsonb, 'exact net version matches independently');
SELECT is(:'recovery_report'::jsonb->9, 'false'::jsonb, 'a version prefix cannot verify cron');

SELECT :'fixture'::jsonb || '{"cron":"1.2.3"}'::jsonb AS partial
\gset
\setenv RECOVERY_EXPECTED :partial
SAVEPOINT partial_report;
SET LOCAL transaction_read_only = on;
\ir ../../../scripts/deploy/dev-recovery-report.sql
ROLLBACK TO SAVEPOINT partial_report;
\setenv RECOVERY_EXPECTED
SELECT is(:'recovery_report'::jsonb->8, 'false'::jsonb, 'an installed net version cannot replace missing history');
SELECT is(:'recovery_report'::jsonb->9, 'true'::jsonb, 'cron remains comparable with unavailable net history');
SELECT * FROM finish();
ROLLBACK;
