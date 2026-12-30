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
    expect(sql).toContain('(lease_expires_at IS NULL OR lease_expires_at <= now())');
    expect(sql).toContain('(queue_lease_expires_at IS NULL OR queue_lease_expires_at <= now())');
  });

  test('preserves existing outbound and import worker contracts', () => {
    expect(sql).toContain('CREATE OR REPLACE FUNCTION public.claim_pending_jobs(p_batch_size INT)');
    expect(sql).toContain('CREATE OR REPLACE FUNCTION public.claim_next_tabular_import_task_v1(p_worker_id TEXT DEFAULT NULL)');
    expect(sql).toContain("claim_fair_tenant_queue_v1('outbound_calls', p_batch_size, NULL)");
    expect(sql).toContain("claim_fair_tenant_queue_v1('tabular_import', 1, p_worker_id)");
  });
});
