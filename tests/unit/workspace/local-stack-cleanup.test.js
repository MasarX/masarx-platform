jest.mock('child_process', () => ({ spawnSync: jest.fn() }));
jest.mock('fs', () => ({
  existsSync: jest.fn().mockReturnValue(false),
  mkdirSync: jest.fn(),
  readFileSync: jest.fn(),
  realpathSync: jest.requireActual('fs').realpathSync,
  writeFileSync: jest.fn(),
}));

const { spawnSync } = require('child_process');
const fs = require('fs');
const { resolveWorkspaceProjectId } = require('../../../scripts/ops/workspace/local-config');

const workspace = 'wk-synthetic';
const container = `masarx_db_${workspace}`;

beforeEach(() => {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    WORKSPACE_NAME: workspace,
    WORKSPACE_BACKEND_ALLOCATION_RECEIPT: 'synthetic-allocation.json',
    SUPABASE_PROJECT_ID: resolveWorkspaceProjectId('wk-sibling'),
  });
  jest.spyOn(console, 'log').mockImplementation(() => {});
  spawnSync.mockReset().mockReturnValue({ status: 0 });
});

afterEach(() => jest.restoreAllMocks());

test('local-db-stop removes the workspace container and its anonymous volumes after stopping it', () => {
  require('../../../scripts/ops/workspace/local-db-stop');

  expect(spawnSync.mock.calls).toEqual([
    ['docker', ['stop', container], { stdio: 'inherit' }],
    ['docker', ['rm', '-v', container], { stdio: 'inherit' }],
  ]);
});

test('local-db-start removes the old workspace container and its anonymous volumes before replacement', () => {
  fs.readFileSync.mockReturnValueOnce(JSON.stringify({ workspace_id: workspace, ports: { db: 15432 } }));
  spawnSync.mockReturnValueOnce({ status: 0 })
    .mockReturnValueOnce({ status: 0 })
    .mockReturnValueOnce({ status: 0, stdout: ':15432\n' });

  require('../../../scripts/ops/workspace/local-db-start');

  expect(spawnSync).toHaveBeenNthCalledWith(1, 'docker', ['rm', '-f', '-v', container], { stdio: 'ignore' });
  expect(spawnSync).toHaveBeenNthCalledWith(2, 'docker', expect.arrayContaining(['run', '--name', container]), { stdio: 'inherit' });
});

test.each([
  ['local-gc', () => require('../../../scripts/ops/workspace/local-gc').stopWorkspaceStack()],
  ['reset', () => require('../../../scripts/ops/workspace/reset')],
])('%s discards only the current worktree’s Supabase volumes', (_script, run) => {
  run();

  const project = resolveWorkspaceProjectId(workspace);
  const args = ['--yes', 'supabase@2', 'stop', '--project-id', project, '--no-backup'];
  expect(spawnSync.mock.calls).toEqual(process.platform === 'win32'
    ? [['cmd.exe', ['/c', 'npx', ...args], { stdio: 'inherit' }]]
    : [['npx', args, { stdio: 'inherit' }]]);
});
