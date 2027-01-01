const fs = require('node:fs');
const path = require('node:path');

const sql = fs.readFileSync(
  path.join(__dirname, '../../../supabase/migrations/20261231165315_track5_alert_escalation_worker_v1.sql'),
  'utf8',
);
const worker = sql.slice(sql.indexOf('CREATE FUNCTION public.run_alert_escalation_worker()'));

describe('alert escalation migration concurrency and privilege boundaries', () => {
  test('concurrent ticks serialize cadence before locking source alerts and queued jobs together', () => {
    expect(worker).toMatch(/FOR UPDATE OF c SKIP LOCKED[\s\S]+check_throttle\(v_worker\)/);
    expect(worker).toMatch(/ORDER BY j\.due_at, j\.alert_trigger_id, ordering\.step_order, j\.id LIMIT v_throttle\.batch_size\s+FOR UPDATE OF a, j SKIP LOCKED/);
    expect(sql).toMatch(/UNIQUE \(alert_trigger_id, step_id\)/);
    expect(sql).toMatch(/ON CONFLICT \(alert_trigger_id, step_id\) DO NOTHING/);
  });

  test('the enqueue and receipt share the exception rollback boundary and no raw error is retained', () => {
    const attempt = worker.match(/BEGIN\s+v_call := public\.enqueue_alert_escalation_v1[\s\S]*?EXCEPTION WHEN OTHERS THEN/)[0];
    expect(attempt).toContain('outbound_call_id = v_call');
    expect(worker).toContain('last_error_code = SQLSTATE');
    expect(worker).not.toMatch(/SQLERRM/i);
    expect(sql).toContain("SET app.workflow_run_id = '' SET app.workflow_run_step_id = ''");
  });

  test('only the zero-argument worker is exposed and it cannot accept arbitrary routing data', () => {
    expect(sql.match(/GRANT EXECUTE ON FUNCTION [^;]+;/g)).toEqual([
      'GRANT EXECUTE ON FUNCTION public.run_alert_escalation_worker() TO service_role;',
    ]);
    expect(sql).toMatch(/REVOKE ALL ON FUNCTION public\.enqueue_alert_escalation_v1\([^)]+\)\s+FROM PUBLIC, anon, authenticated, service_role/);
    expect(sql).not.toMatch(/p_override_url|INSERT INTO public\.outbound_calls|UPDATE public\.outbound_calls/i);
  });
});
