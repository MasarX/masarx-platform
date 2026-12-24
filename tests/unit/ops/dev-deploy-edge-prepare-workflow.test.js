const fs = require('node:fs');
const os = require('node:os');
const { execFileSync, spawnSync } = require('node:child_process');
const path = require('node:path');
const yaml = require('yaml');

const workflow = name => yaml.parse(fs.readFileSync(path.resolve(__dirname, '../../../.github/workflows', name), 'utf8'));
const deploy = workflow('deploy.yml');
const ci = workflow('public-ci.yml');
const edgeCommands = step => step.run.match(/^npm run edge:[^\n]+$/gm);

test('installs the root lockfile with scripts disabled before preparing deploy edge packages', () => {
  const steps = deploy.jobs.database.steps;
  const install = steps.find(step => step.name === 'Install locked edge dependencies');
  const prepare = steps.find(step => step.name === 'Prepare edge packages and pinned CLI');
  expect(install).toMatchObject({
    if: prepare.if,
    'working-directory': '${{ github.workspace }}',
    run: expect.stringContaining('npm ci --ignore-scripts --no-audit --no-fund &&'),
  });
  expect(deploy.env.NPM_CONFIG_IGNORE_SCRIPTS).toBe('true');
  expect(steps.indexOf(install)).toBeLessThan(steps.indexOf(prepare));
  expect(edgeCommands(prepare)).toEqual([
    'npm run edge:sync-shared',
    'npm run edge:prepare-resource-import-exceljs',
  ]);
});

