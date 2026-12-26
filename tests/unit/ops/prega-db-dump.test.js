const childProcess = require('child_process');
const fs = require('fs');
const { SUPABASE_CA_PATH } = require('../../../scripts/utils/pg-tls');
const {
  buildDockerPgDumpArgs,
  buildPgDumpArgs,
  buildPgDumpEnv,
  ensureArgsValid,
  isPgDumpMissingFailure,
  isServerVersionMismatchFailure,
  parseArgs,
} = require('../../../scripts/ops/prega-db-dump');

describe('prega-db-dump', () => {
  test('parseArgs reads schema mode and file path', () => {
    const parsed = parseArgs(['--schema', '--file', 'docs/ops/evidence/schema.sql']);
    expect(parsed.schema).toBe(true);
    expect(parsed.data).toBe(false);
    expect(parsed.file).toBe('docs/ops/evidence/schema.sql');
  });

  test('parseArgs reads data mode and lock timeout', () => {
    const parsed = parseArgs(['--data', '--file=data.dump', '--lock-wait-timeout=45s']);
    expect(parsed.data).toBe(true);
    expect(parsed.file).toBe('data.dump');
    expect(parsed.lockWaitTimeout).toBe('45s');
  });

  test('ensureArgsValid requires exactly one mode and file', () => {
    expect(() => ensureArgsValid({ schema: false, data: false, file: 'x' })).toThrow(
      'Select one mode',
    );
    expect(() => ensureArgsValid({ schema: true, data: true, file: 'x' })).toThrow(
      'Select only one mode',
    );
    expect(() => ensureArgsValid({ schema: true, data: false, file: '' })).toThrow(
      'Missing required --file argument',
    );
    expect(() => ensureArgsValid({ schema: true, data: false, file: 'schema.sql' })).not.toThrow();
  });

  const password = `synthetic ${process.pid}/@`;
  const remoteDsn = ['postgresql', '://', 'user.ref', ':', encodeURIComponent(password),
    '@', 'db.example.test:6543/postgres?sslmode=no-verify&hostaddr=192.0.2.10'].join('');

  test('buildPgDumpEnv carries the connection and verifies a remote server', () => {
    expect(buildPgDumpEnv(remoteDsn)).toEqual({
      PGHOST: 'db.example.test',
      PGHOSTADDR: '192.0.2.10',
      PGPORT: '6543',
      PGUSER: 'user.ref',
      PGPASSWORD: password,
      PGDATABASE: 'postgres',
      PGSSLMODE: 'verify-full',
      PGSSLROOTCERT: SUPABASE_CA_PATH,
    });
  });

  test('pg_dump gets the password in its environment and never in its arguments', () => {
    const spawn = jest.spyOn(childProcess, 'spawnSync').mockReturnValue({ status: 0, stdout: '', stderr: '' });
    const mkdir = jest.spyOn(fs, 'mkdirSync').mockReturnValue(undefined);
    try {
      jest.isolateModules(() => {
        const fresh = require('../../../scripts/ops/prega-db-dump');
        fresh.runPgDump({ schema: true, file: 'out/schema.sql' }, remoteDsn);
        fresh.runDockerPgDump({ schema: true, file: 'out/schema.sql' }, remoteDsn);
      });
      expect(spawn.mock.calls.map(([command]) => command)).toEqual(['pg_dump', 'docker']);
      for (const [, args, options] of spawn.mock.calls) {
        expect(args.join(' ')).not.toContain('synthetic');
        expect(options.env.PGPASSWORD).toBe(password);
      }
    } finally {
      spawn.mockRestore();
      mkdir.mockRestore();
    }
  });

  test('buildDockerPgDumpArgs passes variable names and mounts the CA', () => {
    const args = buildDockerPgDumpArgs({
      hostMount: '/out', image: 'postgres:17', pgArgs: ['--schema-only'], pgEnv: buildPgDumpEnv(remoteDsn),
    });
    expect(args.join(' ')).toContain('--env PGPASSWORD --env');
    expect(args.join(' ')).toContain(`-v ${SUPABASE_CA_PATH}:/database-ca.crt:ro --env PGSSLROOTCERT=/database-ca.crt`);
    expect(args.slice(-3)).toEqual(['postgres:17', 'pg_dump', '--schema-only']);
  });

  test('buildPgDumpArgs emits schema and data variants', () => {
    const schemaArgs = buildPgDumpArgs({
      targetFile: 'schema.sql',
      mode: 'schema',
      lockWaitTimeout: '30s',
    });
    expect(schemaArgs).toEqual(expect.arrayContaining(['--schema-only', '--schema=public']));
    expect(schemaArgs).toEqual(expect.arrayContaining(['--lock-wait-timeout=30s']));

    const dataArgs = buildPgDumpArgs({
      targetFile: 'data.dump',
      mode: 'data',
      lockWaitTimeout: '',
    });
    expect(dataArgs).toEqual(expect.arrayContaining(['--data-only', '--format=custom', '--compress=9']));
  });

  test('isPgDumpMissingFailure detects missing pg_dump', () => {
    expect(isPgDumpMissingFailure('spawnSync pg_dump ENOENT')).toBe(true);
    expect(isPgDumpMissingFailure('pg_dump: command not found')).toBe(true);
    expect(isPgDumpMissingFailure('network is unreachable')).toBe(false);
  });

  test('isServerVersionMismatchFailure detects pg_dump/server mismatch signatures', () => {
    expect(
      isServerVersionMismatchFailure('pg_dump: detail: server version: 17.6; pg_dump version: 16.11'),
    ).toBe(true);
    expect(isServerVersionMismatchFailure('pg_dump: error: aborting because of server version mismatch')).toBe(true);
    expect(isServerVersionMismatchFailure('connection refused')).toBe(false);
  });
});
