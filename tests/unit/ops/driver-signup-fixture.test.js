const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync(require.resolve('../../integration/edge/driver-signup-intake-e2e.test.js'), 'utf8');

// Run the actual allowed-origin case with no network, database or real timeout.
async function runSignup({ timeout, restoreFails }) {
  let setup;
  let run;
  let cleanup;
  const policy = { public_entries: {} };
  const query = jest.fn().mockResolvedValueOnce({ rows: [{ id: 'synthetic' }] })
    .mockResolvedValueOnce({ rows: [{ value: policy }] }).mockResolvedValue({ rows: [] });
  const upsertSettingValue = jest.fn().mockResolvedValueOnce(undefined);
  if (restoreFails) upsertSettingValue.mockRejectedValueOnce(new Error('private database detail'));
  const modules = {
    'node:crypto': { randomUUID: () => 'synthetic-request' },
    pg: { Client: class { query = query; async connect() {} } },
    '../../../scripts/ops/ci/cloud-pool-db-local': { assertLoopbackOnly() {} },
    '../../../scripts/tests/bootstrap/lib/integration-fixtures': { upsertSettingValue },
    '../helpers/integration-fixtures': { getIntegrationFixtureProfile: () => ({ organizations: { alpha: {} } }) },
  };
  const abort = () => { throw Object.assign(new Error('timeout'), { name: 'TimeoutError' }); };
  vm.runInNewContext(source, {
    require: name => modules[name], URL, expect, AbortSignal: { timeout: () => ({}) },
    Date: class extends Date { constructor() { super(0); } },
    process: { env: { DATABASE_URL: 'synthetic', SUPABASE_URL: 'https://example.invalid' } },
    describe: (_, body) => body(), beforeAll: body => { setup = body; }, afterAll() {},
    afterEach: body => { cleanup = body; },
    test: Object.assign((_, body) => { run = body; }, { each: () => () => {} }),
    fetch: async () => timeout === 'headers' ? abort() : {
      status: 400, json: async () => timeout === 'body' ? abort() : { ok: false, error: { code: 'turnstile_required' } },
    },
  });
  await setup();
  const errors = [];
  for (const body of [run, cleanup].filter(Boolean)) {
    try {
      await body();
    } catch (error) {
      errors.push(error.message);
    }
  }
  expect(upsertSettingValue).toHaveBeenCalledTimes(2);
  expect(upsertSettingValue.mock.calls[1][1].value).toBe(policy);
  return errors;
}

const restoreMessage = 'Failed to restore driver signup fixture policy';

test.each(['headers', 'body'])('reports both %s timeout and failed policy restoration safely', async timeout => {
  expect(await runSignup({ timeout, restoreFails: true })).toEqual([
    expect.stringMatching(new RegExp(`no response ${timeout}.*synthetic-request`)), restoreMessage,
  ]);
});

test('reports restoration alone without database details', async () => {
  expect(await runSignup({ restoreFails: true })).toEqual([restoreMessage]);
});

test('successful restoration preserves the request outcome', async () => {
  expect(await runSignup({ timeout: 'headers' })).toEqual([expect.stringContaining('no response headers')]);
  expect(await runSignup({})).toEqual([]);
});
