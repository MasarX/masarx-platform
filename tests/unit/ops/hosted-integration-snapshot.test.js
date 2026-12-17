const fs = require('node:fs');
const { snapshotHostedDatabase, snapshotIntegrationDatabase } = require('../../../scripts/ci-hosted/backend.cjs');

test.each([
  ['integration_pristine', snapshotIntegrationDatabase, 'stop', 'start', '42'],
  ['rollback_checkpoint', options => snapshotHostedDatabase(options, 'rollback_checkpoint'), 'pause', 'unpause', undefined],
])('%s isolates services and copies the template without forced checkpoints', async (database, snapshot, before, after, oid) => {
  const disk = jest.spyOn(fs, 'statfsSync').mockReturnValue({ bavail: 8 * 2 ** 20, bsize: 1024 });
  const admin = jest.fn()
    .mockResolvedValueOnce('4096')
    .mockResolvedValueOnce(JSON.stringify({
      rolconnlimit: -1,
      rolsuper: false,
      logLevel: 'warning',
      restoreLogging: 'ALTER SYSTEM RESET log_min_messages',
    }))
    .mockResolvedValueOnce('')
    .mockResolvedValueOnce('t')
    .mockResolvedValueOnce('debug2')
    .mockResolvedValueOnce(JSON.stringify({ owner: 'fixture_owner', limit: -1, explicitAcl: false }))
    .mockResolvedValueOnce('')
    .mockResolvedValueOnce('0')
    .mockResolvedValueOnce('')
    .mockResolvedValueOnce('[]')
    .mockResolvedValueOnce('')
    .mockResolvedValueOnce('-1')
    .mockResolvedValueOnce('t')
    .mockResolvedValueOnce('warning')
    .mockResolvedValueOnce('42');
  const storage = 'supabase_storage_fixture';
  const checked = jest.fn().mockResolvedValueOnce('supabase_db_fixture\n' + storage).mockResolvedValue('');

  try {
    await expect(snapshot({
      checked, env: {}, admin, dockerRoot: '.', project: 'fixture', summary: { stages: [] },
    })).resolves.toBe(oid);
    expect(checked.mock.calls.map(([, args]) => args[0])).toEqual(['ps', before, after]);
    expect(checked.mock.calls.slice(1).map(([, args]) => args.at(-1))).toEqual([storage, storage]);
    const sql = admin.mock.calls.flat();
    expect(sql).toContain('ALTER DATABASE postgres ALLOW_CONNECTIONS false');
    expect(sql).toContain("SELECT count(*) FROM pg_stat_activity WHERE datname = 'postgres'");
    expect(sql).toContain('ALTER DATABASE postgres ALLOW_CONNECTIONS true');
    const orderOf = command => admin.mock.invocationCallOrder[admin.mock.calls.findIndex(([query]) => query === command)];
    expect(checked.mock.invocationCallOrder[1]).toBeLessThan(orderOf('ALTER ROLE postgres CONNECTION LIMIT 0'));
    expect(checked.mock.invocationCallOrder[2]).toBeGreaterThan(orderOf('ALTER SYSTEM RESET log_min_messages'));
    expect(sql.filter(query => query.startsWith('CREATE DATABASE '))).toEqual([
      `CREATE DATABASE ${database} TEMPLATE postgres STRATEGY WAL_LOG OWNER fixture_owner CONNECTION LIMIT -1`,
    ]);
  } finally {
    disk.mockRestore();
  }
});
