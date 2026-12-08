const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { main } = require('../../../scripts/tooling/check-structure');

const root = path.resolve(__dirname, '../../..');
const rulesPath = 'config/lint/structure-rules.json';
const configPath = 'supabase/config.toml';
const migrationPath = 'supabase/migrations/archive/fixture.sql';
let fixture;

function writeFixture(relative, contents) {
  const target = path.join(fixture, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, contents);
}

function git(args) {
  const result = spawnSync('git', args, { cwd: fixture, encoding: 'utf8', windowsHide: true });
  expect({ status: result.status, error: result.error }).toEqual({ status: 0, error: undefined });
}

function expectLintFailure(message) {
  expect(main(fixture)).toBe(1);
  expect(console.error).toHaveBeenCalledWith(expect.stringContaining(message));
  expect(console.log).not.toHaveBeenCalled();
}

beforeEach(() => {
  fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'masarx-structure-'));
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});

  writeFixture(rulesPath, fs.readFileSync(path.join(root, rulesPath), 'utf8'));
  writeFixture(configPath, "project_id = 'fixture'\n");
  writeFixture('scripts/tooling/.gitkeep', '');
  writeFixture('package-lock.json', '{}\n');
  writeFixture(migrationPath, 'SELECT 1;\n');
  git(['init', '--quiet']);
  git(['add', '.']);
});

afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(fixture, { recursive: true, force: true });
});

test('structure lint ignores evidence paperwork while requiring a tracked lockfile', () => {
  for (const relative of [
    'docs/ops/evidence/2026-10-10/artifact/result.json',
    'docs/ops/evidence/2026-10-10/artifact.zip',
    'docs/ops/evidence/20261010/result.json',
  ]) {
    writeFixture(relative, '{}\n');
  }
  git(['add', 'docs']);

  expect(main(fixture)).toBe(0);
  expect(console.error).not.toHaveBeenCalled();

  console.log.mockClear();
  fs.unlinkSync(path.join(fixture, 'package-lock.json'));
  expectLintFailure('package-lock.json must exist and be tracked');
});

test('structure lint fails when git ls-files fails', () => {
  writeFixture('.git/index', 'invalid index\n');

  expectLintFailure('git ls-files -z failed');
});

test('structure lint fails when a rule regex is invalid', () => {
  const rules = JSON.parse(fs.readFileSync(path.join(fixture, rulesPath), 'utf8'));
  rules.forbidden_tracked_path_regexes.push({ id: 'invalid-pattern', regex: '[' });
  writeFixture(rulesPath, JSON.stringify(rules));

  expectLintFailure('invalid regex (invalid-pattern)');
});

test('structure lint fails when a required rules array is malformed', () => {
  const rules = JSON.parse(fs.readFileSync(path.join(fixture, rulesPath), 'utf8'));
  rules.forbidden_tracked_path_regexes = {};
  writeFixture(rulesPath, JSON.stringify(rules));

  expectLintFailure('forbidden_tracked_path_regexes must be an array');
});

test.each([
  [rulesPath, 'Invalid JSON'],
  [configPath, 'Invalid TOML'],
])('structure lint fails when %s has invalid syntax', (relative, description) => {
  writeFixture(relative, '[');

  expectLintFailure(`${description} in ${relative}`);
});

test.each([rulesPath, configPath])('structure lint fails when required %s is missing', (relative) => {
  fs.unlinkSync(path.join(fixture, relative));

  expectLintFailure(`Unable to read ${relative} (ENOENT)`);
});

test.each([rulesPath, configPath, migrationPath])('structure lint fails when %s cannot be read as a file', (relative) => {
  const target = path.join(fixture, relative);
  fs.unlinkSync(target);
  fs.mkdirSync(target);

  expectLintFailure(`Unable to read ${relative}`);
});

test('structure lint allows a migration missing due to a Git-reported deletion', () => {
  fs.unlinkSync(path.join(fixture, migrationPath));

  expect(main(fixture)).toBe(0);
  expect(console.error).not.toHaveBeenCalled();
});
