const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const yaml = require('yaml');

const root = path.resolve(__dirname, '../../..');
const scripts = path.join(root, 'scripts/ci-hosted');
const { identity, resultDetails } = require(path.join(scripts, 'jest.cjs'));
const { perFileResults } = require(path.join(scripts, 'jest-failure-summary.cjs'));
const workflow = yaml.parse(fs.readFileSync(path.join(root, '.github/workflows/public-ci.yml'), 'utf8'));

test('the hosted Jest result preserves measured timings and uses null when unavailable', () => {
  const report = { testResults: [
    {
      name: path.join(root, 'tests/unit/focused.test.js'), status: 'focused',
      startTime: 1000, endTime: 1042, assertionResults: [
        { fullName: 'timed test', status: 'passed', duration: 12 },
        { fullName: 'instant test', status: 'passed', duration: 0 },
        { fullName: 'skipped test', status: 'pending' },
        { fullName: 'todo test', status: 'todo', duration: null },
      ],
    },
    {
      name: path.join(root, 'tests/unit/formatted.test.js'), status: 'failed',
      startTime: 2000, endTime: 2106, assertionResults: [
        { fullName: 'failed test', status: 'failed', duration: 15 },
      ],
    },
    { name: path.join(root, 'tests/unit/untimed.test.js'), status: 'passed', assertionResults: [] },
    { name: path.join(root, 'tests/unit/partial.test.js'), status: 'passed', startTime: 2500, assertionResults: [] },
    { name: path.join(root, 'tests/unit/load-error.test.js'), status: 'failed', startTime: 3000, endTime: 3000, assertionResults: [] },
    { name: path.join(root, 'tests/unit/skipped.test.js'), status: 'skipped', startTime: 4000, endTime: 4000, assertionResults: [] },
    {
      name: path.join(root, 'tests/unit/teardown-error.test.js'), status: 'failed',
      message: 'Synthetic afterAll failure', startTime: 5000, endTime: 5000,
      assertionResults: [{ fullName: 'failed assertion', status: 'failed', duration: 17 }],
    },
  ] };
  expect(resultDetails(report, null, null, root).suites).toMatchObject([
    { runtime: 42, start: 1000, end: 1042, tests: [{ duration: 12 }, { duration: 0 }, { duration: null }, { duration: null }] },
    { runtime: 106, start: 2000, end: 2106, tests: [{ duration: 15 }] },
    { runtime: null, start: null, end: null, tests: [] },
    { runtime: null, start: null, end: null, tests: [] },
    { runtime: null, start: null, end: null, tests: [] },
    { runtime: null, start: null, end: null, tests: [] },
    { runtime: null, start: null, end: null, tests: [{ status: 'failed', duration: 17 }] },
  ]);
});

test.each([
  ['a positive number', 12, 12],
  ['zero', 0, 0],
  ['null', null, null],
  ['undefined', undefined, null],
  ['NaN', NaN, null],
  ['Infinity', Infinity, null],
  ['a numeric string', '12', null],
])('the hosted Jest result normalizes raw suite and assertion timings for %s', (_label, value, expected) => {
  const report = { testResults: [{
    name: path.join(root, 'tests/unit/example.test.js'), status: 'passed',
    perfStats: { runtime: value },
    assertionResults: [{ fullName: 'example', status: 'passed', duration: value }],
  }] };
  expect(resultDetails(report, null, null, root).suites).toMatchObject([
    { runtime_ms: expected, tests: [{ duration_ms: expected }] },
  ]);
});

test('Unit Jest lists file outcomes and counts with literal paths', () => {
  expect(perFileResults([
    { file: 'tests/unit/example.test.js', status: 'passed', tests: [{ status: 'passed' }] },
    { file: 'tests/unit/[a]_`b`&<c>.test.js', status: 'failed', failureMessage: 'fixture body',
      tests: [{ status: 'failed' }, { status: 'pending' }] },
    { file: 'tests/unit/load-error.test.js', status: 'failed', tests: [] },
  ])).toEqual([
    'PASS tests/unit/example.test.js (1 passed, 0 failed, 0 not run)',
    'FAIL tests/unit/&#91;a]_`b`&amp;&lt;c&gt;.test.js (0 passed, 1 failed, 1 not run)',
    'FAIL tests/unit/load-error.test.js (0 passed, 0 failed, 0 not run)',
  ]);
  expect(perFileResults([])).toEqual([]);
});

