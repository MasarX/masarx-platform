const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const root = path.resolve(__dirname, '../../../supabase/functions');
const compile = source => ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const hotpath = compile(fs.readFileSync(path.join(root, '_shared/db-hotpath.ts'), 'utf8'));
const renderer = fs.readFileSync(path.join(root, 'label-renderer/index.ts'), 'utf8');
const dispatch = compile(renderer.slice(renderer.indexOf('const callRendererRpc ='),
  renderer.indexOf('const splitRunsByScript =')) + '\nexports.call = callRendererRpc;');

let shared;
beforeAll(async () => {
  shared = await import('../../../supabase/functions/_shared/mod.mjs');
});
beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

function fixture({ probe, query }) {
  const sql = Object.assign(jest.fn(() => probe ?? Promise.resolve([])), {
    unsafe: jest.fn(() => query), end: jest.fn(),
  });
  const db = {};
  new Function('exports', 'require', hotpath)(db, name => {
    if (name.startsWith('npm:postgres@')) return { default: () => sql };
    if (name === './mod.mjs') return { ...shared, readEnv: () => 'postgresql://fixture.invalid/db' };
    throw new Error('Unexpected dependency');
  });
  const api = {};
  new Function('exports', 'executeHotpathRpc', 'logRenderer', dispatch)(api, db.executeHotpathRpc, jest.fn());
  const rpc = jest.fn(async () => ({ data: 'via-rest', error: null }));
  const call = () => api.call({ rpc }, 'complete_label_jobs', { p_results: [] }, 'direct_pooler');
  return { sql, rpc, call };
}

test.each(['probe', 'query'])('a stalled pooler %s is cancelled without replaying a write', async phase => {
  const stalled = Object.assign(new Promise(() => {}), { cancel: jest.fn() });
  const { sql, rpc, call } = fixture({ [phase]: stalled });
  const result = call();
  await jest.advanceTimersByTimeAsync(9999);
  expect(stalled.cancel).not.toHaveBeenCalled();
  await jest.advanceTimersByTimeAsync(1);
  expect(stalled.cancel).toHaveBeenCalledTimes(1);
  await expect(result).resolves.toMatchObject({
    data: null, transport: 'direct_pooler', error: { code: 'edge_request_timeout' },
  });
  expect(sql.unsafe).toHaveBeenCalledTimes(phase === 'probe' ? 0 : 1);
  expect(rpc).not.toHaveBeenCalled();
  expect(jest.getTimerCount()).toBe(0);
});

test('healthy writes retain typed results and ordinary pooler errors still fall back', async () => {
  const query = Object.assign(Promise.resolve([{ value: { count: 2 } }]), { cancel: jest.fn() });
  const { rpc, call, sql } = fixture({ query });
  await expect(call()).resolves.toEqual({ data: { count: 2 }, error: null, transport: 'direct_pooler' });
  expect(rpc).not.toHaveBeenCalled();
  sql.unsafe.mockRejectedValueOnce(new Error('pooler unavailable'));
  await expect(call()).resolves.toEqual({ data: 'via-rest', error: null, transport: 'rest_rpc' });
  expect(rpc).toHaveBeenCalledTimes(1);
  expect(query.cancel).not.toHaveBeenCalled();
  expect(jest.getTimerCount()).toBe(0);
});
