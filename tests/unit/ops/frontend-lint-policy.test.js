const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '../../..');
const lintScript = path.join(root, 'scripts/tooling/lint-frontend.js');
const policyPath = 'config/lint/frontend-lint.json';
let fixture;
let policy;

beforeEach(() => {
  fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'frontend-lint-policy-'));
  const copyFile = (relative) => {
    const target = path.join(fixture, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(root, relative), target);
  };

  copyFile(policyPath);
  policy = JSON.parse(fs.readFileSync(path.join(fixture, policyPath), 'utf8'));
  for (const config of policy.playwrightConfigs) copyFile(config);
});

afterEach(() => {
  fs.rmSync(fixture, { recursive: true, force: true });
});

function lint() {
  // An explicit scan root keeps these fixtures focused on policy loading.
  return spawnSync(process.execPath, [lintScript, 'apps'], { cwd: fixture, encoding: 'utf8' });
}

function expectFailure(message) {
  const { status, stderr, stdout } = lint();
  expect(status).toBe(1);
  expect(stderr).toContain(`${policyPath}: ${message}`);
  expect(stdout).not.toContain('[lint:frontend] OK');
}

test('accepts the checked-in frontend lint policy', () => {
  const { status, stderr, stdout } = lint();
  expect({ status, stderr }).toEqual({ status: 0, stderr: '' });
  expect(stdout).toContain('[lint:frontend] OK');
});

test('rejects a missing policy file', () => {
  fs.unlinkSync(path.join(fixture, policyPath));
  expectFailure('Unable to read file (ENOENT)');
});

test('rejects a policy file that cannot be read as a file', () => {
  const target = path.join(fixture, policyPath);
  fs.unlinkSync(target);
  fs.mkdirSync(target);
  expectFailure('Expected a regular file');
});

test('rejects malformed policy JSON', () => {
  fs.writeFileSync(path.join(fixture, policyPath), '{');
  expectFailure('Invalid JSON');
});

test.each([null, [], 'policy'])('rejects a non-object policy root (%p)', (value) => {
  fs.writeFileSync(path.join(fixture, policyPath), JSON.stringify(value));
  expectFailure('root must be an object');
});

test.each([
  ['ignore', undefined, 'ignore must be an array'],
  ['ignore', [''], 'ignore[0] must be a non-empty string'],
  ['ignore', ['['], 'ignore[0] must be a valid regular expression'],
  ['unknown', [], 'unknown is an unknown field'],
  ['playwrightConfigs', undefined, 'playwrightConfigs must be an array'],
  ['playwrightConfigs', {}, 'playwrightConfigs must be an array'],
  ['playwrightConfigs', [], 'playwrightConfigs must contain at least one file'],
  ['playwrightConfigs', [42], 'playwrightConfigs[0] must be a non-empty string'],
  ['playwrightConfigs', [' '], 'playwrightConfigs[0] must be a non-empty string'],
  ['playwrightConfigs', ['../outside.ts'], 'playwrightConfigs[0] must be a repository-relative file path'],
  ['playwrightConfigs', ['/outside.ts'], 'playwrightConfigs[0] must be a repository-relative file path'],
  ['playwrightConfigs', ['missing.config.ts'], 'playwrightConfigs[0] ("missing.config.ts"): Unable to read file (ENOENT)'],
  ['allowFromReceivers', undefined, 'allowFromReceivers must be an array'],
  ['allowFromReceivers', 'Array', 'allowFromReceivers must be an array'],
  ['allowFromReceivers', [42], 'allowFromReceivers[0] must be a non-empty string'],
  ['allowFromReceivers', [''], 'allowFromReceivers[0] must be a non-empty string'],
  ['allowFromReceivers', ['Array.from'], 'allowFromReceivers[0] must be an identifier'],
  ['allow', null, 'allow must be an object'],
])('rejects invalid %s (%p)', (key, value, message) => {
  fs.writeFileSync(path.join(fixture, policyPath), JSON.stringify({ ...policy, [key]: value }));
  expectFailure(message);
});

test.each([
  ['from', undefined, 'allow.from must be an array'],
  ['supabaseUrl', false, 'allow.supabaseUrl must be an array'],
  ['serviceRole', [' '], 'allow.serviceRole[0] must be a non-empty string'],
  ['appContextImport', ['['], 'allow.appContextImport[0] must be a valid regular expression'],
  ['unknown', [], 'allow.unknown is an unknown field'],
])('rejects invalid allow.%s (%p)', (key, value, message) => {
  policy.allow[key] = value;
  fs.writeFileSync(path.join(fixture, policyPath), JSON.stringify(policy));
  expectFailure(message);
});