test.each([
  ['empty project', '[]', 0, ''],
  ['enabled subset', '[{"slug":"current","name":"display"}]', 0, ''],
  ['retired', '[{"slug":"old-z"},{"slug":"current"},{"slug":"old-a","name":"current"}]', 0,
    'Deployed Edge functions outside the enabled registry: old-a, old-z'],
  ['failed command', '[]', 1, 'Could not verify deployed Edge inventory.'],
  ['missing list', '', 0, 'Could not verify deployed Edge inventory.'],
  ['malformed JSON', 'private diagnostic', 0, 'Could not verify deployed Edge inventory.'],
  ['missing slug', '[{"name":"current"}]', 0, 'Could not verify deployed Edge inventory.'],
  ['unsafe slug', '[{"slug":"old\\n::warning::private"}]', 0, 'Could not verify deployed Edge inventory.'],
])('checks Edge inventory before apply: %s', (_, inventory, status, error) => {
  const steps = deploy.jobs.database.steps;
  const prepare = steps.find(step => step.run?.includes("writeFileSync('edge-deploy.tsv'"));
  const check = steps.find(step => step.run?.includes('functions list'));
  expect(check.if).toBe(prepare.if);
  expect(steps.indexOf(check)).toBeGreaterThan(steps.indexOf(prepare));
  expect(steps.indexOf(check)).toBeLessThan(steps.findIndex(step => step.id === 'deploy'));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'edge-inventory-'));
  try {
    fs.writeFileSync(path.join(cwd, 'edge-deploy.tsv'), 'current\tsupabase_jwt\nnew\tpublic_no_jwt\n');
    fs.mkdirSync(path.join(cwd, 'deploy-tools'));
    fs.writeFileSync(path.join(cwd, 'deploy-tools/supabase'), `#!/bin/bash
echo "$*" >> calls
echo "private diagnostic" >&2
printf '%s' "$INVENTORY"
exit "$STATUS"
`, { mode: 0o700 });
    const result = spawnSync('bash', ['-eo', 'pipefail', '-c', check.run], {
      cwd, encoding: 'utf8', env: { PATH: process.env.PATH, RUNNER_TEMP: cwd,
        SUPABASE_PROJECT_REF: 'fixture', INVENTORY: inventory, STATUS: String(status) },
    });
    expect(fs.readFileSync(path.join(cwd, 'calls'), 'utf8')).toBe('functions list --project-ref fixture --output json\n');
    expect(result.status).toBe(error ? 1 : 0);
    expect(result.stdout).toBe('');
    expect(result.stderr).toBe(error ? `::error::${error}\n` : '');
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('runs the deploy edge commands after locked dependencies are ready in CI lint', () => {
  const steps = ci.jobs.unit.steps;
  const install = steps.find(step => step.id === 'install');
  const detect = steps.find(step => step.id === 'edge_prep_inputs');
  const deno = steps.find(step => step.name === 'Install pinned Deno');
  const check = steps.find(step => step.name === 'Check deploy edge preparation');
  const prepare = deploy.jobs.database.steps.find(step => step.name === 'Prepare edge packages and pinned CLI');
  expect(install.uses).toBe('./.github/actions/ci-workspace-dependencies');
  expect(detect.if).toBe("${{ !cancelled() && matrix.shard == 1 && steps.install.outcome == 'success' && (github.event_name == 'schedule' || steps.lint_base.outcome == 'success') && steps.lint_subject.outputs.present == 'true' }}");
  expect(detect.run).toContain('.github/actions/pinned-deno');
  expect(deno.if).toBe(
    "${{ !cancelled() && steps.install.outcome == 'success' && (steps.edge_prep_inputs.outputs.changed == 'true' "
    + "|| (steps.unit_subject.outputs.present == 'true' && (steps.self_gate.outputs.tia_mode != 'tia' "
    + "|| steps.self_gate.outputs.affected_unit_tests == '' "
    + "|| contains(steps.self_gate.outputs.affected_unit_tests, 'edge') "
    + "|| contains(steps.self_gate.outputs.affected_unit_tests, 'supabase')))) }}",
  );
  expect(deno.uses).toBe('./.github/actions/pinned-deno');
  expect(deno.with).toBeUndefined();
  expect(check.if).toBe("${{ !cancelled() && steps.deno.outcome == 'success' && steps.edge_prep_inputs.outputs.changed == 'true' }}");
  expect(ci.env.NPM_CONFIG_IGNORE_SCRIPTS).toBe('true');
  expect(steps.indexOf(install)).toBeLessThan(steps.indexOf(detect));
  expect(steps.indexOf(detect)).toBeLessThan(steps.indexOf(deno));
  expect(steps.indexOf(deno)).toBeLessThan(steps.indexOf(check));
  expect(edgeCommands(check)).toEqual(edgeCommands(prepare));
});

test.each([
  ['.github/actions/ci-verified-cache/action.yml', 'changed=true\n'],
  ['fixture.txt', ''],
])('selects deploy Edge preparation for the shared cache action (%s)', (file, expected) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'edge-prep-inputs-'));
  try {
    const git = (...args) => execFileSync('git', [
      '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.test', ...args,
    ], { cwd, encoding: 'utf8' }).trim();
    git('init', '--quiet', '--template=');
    git('commit', '--quiet', '--allow-empty', '-m', 'baseline');
    const base = git('rev-parse', 'HEAD');
    fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
    fs.writeFileSync(path.join(cwd, file), 'fixture\n');
    git('add', '--', file);
    git('commit', '--quiet', '-m', 'isolated change');
    const output = path.join(cwd, 'output');
    fs.writeFileSync(output, '');
    const detect = ci.jobs.unit.steps.find(step => step.id === 'edge_prep_inputs');
    execFileSync('bash', ['--noprofile', '--norc', '-e', '-o', 'pipefail', '-c', detect.run], {
      cwd, env: { ...process.env, GITHUB_EVENT_NAME: 'pull_request', LOCAL_GATE_BASE_SHA: base, GITHUB_OUTPUT: output },
    });
    expect(fs.readFileSync(output, 'utf8')).toBe(expected);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test.each([
  ['missing bundle', null],
  ['missing token', {}],
  ['empty token', { marketing_db_jwt: '' }],
  ['wrong role', { marketing_db_jwt: `e30.${Buffer.from('{"role":"service_role"}').toString('base64url')}.fixture` }],
])('deploy aborts before writing secrets for %s', (_label, bundle) => {
  const code = deploy.jobs.database.steps.find(step => step.id === 'deploy').run
    .match(/node <<'NODE'\n([\s\S]*?)\nNODE/)[1];
  const writeFileSync = jest.fn();
  const buildEdgeDbJwtBundle = jest.fn(() => bundle);
  const console = { log: jest.fn(), error: jest.fn() };
  const aborted = new Error('deploy aborted');
  const runtime = { env: { SUPABASE_JWT_SECRET: 'signing-fixture' }, exit: jest.fn(() => { throw aborted; }) };
  const dependencies = name => name === 'node:fs' ? { writeFileSync } : { buildEdgeDbJwtBundle };

  expect(() => new Function('require', 'console', 'process', code)(dependencies, console, runtime)).toThrow(aborted);
  expect(buildEdgeDbJwtBundle).toHaveBeenCalledWith({ secret: 'signing-fixture', includeMarketing: true });
  expect(runtime.exit).toHaveBeenCalledWith(1);
  expect(console.error).toHaveBeenCalledWith('::error::Failed to mint MARKETING_DB_JWT with the edge_marketing_role claim.');
  expect(console.log).not.toHaveBeenCalled();
  expect(writeFileSync).not.toHaveBeenCalled();
});

test('deploy writes the dedicated credential without logging it and gates function deployment on secret verification', () => {
  const run = deploy.jobs.database.steps.find(step => step.id === 'deploy').run;
  const code = run.match(/node <<'NODE'\n([\s\S]*?)\nNODE/)[1];
  const writeFileSync = jest.fn();
  const console = { log: jest.fn(), error: jest.fn() };
  const runtime = { env: { SUPABASE_JWT_SECRET: 'signing-fixture', EDGE_SECRET_FILE: 'fixture.env' } };
  const realGenerator = require('../../../scripts/ops/workspace/edge-db-jwt');
  const dependencies = name => name === 'node:fs' ? { writeFileSync } : realGenerator;
  new Function('require', 'console', 'process', code)(dependencies, console, runtime);

  const [file, contents, options] = writeFileSync.mock.calls[0];
  expect(file).toBe('fixture.env');
  expect(options).toEqual({ mode: 0o600 });
  const token = contents.match(/^MARKETING_DB_JWT=(.+)$/m)[1];
  expect(realGenerator.isJwtSignedWithSecret(token, 'signing-fixture')).toBe(true);
  const maskCommand = ['::add-mask::' + token];
  expect(console.log.mock.calls.filter(call => call.includes(maskCommand[0]))).toEqual([maskCommand]);
  const ordinaryOutput = console.log.mock.calls.filter(([line]) => !line.startsWith('::add-mask::'));
  expect(JSON.stringify(ordinaryOutput)).not.toContain(token);
  expect(console.error).not.toHaveBeenCalled();
  expect(run).toContain([
    'exec 3>&1 4>&2 >/dev/null 2>&1',
    '"$cli" secrets set --project-ref "$SUPABASE_PROJECT_REF" --env-file "$secret_file"',
    'exec 1>&3 2>&4 3>&- 4>&-',
    'trap - ERR',
  ].join('\n'));
  expect(run.indexOf('trap - ERR')).toBeLessThan(run.indexOf('secrets list'));
  expect(run.indexOf('secrets list')).toBeGreaterThan(run.indexOf('secrets set'));
  expect(run.indexOf('secrets list')).toBeLessThan(run.indexOf('functions deploy'));
  expect(run).toContain('::error::Marketing token verification failed.');
});


test.each(['match', 'stale', 'missing'])('deploy checks the listed marketing token digest: %s', state => {
  const run = deploy.jobs.database.steps.find(step => step.id === 'deploy').run;
  const code = run.match(/secrets list[^\n]+\|\n\s+node -e '([\s\S]+?)' 2>\/dev\/null/)[1];
  const crypto = require('node:crypto');
  const token = 'fixture.token.signature';
  const digest = crypto.createHash('sha256').update(token).digest('hex');
  const listed = state === 'missing' ? [] : [{
    name: 'MARKETING_DB_JWT',
    value: state === 'match' ? digest : '0'.repeat(64),
  }];
  const readFileSync = source => source === 0 ? JSON.stringify(listed) : `MARKETING_DB_JWT=${token}\n`;
  const dependencies = name => name === 'node:fs' ? { readFileSync } : crypto;
  const aborted = new Error('verification failed');
  const runtime = { env: { EDGE_SECRET_FILE: 'fixture.env' }, exit: jest.fn(() => { throw aborted; }) };
  const verify = () => new Function('require', 'process', code)(dependencies, runtime);
  if (state === 'match') {
    expect(verify).not.toThrow();
  } else {
    expect(verify).toThrow(aborted);
    expect(runtime.exit).toHaveBeenCalledWith(1);
  }
});
