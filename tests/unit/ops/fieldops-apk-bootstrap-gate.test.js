const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const yaml = require('yaml');

const bash = process.platform === 'win32' ? path.join(process.env.ProgramFiles, 'Git', 'bin', 'bash.exe') : 'bash';
const root = path.resolve(__dirname, '../../..');
const script = path.join(root, 'scripts/ops/mobile/fieldops-apk-bootstrap-gate.sh');
const commit = 'a'.repeat(40);
const head = 'b'.repeat(40);
const pull = { merged_at: '2026-01-01T00:00:00Z', merge_commit_sha: commit, base: { ref: 'main' }, head: { sha: head } };
const gate = { id: 2, name: 'ci-gate', head_sha: head, app: { slug: 'github-actions' }, status: 'completed', conclusion: 'success' };

function run({ expired = true, pulls = [pull], checks = [gate], event = 'workflow_dispatch', ref = 'refs/heads/main', fail = '', build = {} } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fieldops-bootstrap-'));
  try {
    const write = (name, value) => fs.writeFileSync(path.join(directory, name), JSON.stringify(value));
    write('runs.json', { workflow_runs: [{ id: 7 }] });
    write('artifacts.json', { artifacts: [{ name: 'fieldops-android-ci-1', expired, workflow_run: { head_branch: 'main', repository_id: 1, head_repository_id: 1, ...build } }] });
    write('pulls.json', pulls);
    write('checks.json', { check_runs: checks });
    fs.writeFileSync(path.join(directory, 'stub.sh'), `gh() {
  local file
  case "$2" in
    */actions/artifacts\\?name=fieldops-android-ci-[1-3]\\&per_page=100) file=artifacts ;;
    */commits/${commit}/pulls) file=pulls ;;
    */commits/${head}/check-runs*) file=checks ;;
    *) return 2 ;;
  esac
  [[ "$file" != "$FAIL_READ" ]] || return 1
  if [[ "\${3:-}" == --jq ]]; then jq -r "$4" "$STUBS/$file.json"; else cat "$STUBS/$file.json"; fi
}
`);
    return spawnSync(bash, [script, 'example/fieldops', commit], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, BASH_ENV: path.join(directory, 'stub.sh'), STUBS: directory,
        FAIL_READ: fail, GITHUB_EVENT_NAME: event, GITHUB_REF: ref },
    });
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

test('accepts the merged pull request gate only when every stored build has expired', () => {
  const accepted = run();
  expect(accepted.stderr).toBe('');
  expect(accepted.status).toBe(0);
  expect(accepted.stdout).toContain(head);
  const refused = run({ expired: false });
  expect(refused.status).toBe(1);
  expect(refused.stderr).toContain('still has a usable build');
  // The smoke job never selects these, so they cannot block the bootstrap.
  for (const build of [{ head_branch: 'topic' }, { head_repository_id: 2 }]) expect(run({ expired: false, build }).status).toBe(0);
});

test.each([
  ['a scheduled run', { event: 'schedule' }],
  ['another branch', { ref: 'refs/heads/topic' }],
  ['a direct commit', { pulls: [] }],
  ['an unmerged pull request', { pulls: [{ ...pull, merged_at: null }] }],
  ['another merge commit', { pulls: [{ ...pull, merge_commit_sha: head }] }],
  ['another base branch', { pulls: [{ ...pull, base: { ref: 'topic' } }] }],
  ['a missing gate', { checks: [] }],
  ['a failed newest gate', { checks: [gate, { ...gate, id: 3, conclusion: 'failure' }] }],
  ['a gate from another app', { checks: [{ ...gate, app: { slug: 'other' } }] }],
  ['unreadable stored builds', { fail: 'artifacts' }],
  ['an unreadable pull request', { fail: 'pulls' }],
  ['unreadable checks', { fail: 'checks' }],
])('refuses %s', (_name, options) => {
  const result = run(options);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('::error::No FieldOps test build bootstrap');
});

test('the signed build tries the full gate before the bootstrap', () => {
  const workflow = yaml.parse(fs.readFileSync(path.join(root, '.github/workflows/main.yml'), 'utf8'));
  const source = workflow.jobs['android-build'].steps.find(step => step.id === 'source').run;
  expect(source).toMatch(/require-ci-gate\.sh "\$GITHUB_REPOSITORY" "\$commit" gh \|\|\s+bash scripts\/ops\/mobile\/fieldops-apk-bootstrap-gate\.sh "\$GITHUB_REPOSITORY" "\$commit"/);
});