test('the unit and UI jobs bind the reporter to the uploaded Jest result', () => {
  for (const lane of ['unit', 'ui']) {
    const job = workflow.jobs[lane];
    const upload = job.steps.findIndex(step => step.id === 'jest_report');
    const report = job.steps[upload + 1];
    expect(upload).toBeGreaterThanOrEqual(0);
    expect(job.steps[upload].uses).toMatch(/^actions\/upload-artifact@/);
    expect(job.steps[upload].with.name).toBe('${{ env.JEST_ARTIFACT_NAME }}');
    expect(job.env.JEST_ARTIFACT_NAME).toMatch(new RegExp('^' + lane + '-summary-'));
    expect(job.steps.find(step => step.id === 'jest_gate').name).toBe('Run subject');
    expect(report.env.JEST_FAILURE_ROWS_REPORTED).toBe('${{ steps.jest_gate.outputs.jest_failure_rows_reported }}');
    expect(job.env.HOSTED_JEST_LANE).toBe(lane);
    expect(report.if).toBe('${{ always() && !cancelled() }}');
    expect(report.env.JEST_ARTIFACT_URL).toBe('${{ steps.jest_report.outputs.artifact-url }}');
    expect(report.run).toBe('node scripts/ci-hosted/jest-failure-summary.cjs "$HOSTED_JEST_LANE"');
  }
});

test('the unit job reports per-file results after Jest even on failure', () => {
  const unit = workflow.jobs.unit.steps;
  const report = unit.find(step => step.name === 'Report per-file Unit Jest results');
  expect(unit.indexOf(report)).toBeGreaterThan(unit.findIndex(step => step.name === 'Run subject'));
  expect(report).toMatchObject({
    if: 'always()',
    run: 'node scripts/ci-hosted/jest-failure-summary.cjs "$HOSTED_JEST_LANE" --per-file',
  });
});

