const fs = require('fs');
const path = require('path');

const migrationPath = path.resolve(
  __dirname,
  '../../../supabase/migrations/20261230100515_track5_metric_rollups_v1.sql',
);

describe('Track 5 metric rollups migration contract', () => {
  const sql = fs.readFileSync(migrationPath, 'utf8');

  test('keeps metric definitions row-driven and covers every requested signal', () => {
    for (const table of [
      'ops_metric_rollup_config',
      'ops_metric_observations',
      'ops_metric_rollups',
      'ops_metric_alerts',
    ]) {
      expect(sql).toContain(`public.${table}`);
    }
    for (const metric of [
      'request_latency',
      'db_query_latency',
      'db_pool_utilization',
      'db_wal_bytes',
      'db_partition_health',
      'edge_invocation',
      'queue_dwell',
      'queue_lag',
      'webhook_failure_rate',
      'tenant_resource_usage',
    ]) {
      expect(sql).toContain(`'${metric}'`);
    }
  });

  test('has tenant-safe writer and owner read grants with a service-only worker', () => {
    expect(sql).toMatch(/REVOKE ALL ON FUNCTION public\.record_ops_metric_observation_v1/);
    expect(sql).toMatch(/GRANT EXECUTE ON FUNCTION public\.record_ops_metric_observation_v1[\s\S]+TO authenticated, service_role/);
    expect(sql).toMatch(/REVOKE ALL ON FUNCTION public\.run_ops_metric_rollup_worker_v1\(\) FROM PUBLIC, anon, authenticated/);
    expect(sql).toMatch(/GRANT EXECUTE ON FUNCTION public\.run_ops_metric_rollup_worker_v1\(\) TO service_role/);
    expect(sql).toMatch(/GRANT EXECUTE ON FUNCTION public\.get_ops_metric_owner_rollups_v1[\s\S]+TO authenticated/);
    expect(sql).toContain('public.current_user_org_id()');
  });

  test('schedules a bounded continuous worker and registers the Console route', () => {
    expect(sql).toContain("cron.schedule('ops_metric_rollup_tick','* * * * *'");
    expect(sql).toContain("'/insights/metric-health'");
    expect(sql).toContain('observability.read');
    expect(sql).toContain('saas_entitlement_usage_v1');
    expect(sql).toContain("jsonb_build_object('resource_key', item.key)");
  });
});
