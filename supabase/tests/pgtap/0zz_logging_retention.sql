-- Test: Logging retention policies are configured for archive/TTL

BEGIN;

CREATE EXTENSION IF NOT EXISTS pgtap;

SELECT plan(2);

-- Retention months present and > 0
SELECT ok(
  NOT EXISTS (
    SELECT 1
      FROM partitioning_config
     WHERE table_name IN ('decision_log','webhook_log','api_call_log','settings_resolution_log','audit_table_changes')
       AND COALESCE(retention_months, 0) <= 0
  ),
  'Log tables have retention_months configured'
);

-- An old partition of a technical log is dropped. Decisions are archived and raw audit partitions stay attached.
SELECT is(
  (SELECT string_agg(table_name || ' ' || retention_months || ' ' || (config ->> 'retention_policy'), ', ' ORDER BY table_name)
     FROM partitioning_config
    WHERE table_name IN ('decision_log','webhook_log','api_call_log','settings_resolution_log','audit_table_changes','ops_alerts','provider_health_logs')),
  'api_call_log 3 delete, audit_table_changes 6 retain, decision_log 12 archive, ops_alerts 3 delete, provider_health_logs 3 delete, settings_resolution_log 12 delete, webhook_log 3 delete',
  'every log has its period, and only decisions move to the archive'
);

SELECT finish();

ROLLBACK;
