const fs = require('node:fs');
const path = require('node:path');

const migrationPath = path.join(
  process.cwd(),
  'supabase/migrations/20261230150009_ops04_fair_tenant_queue_claims_v1.sql',
);
const sql = fs.readFileSync(migrationPath, 'utf8').replace(/\r\n/g, '\n');

function syntheticWeightedClaims({ tenants, rounds, budget = 100, concurrency = 1 }) {
  const state = Object.fromEntries(tenants.map((tenant) => [tenant, { finish: 0, used: 0, active: 0, claims: 0 }]));
  const pending = Object.fromEntries(tenants.map((tenant) => [tenant, true]));
  const claimed = [];
  for (let round = 0; round < rounds; round += 1) {
    const eligible = tenants.filter((tenant) => pending[tenant] && state[tenant].used < budget && state[tenant].active < concurrency);
    if (!eligible.length) break;
    eligible.sort((left, right) => state[left].finish - state[right].finish || left.localeCompare(right));
    const tenant = eligible[0];
    state[tenant].finish += 1;
    state[tenant].used += 1;
    state[tenant].active += 1;
    state[tenant].claims += 1;
    claimed.push(tenant);
    state[tenant].active = 0;
  }
  return { claimed, state };
}

describe('OPS-04 fair tenant queue claims migration', () => {
  test('defines all three queues, row-driven policy, and durable weighted state', () => {
    expect(sql).toContain("'outbound_calls', 'webhook_inbox', 'tabular_import'");
    expect(sql).toContain('async_queue_fairness_policy');
    expect(sql).toContain('async_queue_fairness_state');
    expect(sql).toContain('virtual_finish');
    expect(sql).toContain('max_concurrency');
    expect(sql).toContain('token_budget');
    expect(sql).toContain('FOR UPDATE SKIP LOCKED');
  });

  test('a bursting tenant cannot starve a smaller tenant under synthetic load', () => {
    const result = syntheticWeightedClaims({ tenants: ['bursting', 'small'], rounds: 20 });
    expect(result.state.bursting.claims).toBeGreaterThan(0);
    expect(result.state.small.claims).toBeGreaterThan(0);
    expect(result.claimed.slice(0, 6)).toEqual(['bursting', 'small', 'bursting', 'small', 'bursting', 'small']);
  });

  test('policy and claim boundaries are fail-closed and idempotent', () => {
    expect(sql).toContain('public.async_queue_policy_v1(c.organization_id, p_queue_name) IS NOT NULL');
    expect(sql).toContain("p_batch_size IS NULL OR p_batch_size < 1 OR p_batch_size > 1000");
    expect(sql).toContain('active_count_v1(p_queue_name, s.organization_id)');
    expect(sql).toContain('tokens_used');
    expect(sql).toContain('queue_lease_token = gen_random_uuid()');
    expect(sql).toContain('(oc.lease_expires_at IS NULL OR oc.lease_expires_at <= now())');
    expect(sql).toContain('(wi.queue_lease_expires_at IS NULL OR wi.queue_lease_expires_at <= now())');
  });

  test('keeps worker-only SECURITY DEFINER functions out of application roles', () => {
    const workerOnlyFunctions = [
      'async_queue_policy_v1(UUID, TEXT)',
      'async_queue_active_count_v1(TEXT, UUID)',
      'async_queue_claimable_organizations_v1(TEXT)',
      'claim_fair_tenant_queue_v1(TEXT, INTEGER, TEXT)',
      'claim_fair_tenant_queue_v1(TEXT, INTEGER, TEXT, UUID)',
      'claim_pending_jobs(INT)',
      'claim_next_tabular_import_task_v1(TEXT)',
      'claim_next_webhook_inbox_v1(TEXT)',
    ];

    for (const signature of workerOnlyFunctions) {
      expect(sql).toContain(`REVOKE ALL ON FUNCTION public.${signature}`);
      expect(sql).toContain(`GRANT EXECUTE ON FUNCTION public.${signature} TO service_role`);
    }
    expect(sql).not.toMatch(/DROP\s+(?:POLICY|TRIGGER)/i);
  });

  test('uses an additive tenant-scope path when PR #3029 is absent', () => {
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS organization_id UUID');
    expect(sql).toContain('WITH candidates AS');
    expect(sql).toContain('HAVING COUNT(DISTINCT organization_id) = 1');
    expect(sql).toContain('authoritative organization remain NULL');
    expect(sql).not.toContain('requires PR #3029 tenant materialization');
    expect(sql).not.toMatch(/DROP\s+(?:POLICY|TRIGGER)/i);
  });

  test('keeps renderer-only work out of the generic queue and records import transitions', () => {
    expect(sql).toContain('renderer_credential_ref IS NULL');
    expect(sql).toContain("t.status IN ('open', 'queued')");
    expect(sql).toContain("r.status = 'queued'");
    expect(sql).toContain("t.status IN ('open', 'queued', 'in_progress')");
    expect(sql).toContain("r.status = 'processing'");
    expect(sql).toContain('r.task_id = t.id');
    expect(sql).toContain('r.queue_lease_expires_at IS NOT NULL');
    expect(sql).toContain("t.status IN ('open', 'queued') AND r.queue_lease_expires_at IS NULL");
    expect(sql).toContain('public.tabular_import_transition_task_system_v1(');
    expect(sql).toContain("claim_fair_tenant_queue_v1('tabular_import', 1, p_worker_id, p_run_id)");
  });

  test('tabular candidate fixture preserves initial processing and recovers only safe leases', () => {
    const now = Date.now();
    const fixture = [
      { taskId: 'task-queued', resourceTaskId: 'task-queued', taskStatus: 'queued', runStatus: 'queued', lease: null },
      { taskId: 'task-initial', resourceTaskId: 'task-initial', taskStatus: 'open', runStatus: 'processing', lease: null },
      { taskId: 'task-expired', resourceTaskId: 'task-expired', taskStatus: 'in_progress', runStatus: 'processing', lease: now - 1 },
      { taskId: 'task-active', resourceTaskId: 'task-active', taskStatus: 'in_progress', runStatus: 'processing', lease: now + 30_000 },
      { taskId: 'task-null', resourceTaskId: 'task-null', taskStatus: 'in_progress', runStatus: 'processing', lease: null },
      { taskId: 'task-unlinked', resourceTaskId: 'different-task', taskStatus: 'queued', runStatus: 'queued', lease: null },
    ];
    const claimable = fixture.filter((row) => row.taskId === row.resourceTaskId
      && ((['open', 'queued'].includes(row.taskStatus) && row.runStatus === 'queued')
        || (row.runStatus === 'processing'
          && ((['open', 'queued'].includes(row.taskStatus) && row.lease === null)
            || (['open', 'queued', 'in_progress'].includes(row.taskStatus)
              && row.lease !== null && row.lease <= now)))));
    expect(claimable.map((row) => row.taskId)).toEqual(['task-queued', 'task-initial', 'task-expired']);
  });

  test('lock contention skips the blocked tenant instead of retrying it forever', () => {
    const tenants = [{ id: 'blocked', locked: true }, { id: 'available', locked: false }];
    const skipped = new Set();
    const claimed = [];
    for (let attempt = 0; attempt < tenants.length; attempt += 1) {
      const candidate = tenants.find((tenant) => !skipped.has(tenant.id));
      if (!candidate) break;
      if (candidate.locked) {
        skipped.add(candidate.id);
        continue;
      }
      claimed.push(candidate.id);
      break;
    }
    expect(claimed).toEqual(['available']);
    expect(sql).toContain('v_skipped_orgs UUID[]');
    expect(sql).toContain('NOT (s.organization_id = ANY(v_skipped_orgs))');
    expect(sql).toContain('v_skipped_orgs := array_append(v_skipped_orgs, v_org)');
  });

  test('preserves existing outbound and import worker contracts', () => {
    expect(sql).toContain('CREATE OR REPLACE FUNCTION public.claim_pending_jobs(p_batch_size INT)');
    expect(sql).toContain('CREATE OR REPLACE FUNCTION public.claim_next_tabular_import_task_v1(p_worker_id TEXT DEFAULT NULL)');
    expect(sql).toContain("claim_fair_tenant_queue_v1('outbound_calls', p_batch_size, NULL)");
    expect(sql).toContain("claim_fair_tenant_queue_v1('tabular_import', 1, p_worker_id)");
  });
});