test('a controlled Jest failure retains its verdict and complete artifact while the summary is bounded', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'hosted-jest-summary-'));
  try {
    const file = 'tests/unit/example.test.js';
    const secret = randomUUID();
    const shortHost = ['lane', 27].join('-');
    const collision = 'uses ' + shortHost;
    const runtimeTitle = value => value === shortHost ? collision : 'runtime value "' + value + '"';
    const privateValues = [
      ['fixture', 'runner', 'invalid'].join('.'),
      [192, 0, 2, 10].join('.'),
      ['2001', 'db8', '', '23'].join(':'),
      shortHost,
      secret,
    ];
    const quotedPath = '/workspace/folder with spaces/input';
    const pathTitle = 'reads "' + quotedPath + '"';
    const longTitle = 'case zero <details> ' + 'long '.repeat(80) + 'end of long title';
    const scope = 'delivery group';
    const multilineTitle = 'unexpected\tcase\n8';
    const cases = [0, ...Array.from({ length: 11 }, (_, index) => index + 1)].map(index => ({
      fullName: scope + ' ' + (index === 0 ? longTitle
        : index <= privateValues.length ? runtimeTitle(privateValues[index - 1])
        : index === privateValues.length + 1 ? pathTitle
        : index === 8 ? multilineTitle : 'unexpected case ' + index),
      status: 'failed',
      failureMessages: ['assertion fixture message'],
    }));
    cases[0].duration = 12;
    cases[1].duration = 0;
    cases[2].duration = null;
    cases.push({ fullName: 'already expected', status: 'failed', failureMessages: ['baseline message'] });
    cases.push({ fullName: 'passed assertion', status: 'passed' });
    const addressTitles = privateValues.slice(0, 3).map(runtimeTitle);
    const staticTitles = [longTitle, pathTitle, ...addressTitles, 'unexpected case 7', multilineTitle, 'unexpected case 9'];
    const source = 'describe(' + JSON.stringify(scope) + ', () => {\n'
      + staticTitles.map(name => 'test(' + JSON.stringify(name) + ', () => {});').join('\n')
      + '\ndescribe.each([["pending"]])("%s", () => {\n'
      + 'test(' + JSON.stringify(collision) + ', () => {});\n});\n'
      + '});';
    const fixture = path.join(temp, 'input.json');
    const baseline = 'unit\t' + file + '\t' + identity(file, 'already expected') + '\n';
    fs.mkdirSync(path.join(temp, 'config/tooling'), { recursive: true });
    fs.mkdirSync(path.join(temp, 'config/ci'), { recursive: true });
    fs.writeFileSync(path.join(temp, 'config/tooling/jest.config.unit.js'), '');
    fs.writeFileSync(path.join(temp, 'config/ci/known-failures.txt'), baseline);
    fs.writeFileSync(path.join(temp, 'package.json'), JSON.stringify({ scripts: { 'test:unit': 'jest' } }));
    fs.writeFileSync(fixture, JSON.stringify({ testResults: [
      { name: path.join(temp, file), status: 'failed', startTime: 1000, endTime: 1042, assertionResults: cases },
    ] }));
    const stub = path.join(temp, 'stub.cjs');
    fs.writeFileSync(stub, [
      'const fs = require("node:fs");',
      'const childProcess = require("node:child_process");',
      'const spawn = childProcess.spawnSync;',
      'childProcess.spawnSync = (command, args, options) => {',
      '  if (command === process.execPath && args[0] === "scripts/ci-hosted/jest-failure-summary.cjs") {',
      '    return spawn(command, ["--require", __filename, process.env.JEST_FIXTURE_REPORTER, ...args.slice(1)], options);',
      '  }',
      '  if (command === "git") {',
      '    const fixture = { "rev-parse": "a".repeat(40), "ls-tree": "config/ci/known-failures.txt\\0",',
      '      show: args[3].endsWith(":config/ci/known-failures.txt") ? process.env.JEST_FIXTURE_BASELINE',
      '        : args[3].endsWith(":tests/unit/example.test.js") ? process.env.JEST_FIXTURE_SOURCE : "" };',
      '    if (Object.hasOwn(fixture, args[2])) return { status: 0, stdout: fixture[args[2]] };',
      '  }',
      '  if (command === "npm") {',
      '    const output = args.find(arg => arg.startsWith("--outputFile="));',
      '    fs.copyFileSync(process.env.JEST_FIXTURE_INPUT, output.slice("--outputFile=".length));',
      '    return { status: 1, stdout: "", stderr: "" };',
      '  }',
      '  throw new Error("Unexpected child process");',
      '};',
    ].join('\n'));
    const options = {
      cwd: temp, encoding: 'utf8', timeout: 3000,
      env: { ...process.env, GITHUB_EVENT_NAME: 'fixture', GITHUB_SHA: 'b'.repeat(40),
        JEST_SHARD: '', JEST_DIAGNOSTIC_PROPOSAL: '', JEST_FIXTURE_SECRET: secret,
        JEST_FIXTURE_BASELINE: baseline, JEST_FIXTURE_INPUT: fixture, JEST_FIXTURE_SOURCE: source,
        JEST_FIXTURE_REPORTER: path.join(scripts, 'jest-failure-summary.cjs'),
        GITHUB_STEP_SUMMARY: path.join(temp, 'summary.md'),
        JEST_ARTIFACT_URL: 'https://github.com/MasarX/masarx-platform/actions/runs/12/artifacts/34',
        JEST_ARTIFACT_NAME: '', JEST_FAILURE_ROWS_REPORTED: '' },
    };
    const gateSummary = path.join(temp, 'gate-summary.md');
    const gateOutput = path.join(temp, 'gate-output');
    const artifactName = 'unit-summary-1-12-1';
    const gate = spawnSync(process.execPath, ['--require', stub, path.join(scripts, 'jest.cjs'), 'unit'], {
      ...options, env: { ...options.env, GITHUB_STEP_SUMMARY: gateSummary, GITHUB_OUTPUT: gateOutput,
        JEST_ARTIFACT_NAME: artifactName },
    });
    expect(gate.error).toBeUndefined();
    expect(gate.status).toBe(1);
    expect(gate.stderr).toContain('Jest gate failed: UNEXPECTED_ASSERTION_FAILURES');
    const result = path.join(temp, 'ci-reports/jest-results.unit.json');
    const artifact = fs.readFileSync(result, 'utf8');
    expect(JSON.parse(artifact)).toMatchObject({
      ok: false, observedFailures: 13, unexpected: 12, expected: 1, executed: 14,
      reasons: ['UNEXPECTED_ASSERTION_FAILURES'],
    });
    const authoritative = JSON.parse(artifact);
    expect(authoritative.suites[0].tests).toHaveLength(14);
    expect(authoritative.suites[0].runtime_ms).toBe(42);
    expect(authoritative.suites[0].tests.map(test => test.duration_ms))
      .toEqual([12, 0, ...Array(12).fill(null)]);
    expect(authoritative).not.toHaveProperty('unexpectedAssertionIds');
    fs.writeFileSync(result.replace('.json', '.proposed.json'),
      JSON.stringify({ ...authoritative, proposedDiagnostics: true, unexpected: 0 }));
    expect(artifact).toContain('assertion fixture message');
    expect(artifact).toContain('end of long title');
    const rendered = spawnSync(process.execPath, ['--require', stub, path.join(scripts, 'jest-failure-summary.cjs'), 'unit'], options);
    expect(rendered.error).toBeUndefined();
    expect(rendered.status).toBe(0);
    const summary = fs.readFileSync(options.env.GITHUB_STEP_SUMMARY, 'utf8');
    const rows = summary.split('\n').filter(line => line.startsWith(file + ' - '));
    expect(rows).toHaveLength(10);
    expect(rows.filter(row => row === file + ' - [name redacted]')).toHaveLength(privateValues.length + 1);
    for (const value of [...privateValues, quotedPath]) expect(summary).not.toContain(value);
    expect(rows).not.toContain(file + ' - ' + scope + ' ' + collision);
    expect(summary).toContain('delivery group case zero &lt;details&gt;');
    expect(rows).toContain(file + ' - delivery group unexpected case 7');
    expect(rows).toContain(file + ' - delivery group unexpected case 8');
    expect(summary).toContain('2 additional unexpected failures omitted.');
    expect(summary).toContain('[Complete Jest result artifact](' + options.env.JEST_ARTIFACT_URL + ')');
    for (const value of [secret, temp, 'end of long title', 'already expected', 'passed assertion', 'assertion fixture message']) {
      expect(summary).not.toContain(value);
    }
    const completeLink = '[Complete Jest result artifact](' + options.env.JEST_ARTIFACT_URL + ')';
    const gateRows = fs.readFileSync(gateSummary, 'utf8');
    expect(gateRows).toBe(summary.replace('\n' + completeLink + '\n', '')
      .replace('2 additional unexpected failures omitted.', '2 additional unexpected failures omitted. See artifact `' + artifactName + '`.'));
    expect(fs.readFileSync(gateOutput, 'utf8')).toBe('jest_failure_rows_reported=true\n');
    const linked = spawnSync(process.execPath, [path.join(scripts, 'jest-failure-summary.cjs'), 'unit'], {
      ...options, env: { ...options.env, GITHUB_STEP_SUMMARY: gateSummary, JEST_FAILURE_ROWS_REPORTED: 'true' },
    });
    expect(linked.error).toBeUndefined();
    expect(linked.status).toBe(0);
    expect(fs.readFileSync(gateSummary, 'utf8')).toBe(gateRows + '\n' + completeLink + '\n');
    const perFile = spawnSync(process.execPath, [path.join(scripts, 'jest-failure-summary.cjs'), 'unit', '--per-file'], options);
    expect(perFile.error).toBeUndefined();
    expect(perFile.status).toBe(0);
    const row = 'FAIL ' + file + ' (1 passed, 13 failed, 0 not run)';
    expect(perFile.stdout.trim()).toBe(row);
    expect(fs.readFileSync(options.env.GITHUB_STEP_SUMMARY, 'utf8').slice(summary.length))
      .toBe('### Unit Jest per-file results\n\n<pre>\n' + row + '\n</pre>\n');
    expect(fs.readFileSync(result, 'utf8')).toBe(artifact);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});
