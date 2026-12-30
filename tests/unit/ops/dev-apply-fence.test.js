const { EventEmitter } = require('node:events');
const { spawnSync } = require('node:child_process');
const { URL } = require('node:url');
const { acquireFence, pushOnce, recordAttempt, withFence } = require('../../../scripts/deploy/dev-apply-fence.cjs');

function dbFor(queries) {
  const db = {
    calls: [],
    on: jest.fn(),
    query: jest.fn(async (sql, params) => {
      db.calls.push([sql, params]);
      return queries(sql, params);
    }),
    end: jest.fn(async () => {}),
  };
  return db;
}

test('zero-cron targets commit without querying or mutating cron objects', async () => {
  const db = dbFor(sql => {
    if (sql === 'BEGIN') return { rows: [] };
    if (sql.includes('pg_try_advisory_lock')) return { rows: [{ acquired: true, cron: false, workers: true }] };
    if (sql === 'COMMIT') return { rows: [] };
    throw new Error(`unexpected SQL: ${sql}`);
  });
  const fence = await acquireFence(db);
  expect(fence).toMatchObject({ count: 0, wake: false, restore: null });
  expect(db.calls.map(([sql]) => sql).join('\n')).not.toMatch(/FROM cron\.job|UPDATE public\.cron_config/);
});

test('busy and stale recovery fences fail closed before pausing jobs', async () => {
  const busy = dbFor(sql => sql.includes('pg_try_advisory_lock')
    ? { rows: [{ acquired: false, cron: true, workers: true }] }
    : { rows: [] });
  await expect(acquireFence(busy)).rejects.toThrow('apply busy');

  const stale = dbFor(sql => {
    if (sql === 'BEGIN') return { rows: [] };
    if (sql.includes('pg_try_advisory_lock')) return { rows: [{ acquired: true, cron: true, workers: true }] };
    if (sql.includes('SELECT jobid')) return { rows: [{ recovery: true, jobid: '9' }] };
    throw new Error(`unexpected SQL: ${sql}`);
  });
  await expect(acquireFence(stale)).rejects.toThrow('previous recovery pending');
});

test('active outbound leases stop the apply before the push starts', async () => {
  const db = dbFor(sql => {
    if (sql.startsWith('SET ')) return { rows: [] };
    if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [] };
    if (sql.includes('pg_try_advisory_lock')) return { rows: [{ acquired: true, cron: true, workers: true }] };
    if (sql.includes('SELECT jobid')) return { rows: [] };
    if (sql.startsWith('SELECT cron.alter_job')) return { rows: [] };
    if (sql.startsWith('UPDATE public.cron_config')) return { rowCount: 1, rows: [] };
    if (sql.startsWith('SELECT cron.schedule')) return { rows: [] };
    if (sql.includes("to_regclass('public.outbound_calls')")) return { rows: [{ running: false, outbound: true }] };
    if (sql.includes('FROM public.outbound_calls')) return { rowCount: 1, rows: [{}] };
    if (sql.startsWith('DO $resume$')) return { rows: [] };
    if (sql.includes('EXISTS (SELECT FROM cron.job WHERE')) return { rows: [{ pending: false, resumed: true }] };
    if (sql.includes('pg_advisory_unlock')) return { rows: [] };
    throw new Error(`unexpected SQL: ${sql}`);
  });
  const push = jest.fn();
  await expect(withFence(db, push, () => {}, null, async () => {})).rejects.toThrow('active lease');
  expect(push).not.toHaveBeenCalled();
  expect(db.end).toHaveBeenCalled();
});

test('pushOnce strips the URL password and passes it only through PGPASSWORD', async () => {
  const child = new EventEmitter();
  child.kill = jest.fn();
  const spawnProcess = jest.fn((cli, args, options) => {
    expect(cli).toBe('/tmp/supabase');
    expect(args).toEqual(['db', 'push', '--db-url', expect.stringContaining('options=-c+lock_timeout%3D3s'), '--yes']);
    expect(args.join(' ')).not.toContain('secret');
    expect(options.env.PGPASSWORD).toBe('secret');
    process.nextTick(() => child.emit('close', 0));
    return child;
  });
  const url = new URL('postgresql://postgres:secret@db.example.test:5432/postgres');
  await expect(pushOnce('/tmp/supabase', url, 'secret', new AbortController().signal, spawnProcess)).resolves.toBe(0);
  expect(url.password).toBe('');
  expect(spawnProcess).toHaveBeenCalledTimes(1);
});

test.each([
  [{ DEPLOY_ENV: 'stg', SUPABASE_DB_PASSWORD: 'secret' }, 'invalid target'],
  [{ DEPLOY_ENV: 'dev', GITHUB_STEP_SUMMARY: '/tmp/summary' }, 'invalid target'],
])('rejects unsafe CLI startup environment %j', (env, message) => {
  const result = spawnSync(process.execPath, ['scripts/deploy/dev-apply-fence.cjs', '/tmp/supabase'], {
    cwd: process.cwd(), env: { ...process.env, ...env }, encoding: 'utf8',
  });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('DEV database apply fence failed');
  expect(result.stdout + result.stderr).not.toContain(message);
});


test.each([
  [undefined, 'GITHUB_OUTPUT is required'],
  ['/tmp', 'EISDIR'],
])('recordAttempt fails closed for missing or unwritable GITHUB_OUTPUT (%s)', (output, message) => {
  const env = { ...process.env };
  if (output === undefined) delete env.GITHUB_OUTPUT;
  else env.GITHUB_OUTPUT = output;
  const result = spawnSync(process.execPath, ['-e',
    "require('./scripts/deploy/dev-apply-fence.cjs').recordAttempt()"],
  { cwd: process.cwd(), env, encoding: 'utf8' });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(message);
});

test('attempt recording happens before repair preparation and the migration push', async () => {
  const db = dbFor(sql => {
    if (sql.startsWith('SET ') || sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [] };
    if (sql.includes('pg_try_advisory_lock')) return { rows: [{ acquired: true, cron: false, workers: false }] };
    if (sql.includes('pg_advisory_unlock')) return { rows: [] };
    throw new Error(`unexpected SQL: ${sql}`);
  });
  const events = [];
  await withFence(
    db,
    () => { events.push('push'); return Promise.resolve(0); },
    line => events.push(line),
    async () => { events.push('prepare'); },
    async () => {},
    () => events.push('attempt'),
  );
  expect(events).toEqual([
    'Paused 0 scheduled jobs. Outbound wake unchanged.',
    'attempt',
    'prepare',
    'Migration push starting.',
    'push',
    'Migration push exited with status 0.',
    'Fence cleanup verified.',
  ]);
});
