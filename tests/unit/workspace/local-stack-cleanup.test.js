jest.mock('child_process', () => ({ spawnSync: jest.fn() }));
jest.mock('fs', () => ({
  existsSync: jest.fn().mockReturnValue(false),
  mkdirSync: jest.fn(),
  readFileSync: jest.fn(),
  realpathSync: jest.fn(jest.requireActual('fs').realpathSync),
  writeFileSync: jest.fn(),
}));

const { spawnSync } = require('child_process');
const fs = require('fs');
const { resolve } = require('path');
const { resolveWorkspaceProjectId, resolveWorkspaceRuntimeIdentity } = require('../../../scripts/ops/workspace/local-config');

const workspace = 'wk-synthetic';
const worktree = resolve('fixture-worktree');
const siblingWorktree = resolve('fixture-sibling');
const currentId = 'a'.repeat(64);
const siblingId = 'b'.repeat(64);
const replacementId = 'c'.repeat(64);

beforeEach(() => {
  fs.realpathSync.mockReturnValue(worktree);
  jest.replaceProperty(process, 'env', {
    WORKSPACE_NAME: workspace,
    WORKSPACE_BACKEND_ALLOCATION_RECEIPT: 'synthetic-allocation.json',
    SUPABASE_PROJECT_ID: resolveWorkspaceProjectId('wk-sibling'),
  });
  jest.spyOn(console, 'log').mockImplementation(() => {});
  spawnSync.mockReset().mockReturnValue({ status: 0 });
});

afterEach(() => jest.restoreAllMocks());

function dbContainer(id, workspaceId, root) {
  const { project_id, owner_id } = resolveWorkspaceRuntimeIdentity(workspaceId, { realpathSyncImpl: () => root });
  return { id, name: `masarx_db_${project_id}`, label: `io.masarx.workspace.local-db=${owner_id}` };
}

function mockDocker(containers) {
  const volumes = new Set(containers.map(({ id }) => id));
  spawnSync.mockClear();
  spawnSync.mockImplementation((command, args) => {
    switch (args[0]) {
      case 'ps': {
        const label = args[args.indexOf('--filter') + 1];
        return { status: 0, stdout: containers.filter(row => label === `label=${row.label}`)
          .map(row => `${row.id} ${row.name}`).join('\n') };
      }
      case 'rm': {
        const target = args.at(-1);
        const removed = containers.find(row => row.id === target || row.name === target);
        if (removed && args.includes('-v')) volumes.delete(removed.id);
        break;
      }
      case 'create':
        if (containers.some(row => volumes.has(row.id) && row.name === args[args.indexOf('--name') + 1])) {
          return { status: 1 };
        }
        return { status: 0, stdout: replacementId + '\n' };
      case 'port':
        return { status: 0, stdout: ':15432\n' };
    }
    return { status: 0 };
  });
  return volumes;
}

const loadDbStart = () => require('../../../scripts/ops/workspace/local-db-start');
const loadDbStop = () => require('../../../scripts/ops/workspace/local-db-stop');

test.each([
  ['shared workspace name', workspace, workspace, siblingWorktree],
  ['legacy name normalization collision', 'wk/synthetic', 'wk synthetic', worktree],
])('local DB start and stop preserve a foreign volume with a %s', (_case, currentWorkspace, siblingWorkspace, siblingRoot) => {
  process.env.WORKSPACE_NAME = currentWorkspace;
  const current = dbContainer(currentId, currentWorkspace, worktree);
  const sibling = dbContainer(siblingId, siblingWorkspace, siblingRoot);
  expect(sibling.name).not.toBe(current.name);

  const legacyName = `masarx_db_${currentWorkspace.replace(/[^a-zA-Z0-9_.-]/g, '_')}`;
  const volumes = mockDocker([current, { ...sibling, name: legacyName }]);
  fs.readFileSync.mockReturnValueOnce(JSON.stringify({ workspace_id: currentWorkspace, ports: { db: 15432 } }));
  jest.isolateModules(loadDbStart);
  expect(spawnSync.mock.calls.map(([, args]) => args)).toEqual(expect.arrayContaining([
    ['rm', '-f', '-v', currentId],
    expect.arrayContaining(['create', '--name', current.name, '--label', current.label]),
    ['start', replacementId],
    ['port', replacementId, '5432/tcp'],
  ]));
  expect(volumes).toEqual(new Set([siblingId]));

  const stopVolumes = mockDocker([current, { ...sibling, name: legacyName }]);
  jest.isolateModules(loadDbStop);
  expect(spawnSync.mock.calls.map(([, args]) => args)).toEqual(expect.arrayContaining([
    ['stop', currentId], ['rm', '-v', currentId],
  ]));
  expect(stopVolumes).toEqual(new Set([siblingId]));
});

test('local DB start and stop leave a foreign container at the worktree name intact', () => {
  const current = dbContainer(currentId, workspace, worktree);
  const sibling = dbContainer(siblingId, workspace, siblingWorktree);
  const volumes = mockDocker([{ ...sibling, name: current.name }]);

  jest.isolateModules(loadDbStop);
  expect(spawnSync.mock.calls.map(([, args]) => args[0])).toEqual(['ps']);
  expect(volumes).toEqual(new Set([siblingId]));

  spawnSync.mockClear();
  fs.readFileSync.mockReturnValueOnce(JSON.stringify({ workspace_id: workspace, ports: { db: 15432 } }));
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(process, 'exit').mockImplementation(() => { throw new Error('start refused'); });
  expect(() => jest.isolateModules(loadDbStart)).toThrow('start refused');
  expect(spawnSync.mock.calls.map(([, args]) => args[0])).toEqual(['ps', 'create']);
  expect(volumes).toEqual(new Set([siblingId]));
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
