const fs = require('fs');
const path = require('path');

const migrationPath = path.resolve(
  __dirname,
  '../../../supabase/migrations/20261231165005_track5_metric_rollups_v1.sql',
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

  test('has service-only writer and worker with authorized owner reads', () => {
    expect(sql).toMatch(/REVOKE ALL ON FUNCTION public\.record_ops_metric_observation_v1/);
    expect(sql).toMatch(/GRANT EXECUTE ON FUNCTION public\.record_ops_metric_observation_v1\([^)]+\) TO service_role/);
    expect(sql).toMatch(/REVOKE ALL ON FUNCTION public\.run_ops_metric_rollup_worker_v1\(\) FROM PUBLIC, anon, authenticated/);
    expect(sql).toMatch(/GRANT EXECUTE ON FUNCTION public\.run_ops_metric_rollup_worker_v1\(\) TO service_role/);
    expect(sql).toMatch(/GRANT EXECUTE ON FUNCTION public\.get_ops_metric_owner_rollups_v1[\s\S]+TO authenticated/);
    expect(sql).toContain('public.current_user_org_id()');
    expect(sql).toContain("public.user_has_capability_v1('observability.read')");
    expect(sql).toContain("RAISE EXCEPTION 'Capability denied: observability.read'");
    expect(sql).toMatch(/CREATE OR REPLACE FUNCTION api\.get_ops_metric_owner_rollups_v1[\s\S]+?LANGUAGE plpgsql/);
  });

  test('uses additive policies with UI RPC executor applicability', () => {
    expect(sql).not.toMatch(/DROP POLICY\s+IF EXISTS\s+ops_metric_/i);
    for (const policy of [
      'ops_metric_config_tenant_read',
      'ops_metric_rollups_tenant_read',
      'ops_metric_alerts_tenant_read',
    ]) {
      expect(sql).toMatch(new RegExp(
        `CREATE POLICY ${policy}[\\s\\S]+?TO authenticated, ui_rpc_executor\\b`,
      ));
    }
  });

  test('schedules a bounded continuous worker and registers the Console route', () => {
    expect(sql).toContain("cron.schedule('ops_metric_rollup_tick','* * * * *'");
    expect(sql).toMatch(/IF to_regclass\('public\.edge_invocation_metrics'\) IS NOT NULL THEN\s+EXECUTE \$edge\$[^$]+FROM public\.edge_invocation_metrics/);
    expect(sql).toContain("'/insights/metric-health'");
    expect(sql).toContain('observability.read');
    expect(sql).toContain('saas_entitlement_usage_v1');
    expect(sql).toContain("jsonb_build_object('resource_key', item.key)");
    expect(sql).toContain("r.dimensions->>'resource_key'");
    expect(sql).toContain('r.dimensions::text');
  });
});
