jest.mock('child_process', () => ({ spawnSync: jest.fn() }));
jest.mock('pg', () => ({ Client: jest.fn() }));

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { spawnSync } = require('child_process');
const { Client } = require('pg');
const { runSuite } = require('../../../scripts/tests/run-pgtap-cloud.js');

const candidates = [
  { name: 'primary', dsn: 'postgresql://primary.invalid/synthetic' },
  { name: 'secondary', dsn: 'postgresql://secondary.invalid/synthetic' },
];
const file = 'synthetic.sql';
const sqlFailures = [
  ['40P01', 'deadlock detected'],
  ['40001', 'could not serialize access due to concurrent update'],
  ['55P03', 'canceling statement due to lock timeout'],
  ['57014', 'canceling statement due to statement timeout'],
];
const successfulProcess = { status: 0 };
let testsDir;
let reporter;
let previousRetrySetting;

beforeEach(() => {
  previousRetrySetting = process.env.PGTAP_RETRY_DEADLOCKS;
  delete process.env.PGTAP_RETRY_DEADLOCKS;
  testsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pgtap-unit-'));
  fs.writeFileSync(path.join(testsDir, file), 'BEGIN;\nSELECT * FROM finish();\nROLLBACK;\n');
  reporter = { prepared: true, recordCaseResults: jest.fn(), close: jest.fn() };
  spawnSync.mockReset();
  Client.mockReset();
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(process.stderr, 'write').mockReturnValue(true);
  jest.spyOn(Atomics, 'wait').mockReturnValue('timed-out');
});

afterEach(() => {
  jest.restoreAllMocks();
  if (previousRetrySetting === undefined) delete process.env.PGTAP_RETRY_DEADLOCKS;
  else process.env.PGTAP_RETRY_DEADLOCKS = previousRetrySetting;
  fs.rmSync(testsDir, { recursive: true, force: true });
});

function mockPsqlFailure(diagnostic, { status = 3, primaryReady = true } = {}) {
  const executeFile = jest.fn()
    .mockReturnValueOnce({ status, stderr: Buffer.from(`${diagnostic}\n`) })
    .mockReturnValue(successfulProcess);
  spawnSync.mockImplementation((command, args, options) => {
    if (command !== 'psql') throw new Error(`Unexpected command ${command}`);
    if (args.includes('--version')) return successfulProcess;
    if (args.includes('select 1')) {
      return { status: primaryReady || options.env.DATABASE_URL === candidates[1].dsn ? 0 : 2 };
    }
    if (!args.includes('-f')) throw new Error('Expected a file execution');
    return executeFile(args.at(-1), options.env.DATABASE_URL);
  });
  return executeFile;
}

test.each(sqlFailures)('fails pgTAP on the first psql attempt for %s', async (sqlstate, message) => {
  const diagnostic = `ERROR:  ${sqlstate}: ${message}`;
  const executeFile = mockPsqlFailure(diagnostic);

  await expect(runSuite(candidates, true, {}, reporter, testsDir)).rejects.toThrow(diagnostic);

  expect(executeFile.mock.calls).toEqual([[path.join(testsDir, file), candidates[0].dsn]]);
  expect(reporter.recordCaseResults).toHaveBeenCalledWith('pgtap', [expect.objectContaining({
    case_key: file,
    status: 'failed',
    error_summary: expect.stringContaining(diagnostic),
  })]);
});

test('a positive legacy retry setting cannot re-enable psql retries', async () => {
  process.env.PGTAP_RETRY_DEADLOCKS = '2';
  const executeFile = mockPsqlFailure('ERROR: deadlock detected');

  await expect(runSuite(candidates, true, {}, reporter, testsDir)).rejects.toThrow('deadlock detected');

  expect(executeFile).toHaveBeenCalledTimes(1);
});

test('readiness may select a second endpoint before the suite, then a connection failure is final', async () => {
  const diagnostic = 'psql: error: connection to server failed: timeout expired';
  const executeFile = mockPsqlFailure(diagnostic, { status: 2, primaryReady: false });

  await expect(runSuite(candidates, true, {}, reporter, testsDir)).rejects.toThrow(diagnostic);

  expect(spawnSync.mock.calls.filter(([, args]) => args.includes('select 1')).map(([, , options]) =>
    options.env.DATABASE_URL)).toEqual(candidates.map(candidate => candidate.dsn));
  expect(executeFile.mock.calls).toEqual([[path.join(testsDir, file), candidates[1].dsn]]);
});

test('batching isolates explicit plans before execution and does not replay a failed batch', async () => {
  const isolatedFile = 'plan.sql';
  fs.writeFileSync(path.join(testsDir, isolatedFile), 'BEGIN;\nSELECT plan(1);\nSELECT * FROM finish();\nROLLBACK;\n');
  const diagnostic = 'ERROR: You tried to plan twice';
  const executeFile = mockPsqlFailure(diagnostic);
  executeFile.mockReset()
    .mockReturnValueOnce(successfulProcess)
    .mockReturnValueOnce({ status: 3, stderr: Buffer.from(diagnostic) })
    .mockReturnValue(successfulProcess);

  await expect(runSuite(candidates, true, { PGTAP_FILES_PER_SESSION: '2' }, reporter, testsDir))
    .rejects.toThrow(diagnostic);

  expect(executeFile.mock.calls.map(([filePath]) => path.basename(filePath)))
    .toEqual([isolatedFile, 'pgtap-batch-1.sql']);
});

test('the Node runner reports an in-flight disconnect without replaying the file', async () => {
  spawnSync.mockReturnValue({ error: Object.assign(new Error('psql missing'), { code: 'ENOENT' }) });
  const executeFile = jest.fn()
    .mockRejectedValueOnce(new Error('Connection terminated unexpectedly'))
    .mockResolvedValue({ rows: [] });
  Client.mockImplementation(() => Object.assign(new EventEmitter(), {
    connect: jest.fn().mockResolvedValue(undefined),
    end: jest.fn().mockResolvedValue(undefined),
    query: (sql) => sql.includes('FROM finish()') ? executeFile() : { rows: [] },
  }));

  await expect(runSuite(candidates, true, { PGTAP_SKIP_FIXTURE_BOOTSTRAP: '1', PGTAP_NODE_FILE_RETRY_DELAY_MS: '1' }, reporter, testsDir))
    .rejects.toThrow('Connection terminated unexpectedly');

  expect(executeFile).toHaveBeenCalledTimes(1);
  expect(reporter.recordCaseResults).toHaveBeenCalledWith('pgtap', [expect.objectContaining({
    case_key: file,
    status: 'failed',
  })]);
});
