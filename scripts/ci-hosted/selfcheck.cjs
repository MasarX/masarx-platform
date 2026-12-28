'use strict';
let checks = 0;
const rawAssert = require('node:assert/strict');
const assert = new Proxy(rawAssert, { get(target, key) { const value = target[key]; return typeof value === 'function' ? (...args) => { checks++; return value(...args); } : value; } });
const fs = require('node:fs'); const path = require('node:path'); const crypto = require('node:crypto');
const { createRequire } = require('node:module');
const { runInNewContext } = require('node:vm');
const { isDeepStrictEqual } = require('node:util');
const { evaluate, identity, parseList, resultDetails, relativeFile, weightedJestShard } = require('./jest.cjs');
const { reconcile } = require('./vitest.cjs');
const { checkCommand, checkResults, checkCollection, checkAssignments } = require('./test-selection-guard.cjs');
for (const flag of ['--grep=smoke', '-t case', '--testNamePattern=one', '--only', '--passWithNoTests']) {
  assert.throws(() => checkCommand('test ' + flag), /selection/);
}
assert.deepEqual(checkResults({ numTodoTests: 1 }, 0), ['UNAUTHORIZED_SKIPS']);
const nativeCase = { suite: 'browser', job: 'ui', project: 'desktop', leg: 'en', file: 'one.spec.ts', id: 'one' };
const otherLeg = { ...nativeCase, leg: 'ar' };
const collection = { cases: [nativeCase, otherLeg], complete: true, errors: [] };
assert.equal(checkAssignments(checkCollection(collection, [nativeCase.file]), [[nativeCase], [otherLeg]]).total, 2);
assert.throws(() => checkAssignments(collection.cases, [[nativeCase], [nativeCase]]), /overlapping/);
assert.throws(() => checkCollection({ ...collection, complete: false }, [nativeCase.file]), /Incomplete/);
const vitestCase = { ...nativeCase, suite: 'vitest', status: 'passed' };
const vitestReport = { shard: '1/2', cases: [vitestCase], reason: 'passed', unhandledErrors: 0 };
assert.equal(reconcile([vitestCase], vitestReport, '1/2', 0).total, 1);
assert.throws(() => reconcile([{ ...vitestCase, id: 'other' }], vitestReport, '1/2', 0), /missing/);
const { bucketSections, migrationInventory, imagePreflight, completePins, mainSwitch } = require('./backend.cjs');
const { readHostedIntegrationPins } = require('../edge/runtime-image-contract.cjs');
const { handleRequest, handleConnect } = require('./deny-egress.cjs');
const { exceptions, assess, objectsAt, outOfOrder, orderFloor } = require('./migrations.cjs');
const { targetBase, targetFile } = require('./target-policy.cjs');
const { validatePolicy, validateGaps } = require('./file-cost.cjs');
const { guardPlan } = require('./base-guard.cjs');
const { changedPaths, select, selectConsoleV2Vitest } = require('./changes.cjs');
const { compileRegistry, loadDeploySurfaceRegistry, resolveImpactSelectionForPaths } = require('../ops/ci/deploy-surface-registry');
const { DEFAULT_CONFIG_PATH, runLint } = require('../tooling/docs-ssot-lint.js');
const { workflowIgnore, installCommand, checkInstallPolicy, enforceWorkflowInventory } = require('./install-policy.cjs');
const { installCommandPatternSource } = require('./install-policy.cjs');
const { installCommandPatternFlags } = require('./install-policy.cjs');
const legacyShimModule = require.resolve('../ops/ci/install-unit-qualification-dependencies');
const { legacyCmdShimTargetPatternFlags, legacyCmdShimTargetPatternSource } = require(legacyShimModule);
const { generate } = require('./generate-migration-exceptions.cjs');
const { rewrite, policyDecision } = require('./docker-images.cjs');
const { sanitize, outputTail, failureDetails, environmentSecrets } = require('./diagnostics.cjs');
const { gradleFailureTail } = require('../../tests/e2e/fieldops-e2e-detox/gradle-failure.cjs');
const { redacted: fieldopsRedacted } = require('../../tests/e2e/fieldops-e2e-detox/hosted-evidence.cjs');
const { detect } = require('./tasks.cjs');
assert.equal(
  installCommandPatternSource,
  String.raw`\b(npm|pnpm|yarn)\s+(?:(?:--(?:prefix|workspace|dir|cwd|userconfig|globalconfig)\s+(?!(?:-g|--[\w=./-]+)\s)\S+|--[\w=./-]+|-g)\s+)*(?:ci|install|add|rebuild)\b`,
  'approved install command pattern changed',
);
assert.ok(installCommandPatternSource.includes(String.raw`(?!(?:-g|--[\w=./-]+)\s)\S+`));

assert.equal(installCommandPatternFlags, '', 'approved install command pattern flags changed');
assert.equal(
  fs.readFileSync(require.resolve('./install-policy.cjs'), 'utf8').split(installCommandPatternSource).length - 1,
  1,
  'expected exactly one install command pattern occurrence',
);
assert.equal(legacyCmdShimTargetPatternFlags, 'gim', 'approved legacy Windows shim target pattern flags changed');
assert.equal(
  fs.readFileSync(legacyShimModule, 'utf8').split(legacyCmdShimTargetPatternSource).length - 1,
  1,
  'expected exactly one legacy Windows shim target pattern occurrence',
);

const sensitive = ['synthetic credential with spaces', 'b'.repeat(48), 'MixedOpaqueValueWithDigits1234567890'];
const jwt = ['eyJ' + 'h'.repeat(20), 'p'.repeat(20), 's'.repeat(20)].join('.');
const key = 'sb_' + 'secret_' + 'synthetic';
const rawDiagnostic = `stack health failed password=synthetic-password token: 'synthetic token value' JWT=${jwt} API_KEY=${key} postgresql://user:synthetic-db-pass@127.0.0.1/db https://user:synthetic-http-pass@example.invalid/ ${sensitive.join(' ')} https://example.invalid/?signature=synthetic-signature`;
const cleanDiagnostic = sanitize(rawDiagnostic, [sensitive[0]]);
for (const secret of [...sensitive, jwt, key, 'synthetic-password', 'synthetic token value', 'synthetic-db-pass', 'synthetic-http-pass', 'synthetic-signature']) assert.equal(cleanDiagnostic.includes(secret), false);
assert.equal(cleanDiagnostic.includes('stack health failed'), true);
const jsonDiagnostic = sanitize('({"API_KEY":"synthetic-json-key"})');
assert.equal(sanitize(jsonDiagnostic), jsonDiagnostic);
assert.equal(jsonDiagnostic.endsWith('})'), true);
const cookieDiagnostic = sanitize('Cookie: sid=synthetic-cookie; session=synthetic-session');
assert.equal(cookieDiagnostic.includes('synthetic-cookie') || cookieDiagnostic.includes('synthetic-session'), false);
// Email forms (#2215): an underscore in the local part, a percent-encoded @ and internationalized or punycode domains
// are redacted whole.
const mailbox = ['synthetic', 'driver'].join('.');
const encodedMailbox = encodeURIComponent(encodeURIComponent(`${mailbox}@example.invalid`));
assert.equal(sanitize(`?email=${encodedMailbox}&page=2`, []), '?email=[REDACTED_EMAIL]&page=2');
for (const email of [`${['synthetic', 'driver'].join('_')}@example.invalid`, `${mailbox}%40example.invalid`, `${mailbox}%40example.invalid`.toUpperCase(), `${mailbox}@bücher.example`,
  `${mailbox}@пример.испытание`, `${mailbox}@example.xn--80akhbyknj4f`, `${mailbox}@xn--bcher-kva.example`]) {
  assert.equal(sanitize(`GET /functions/v1/synthetic?email=${email}&page=2 for ${email}.`, []),
    'GET /functions/v1/synthetic?email=[REDACTED_EMAIL]&page=2 for [REDACTED_EMAIL].', email);
}
// FieldOps hosted evidence (#2209) relies on the shared email redaction and leaves no address behind.
const fieldopsEvidence = fieldopsRedacted(`Sign-in failed for ${mailbox}@example.invalid (Synthetic Driver A)`);
assert.equal(fieldopsEvidence, 'Sign-in failed for [REDACTED_EMAIL] ([REDACTED_NAME])');
assert.equal(fieldopsEvidence.includes('@'), false);
const emailDomain = ['example', 'invalid'].join('.');
const overlapCases = [
  ['opaque prefix', `Trace42=${'x'.repeat(28)}%40${emailDomain}`],
  ['opaque suffix', `${mailbox}@example.invalid/${'x'.repeat(25)}A4`],
  ['overlapping domains', `a@bücher.example@${emailDomain}`],
  ['encoded overlap', `a%40bücher.example%40${emailDomain}`],
  ['mixed encoding', `a%40bücher.example%2540${emailDomain}`],
  ['local punctuation', `first!last@${emailDomain}`],
  ['Unicode mailbox', `سائق.${mailbox}@${emailDomain}`],
];
for (const [kind, input] of overlapCases) {
  const line = `Contact ${input}.`;
  assert.equal(sanitize(line, []), 'Contact [REDACTED_EMAIL].', kind);
  assert.equal(fieldopsRedacted(line), 'Contact [REDACTED_EMAIL].', kind);
}
const emailCases = [
  ['leading punctuation', `+${mailbox}@${emailDomain}`],
  ['encoded punctuation mailbox', `+%40${emailDomain}`],
  ['Unicode digit', `${mailbox}@${emailDomain}٢`],
  ['Unicode letter and digit', `${mailbox}@${emailDomain}é2`],
  ['long Unicode label', `${mailbox}@${emailDomain}${'é'.repeat(64)}`],
  ['contextual character', `${mailbox}@${['l·l', 'invalid'].join('.')}`],
  ...['\u3002', '\uff0e', '\uff61'].map(dot => ['IDNA separator', `${mailbox}@${['bücher', 'invalid'].join(dot)}`]),
];
for (const [kind, email] of emailCases) {
  assert.equal(sanitize(`Contact ${email}.`, []), 'Contact [REDACTED_EMAIL].', kind);
}
const fieldopsEmailCases = [
  ['punctuation mailbox', `+@${emailDomain}`],
  ['many short labels', `${mailbox}@${'a.'.repeat(9)}invalid`],
  ['long mailbox', `${'m'.repeat(65)}@${emailDomain}`],
  ['long domain label', `${mailbox}@${'m'.repeat(64)}.invalid`],
  ['long top-level label', `${mailbox}@invalid.${'m'.repeat(64)}`],
  ['underscore boundary', `${mailbox}@${emailDomain}`, '_event'],
];
for (const [kind, email, suffix = ''] of fieldopsEmailCases) {
  assert.equal(fieldopsRedacted(`Contact ${email}${suffix}`), `Contact [REDACTED_EMAIL]${suffix}`, kind);
}

const evidenceScript = require.resolve('../../tests/e2e/fieldops-e2e-detox/hosted-evidence.cjs');
const evidenceRoot = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'hosted-evidence-selfcheck-'));
try {
  const raw = path.join(evidenceRoot, 'raw');
  fs.mkdirSync(path.join(raw, 'artifacts'), { recursive: true });
  fs.writeFileSync(path.join(raw, 'detox.log'), 'Synthetic smoke output');
  fs.writeFileSync(path.join(raw, 'artifacts', 'testDone.png'), 'Synthetic smoke artifact');
  fs.writeFileSync(path.join(raw, 'case-1.xml'), '<hierarchy/>');
  fs.writeFileSync(path.join(raw, 'results.json'), JSON.stringify({ testResults: [{
    assertionResults: [{ fullName: 'Synthetic smoke case', status: 'failed' }],
  }] }));
  const preload = path.join(evidenceRoot, 'mock-dependencies.cjs');
  fs.writeFileSync(preload, `
    const Module = require('node:module');
    const load = Module._load;
    Module._load = function (name, ...args) {
      if (name === process.env.MISSING_DEPENDENCY) {
        console.error('Missing synthetic dependency');
        throw Object.assign(new Error('Missing synthetic dependency'), { code: 'MODULE_NOT_FOUND' });
      }
      if (['sharp', '@xmldom/xmldom'].includes(name)) return {};
      return load.call(this, name, ...args);
    };
  `);
  for (const [index, dependency] of ['sharp', '@xmldom/xmldom'].entries()) {
    const destination = path.join(evidenceRoot, `publication-${index}`);
    const run = require('node:child_process').spawnSync(process.execPath, [
      '--require', preload, evidenceScript, 'smoke', raw, destination, '1',
    ], { encoding: 'utf8', env: { MISSING_DEPENDENCY: dependency } });
    assert.equal(run.status, 1, dependency);
    assert.match(run.stderr, /Missing synthetic dependency\s+Detox evidence preparation failed\./);
    assert.equal(fs.existsSync(destination), false, dependency);
  }
} finally {
  fs.rmSync(evidenceRoot, { recursive: true, force: true });
}

// Linear time (#2214): an 80k-character worst case for a rule costs about 10x its 8k line when the rule is linear and
// about 100x when it rescans the line from every start. The bound is 30x over the best of three runs, so a loaded
// runner cannot fail a linear rule. The secret at the end of each line must still be redacted.
const tail = ['synthetic', 'tail', 'value'].join('-');
const sqlCases = [
  ['quoted assignment', `password = 'a''b''${tail}'`],
  ['assignment in quoted text', `EXECUTE 'SELECT example(password => ''a''''${tail}'')'`],
  ['single-quoted statement', `set_config('application_name', 'text with crypt(''${tail}'')', false)`],
  ['dollar-quoted text', `set_config('application_name', $text$crypt('${tail}')$text$, false)`],
  ['double-quoted identifier', `set_config("crypt('${tail}')", 'setting', false)`],
  ['nested calls in quoted text', `set_config('application_name', set_config('application_name', $text$crypt('${tail}')$text$, false), false)`],
  ['truncated quoted statement', `set_config('application_name', 'text with crypt('${tail}'`],
  ['third setting argument', `set_config('application_name', 'setting', crypt('${tail}'))`],
  ['overlapping tag delimiters', `crypt($tag$tag$${tail}$tag$)`],
  ['repeated tag delimiters', `crypt($tag$${tail}$tag$, $TAG$${tail}$tag$)`],
];
for (const [kind, sql] of sqlCases) {
  const safe = sanitize(sql, []);
  assert.ok(safe.includes('[REDACTED]'), kind);
  assert.equal(safe.includes(tail), false, kind);
}
const fill = (unit, length) => unit.repeat(Math.ceil(length / unit.length)).slice(0, length);
const tags = (prefix, length) => Array.from({ length: Math.ceil(length / 6) }, (_, index) => `${prefix}$t${index.toString(36)}$ `)
  .join('').slice(0, length);
const longLines = [
  ['credential name', length => `${fill('a.', length)} token=${tail}`],
  ['credential names', length => `${fill('key.', length)} token=${tail}`],
  ['quoted assignment', length => `password = '${fill("a''b", length)}${tail}'`],
  ['URL userinfo', length => `http://${fill(':a', length)} https://user:${tail}@example.invalid/`],
  ['JWT', length => `${fill('eyJ-', length)} ${jwt}`, jwt],
  ['query parameter', length => `${fill('?a', length)} https://example.invalid/?signature=${tail}`],
  ['opaque value', length => `${fill('a-', length)} ${sensitive[2]}`, sensitive[2]],
  ['role statements', length => `${fill('CREATE ROLE a ', length)}\nCREATE ROLE b PASSWORD '${tail}';`],
  ['role option quotes', length => `CREATE ROLE a ${fill("'", length)}\nALTER ROLE b PASSWORD '${tail}';`],
  ['role password tags', length => `CREATE ROLE a ${tags('PASSWORD ', length)}\nALTER ROLE b PASSWORD '${tail}';`],
  ['nested calls', length => `SELECT ${fill('crypt(', length)}\nSELECT crypt('${tail}');`],
  ['nested settings', length => `SELECT ${fill('set_config(', length)}\nSELECT set_config('request.jwt.claims', '${tail}', true);`],
  ['call dollar tags', length => `SELECT crypt(${tags('', length)}\nSELECT crypt('${tail}');`],
  ['repeated dollar tags', length => `SELECT crypt(${fill('$tag$value$tag$, ', length)} '${tail}');`],
  ['mailbox and domain runs', length => `a@${fill('a.1', length)} ${fill('a%40', length)} token=${tail}`],
  ['encoded separators', length => `${fill('a%2540', length)}${encodedMailbox}`, mailbox],
];
const fastest = line => Math.min(...[0, 1, 2].map(() => {
  const started = process.hrtime.bigint();
  sanitize(line, []);
  return Number(process.hrtime.bigint() - started) / 1e6;
}));
for (const [rule, line, secret = tail] of longLines) {
  const long = line(80000);
  assert.equal(sanitize(long, []).includes(secret), false, rule);
  const short = fastest(line(8000));
  const elapsed = fastest(long);
  assert.ok(elapsed < 30 * Math.max(short, 3), `${rule}: ${elapsed.toFixed(1)} ms at 80k characters, ${short.toFixed(1)} ms at 8k`);
}

assert.equal(outputTail('safe\n'.repeat(200)).split('\n').length <= 80, true);
assert.equal(outputTail('x'.repeat(20000)).length, 16384);
const gradleLog = [
  '* What went wrong:',
  "Execution failed for task ':app:packageRelease'.",
  '> A failure occurred while executing IncrementalSplitterRunnable',
  '* Try:',
  'Run with --info for more log output.',
  '* Exception is:',
  'Caused by: org.gradle.workers.WorkerExecutionException: Packaging failed',
  `Caused by: java.io.IOException: Synthetic file could not be written (${sensitive[0]})`,
  ...Array(100).fill('    at synthetic.PackageWorker.run(PackageWorker.java:12)'),
  'BUILD FAILED',
].join('\r\n');
const gradleTail = gradleFailureTail(gradleLog, sensitive);
assert.match(gradleTail, /Execution failed for task ':app:packageRelease'/);
assert.match(gradleTail, /Caused by: java\.io\.IOException: Synthetic file could not be written \(\[REDACTED\]\)$/);
const manyCauses = gradleFailureTail(`${'Caused by: synthetic wrapper\n'.repeat(30)}Caused by: synthetic root`);
assert.equal(manyCauses.split('\n').length, 24);
assert.ok(manyCauses.endsWith('Caused by: synthetic root'));
assert.equal(Buffer.byteLength(gradleFailureTail(`Caused by: ${'x'.repeat(5000)}`)), 4096);
assert.deepEqual(environmentSecrets({ TOKEN: 'synthetic-value', ORDINARY: 'visible' }), ['synthetic-value']);
const failure = failureDetails({ status: null, signal: 'SIGTERM', error: { code: 'ETIMEDOUT' }, stderr: rawDiagnostic }, [sensitive[0]]);
assert.equal(failure.timeout, true); assert.equal(failure.signal, 'SIGTERM'); assert.equal(failure.exitCode, null);
assert.equal(failure.outputTail.includes(jwt), false);
assert.equal(policyDecision(new Error('CLI image pulls are forbidden; images must already be pulled by digest'), 'POST', '/images/create').operation, 'image-pull');
assert.equal(policyDecision(new Error('password=synthetic'), 'POST', '/containers/create').reason, 'Malformed Docker policy request');
assert.equal(policyDecision(null, 'GET', '/images/synthetic/json').decision, 'allowed');
for (const image of ['public.ecr.aws/synthetic/unreviewed:v1', `public.ecr.aws/synthetic/unreviewed:v1@sha256:${'a'.repeat(64)}`]) {
  for (const [method, url, body] of [['GET', `/v1.51/images/${encodeURIComponent(image)}/json`, Buffer.alloc(0)],
    ['POST', '/containers/create', Buffer.from(JSON.stringify({ Image: image }))]]) {
    assert.throws(() => rewrite(method, url, body, []), error => {
      assert.deepEqual(policyDecision(error, method, url), { decision: 'denied',
        operation: method === 'GET' ? 'image-inspect' : 'container-create', reason: 'Image is outside the reviewed digest set', image });
      return true;
    });
  }
}
const root = path.resolve(__dirname, '../..'); const now = new Date('2026-11-16T12:00:00Z');
validatePolicy(require('../../config/ci/file-cost-policy.json'));
const gapLedger = require('../../config/ci/ci-cost-gaps.json');
const costBase = process.env.GITHUB_EVENT_NAME === 'pull_request' ? targetBase() : null;
const baseGaps = costBase && targetFile('config/ci/ci-cost-gaps.json', costBase);
const basePolicy = costBase && targetFile('config/ci/file-cost-policy.json', costBase);
if (basePolicy) validatePolicy(JSON.parse(basePolicy));
const gaps = validateGaps(gapLedger, JSON.parse(baseGaps || '[]'), new Date().toISOString());
for (const gap of gaps.values()) {
  if (gap.status === 'active') console.log('Active cost gap:', gap.cohort, gap.file, gap.owner, gap.original_due);
}
const base = 'a'.repeat(40); const head = 'b'.repeat(40); const candidate = 'c'.repeat(40);
const hash = data => crypto.createHash('sha256').update(data).digest('hex');
const file = 'tests/unit/synthetic.test.js'; const id = identity(file, 'synthetic case');
const report = status => ({ wasInterrupted: false,
  fileWalls: { [path.join(root, file)]: { source: 'file-wall', start: 10, end: 20, durationMs: 10 } },
  testResults: [{ name: path.join(root, file), status: status === 'failed' ? 'failed' : 'passed', assertionResults: [{ fullName: 'synthetic case', status }] }] });
assert.equal(evaluate(report('passed'), new Set(), 0, root).ok, true);
assert.equal(evaluate(report('failed'), new Set(), 1, root).ok, false);
assert.equal(evaluate(report('failed'), new Set([id]), 1, root).ok, true);
for (const status of ['passed', 'pending']) assert.equal(evaluate(report(status), new Set([id]), 0, root).ok, false);
assert.equal(evaluate(report('pending'), new Set(), 0, root).ok, false);
for (const expected of [new Set(), new Set([id])]) assert.equal(evaluate({ testResults: [] }, expected, 1, root).ok, false);
assert.equal(evaluate({ ...report('passed'), numRuntimeErrorTestSuites: 1 }, new Set(), 0, root).ok, false);
assert.equal(evaluate(report('failed'), new Set([id]), null, root).ok, false);
assert.equal(evaluate({ ...report('passed'), snapshot: { unchecked: 1 } }, new Set(), 0, root).ok, false);
assert.deepEqual(evaluate(report('passed'), new Set(), 1, root).reasons, ['EXIT_WITHOUT_FAILED_ASSERTIONS']);
const loadReport = { numRuntimeErrorTestSuites: 1, testResults: [{ name: path.join(root, file), status: 'failed', message: 'Cannot load module; password=synthetic-load-password', assertionResults: [] }] };
const loadVerdict = evaluate(loadReport, new Set(), 1, root);
assert.equal(loadVerdict.reasons.includes('RUNTIME_OR_SUITE_LOAD_ERROR'), true);
const loaded = resultDetails(loadReport, loadVerdict, { status: 1, stderr: 'load failed token=synthetic-load-token' }, root);
assert.equal(loaded.suites[0].file, file);
assert.equal(loaded.suites[0].suiteLoadError.includes('Cannot load module'), true);
assert.equal(JSON.stringify(loaded).includes('synthetic-load-password'), false);
assert.equal(JSON.stringify(loaded).includes('synthetic-load-token'), false);
const failedReport = report('failed'); failedReport.testResults[0].assertionResults[0].failureMessages = ['Expected value; API_KEY=synthetic-assertion-key'];
const failedDetails = resultDetails(failedReport, evaluate(failedReport, new Set(), 1, root), { status: 1 }, root);
assert.equal(failedDetails.suites[0].tests[0].fullName, 'synthetic case');
assert.equal(failedDetails.suites[0].tests[0].id, id);
assert.equal(failedDetails.suites[0].tests[0].failureMessages[0].includes('synthetic-assertion-key'), false);
const duplicateReport = report('passed'); duplicateReport.testResults.push(duplicateReport.testResults[0]);
assert.equal(evaluate(duplicateReport, new Set(), 0, root).reasons.includes('DUPLICATE_TEST_IDENTITIES'), true);
assert.equal(evaluate({ ...report('passed'), snapshot: { unchecked: 1 } }, new Set(), 0, root).reasons.includes('SNAPSHOT_FAILURE_OR_UNCHECKED'), true);
assert.equal(resultDetails(null, null, { status: null, signal: 'SIGTERM', error: { code: 'ETIMEDOUT' } }, root).process.timeout, true);
assert.equal(relativeFile(path.resolve(root, '..', 'external.test.js'), root), '[external]/external.test.js');
assert.deepEqual(parseList(`# generated\nunit\t${id}\nui\t${id}\n`, 'unit'), new Set([id]));
assert.throws(() => parseList(`unit\t${id}\nunit\t${id}\n`, 'unit'));
assert.throws(() => parseList('unit\tmalformed\n', 'unit'));
assert.deepEqual(migrationInventory(['20260102_second.sql', 'note.txt', '20260101_first.sql']), ['20260101', '20260102']);
for (const names of [[], ['bad.sql'], ['20260101_first.sql', '20260101_duplicate.sql']]) assert.throws(() => migrationInventory(names));
const buckets = bucketSections('[api]\nenabled = true\n[storage.buckets.one]\npublic = false\n[auth]\nenabled = true\n');
assert.equal(buckets.includes('[api]') || buckets.includes('[auth]'), false);
assert.equal(buckets.includes('[storage.buckets.one]'), true);
for (const [url, expected] of [['/healthz', 200], ['http://external.invalid/healthz', 403]]) {
  let status; handleRequest({ url }, { writeHead: code => { status = code; }, end: () => {} }); assert.equal(status, expected);
}
const deniedSocket = new (require('node:events').EventEmitter)();
let response;
deniedSocket.end = text => { response = text; };
handleConnect({}, deniedSocket);
assert.equal(response.startsWith('HTTP/1.1 403'), true);
const unexpectedError = new Error('Unexpected CONNECT failure');
assert.throws(() => deniedSocket.emit('error', unexpectedError), error => error === unexpectedError);
const old = 'supabase/migrations/20260101000000_old.sql'; const newer = 'supabase/migrations/20260102000000_new.sql';
const earlier = 'supabase/migrations/20251231000000_early.sql'; const digest = hash('reviewed SQL');
const objects = new Map([old, newer, earlier].map(file => [file, { mode: '100644', digest }]));
assert.deepEqual(assess([old], [['A', newer]], new Map(), objects).failed, []);
for (const change of [['A', earlier], ['M', old], ['D', old], ['T', old]]) assert.equal(assess([old], [change], new Map(), objects).failed.length, 1);
const allowedText = `expires 2026-11-17\n20260101000000_old.sql ${digest}\n20251231000000_early.sql ${digest}\n`;
const allowed = exceptions(allowedText, now);
assert.deepEqual(assess([old], [['M', old], ['A', earlier]], allowed, objects).tolerated, [old, earlier]);
for (const mode of ['120000', '100755', '160000']) assert.equal(assess([old], [['A', newer]], allowed, new Map([[newer, { mode, digest }]])).failed.length, 1);
assert.equal(assess([old], [['M', old]], allowed, new Map([[old, { mode: '100644', digest: hash('changed later') }]])).failed.length, 1);
assert.equal(assess([old], [['M', old]], allowed, new Map([[old, { mode: '100644' }]])).failed.length, 1);
for (const status of ['D', 'T']) assert.equal(assess([old], [[status, old]], allowed, objects).failed.length, 1);
for (const text of ['1_a.sql '+digest, 'expires 2026-11-15', 'expires 2026-02-30', 'expires 2026-11-17\n*.sql '+digest,
  'expires 2026-11-17\n1_a.sql '+digest+'\n1_a.sql '+digest, 'expires 2026-11-17\nexpires 2026-11-18']) assert.throws(() => exceptions(text, now));
assert.equal(exceptions('', now).size, 0);
assert.equal(exceptions('# closed\n  # comment only\n', now).size, 0);
const mixed = ['supabase/migrations/202606011200_a.sql', 'supabase/migrations/20260115120000_b.sql'];
assert.equal(outOfOrder('20260116000000_new.sql', orderFloor(mixed)), true);
assert.equal(outOfOrder('20260701000000_new.sql', orderFloor(mixed)), false);
assert.equal(outOfOrder('202606011200_z.sql', orderFloor(mixed)), true);
const duplicate = 'supabase/migrations/20260102000000_duplicate.sql';
assert.equal(assess([old], [['A', newer], ['A', duplicate]], new Map(), new Map([...objects, [duplicate, { mode: '100644', digest }]])).failed.length, 1);
const raw = Buffer.from([0, 255, 10, 13]);
const metadata = `100644 blob ${head}\t${newer}\0`;
const batch = Buffer.concat([Buffer.from(`${head} blob ${raw.length}\n`), raw, Buffer.from('\n')]);
const parsed = objectsAt(candidate, [['A', newer]], args => args[0] === 'ls-tree' ? metadata : batch);
assert.equal(parsed.get(newer).digest, hash(raw));
assert.throws(() => objectsAt(candidate, [['A', newer]], args => args[0] === 'ls-tree' ? metadata : batch.subarray(0, -1)));
let calls = []; const fakeRead = args => { calls.push(args); return args[0] === 'rev-parse' ? `${base}\n` : ''; };
assert.equal(targetBase({ GITHUB_EVENT_NAME: 'pull_request' }, fakeRead), base); assert.deepEqual(calls, [['rev-parse', 'HEAD^1']]);
calls = []; assert.equal(targetBase({ GITHUB_EVENT_NAME: 'merge_group', GROUP_BASE: base }, fakeRead), base);
assert.deepEqual(calls, [['fetch', '--no-tags', '--depth=1', 'origin', base]]);
assert.throws(() => targetBase({ GITHUB_EVENT_NAME: 'merge_group', GROUP_BASE: 'untrusted' }, fakeRead));
const policyFile = 'config/ci/known-failures.main.txt';
assert.equal(targetFile(policyFile, base, args => args[0] === 'ls-tree' ? `${policyFile}\0` : 'trusted'), 'trusted');
assert.equal(targetFile(policyFile, base, () => ''), ''); assert.throws(() => targetFile('../outside', base, fakeRead));
const switchText = 'allow-unpinned-service-images-until=2026-11-17';
for (const [text, event, ref] of [['deny', 'workflow_dispatch', 'refs/heads/main'], ['', 'workflow_dispatch', 'refs/heads/main'],
  [switchText, 'pull_request', 'refs/heads/main'], [switchText, 'workflow_dispatch', 'refs/heads/v2'],
  ['allow-unpinned-service-images-until=2026-11-15', 'workflow_dispatch', 'refs/heads/main']]) assert.throws(() => imagePreflight(text, event, now, ref));
const savedLog = console.log; const warnings = [];
try { console.log = line => warnings.push(line); imagePreflight(switchText, 'workflow_dispatch', now, 'refs/heads/main'); }
finally { console.log = savedLog; }
assert.equal(warnings.length, 1);
calls = []; assert.equal(mainSwitch({ GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/v2' }, fakeRead), ''); assert.equal(calls.length, 0);
assert.equal(mainSwitch({ GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/main' }, fakeRead, (file, ref) => ref), base);
assert.equal(calls[0][4], '+refs/heads/main:refs/ci-policy/main');
const pins = JSON.parse(fs.readFileSync(path.join(root, 'config/ci/hosted-supabase-images.json'), 'utf8'));
assert.equal(completePins(pins), true); assert.equal(completePins(pins.slice(1)), false);
assert.equal(completePins(pins.slice(0, 4)), false);
assert.equal(completePins([...pins, pins[4]]), false);
assert.equal(completePins([{ ...pins[0], registry_endpoint: 'https://example.com/v2/synthetic' }, ...pins.slice(1)]), false);
const integrationPins = readHostedIntegrationPins();
assert.equal(completePins([...pins, ...integrationPins], true), true);
assert.equal(completePins([...pins, ...integrationPins.slice(1), {
  ...integrationPins[0],
  registry_endpoint: integrationPins[0].registry_endpoint.replace('ghcr.io', 'public.ecr.aws'),
}], true), false);
assert.equal(imagePreflight('', 'pull_request', now, 'refs/pull/1/merge', pins).qualificationOnly, false);
const created = rewrite('POST', '/v1.51/containers/create', Buffer.from(JSON.stringify({ Image: 'public.ecr.aws/supabase/postgres:other-tag' })), pins);
assert.equal(JSON.parse(created.body).Image, `public.ecr.aws/${pins[0].image}@${pins[0].digest}`);
assert.equal(JSON.parse(rewrite('POST', '/containers/create', Buffer.from('{"Image":"public.ecr.aws/supabase/realtime:v2.129.3"}'), pins).body).Image,
  `public.ecr.aws/${pins[4].image}@${pins[4].digest}`);
assert.throws(() => rewrite('POST', '/v1.51/images/create?fromImage=anything', Buffer.alloc(0), pins));
assert.throws(() => rewrite('POST', '/v1.51/containers/create', Buffer.from('{"Image":"unreviewed/image:latest"}'), pins));
assert.equal(decodeURIComponent(rewrite('GET', '/v1.51/images/public.ecr.aws%2Fsupabase%2Fgotrue%3Av2/json', Buffer.alloc(0), pins).url).includes(pins[1].digest), true);
assert.equal(JSON.parse(rewrite('POST', '/containers/create', Buffer.from('{"Image":"public.ecr.aws/docker/library/kong:2.8.1"}'), pins).body).Image,
  `public.ecr.aws/${pins[3].image}@${pins[3].digest}`);
const baseReads = [];
const readBase = (args, encoding) => { baseReads.push(args); return args[0] === 'ls-tree' ? `100644 blob ${base}\tfile\0` : Buffer.from('reviewed base code'); };
for (const entry of ['migrations.cjs', 'jest.cjs', 'install-policy.cjs']) {
  const plan = guardPlan(entry, base, readBase);
  const dependencies = {
    'migrations.cjs': ['migration-functions.cjs', 'sql-lexer.cjs'],
    'jest.cjs': ['diagnostics.cjs', 'shard-completeness.cjs', 'file-cost.cjs', 'jest-file-wall.cjs', 'test-selection-guard.cjs', 'jest-discovery.cjs'],
  };
  assert.deepEqual(plan.map(row => row.name), [entry, 'target-policy.cjs', ...(dependencies[entry] ?? [])]);
  assert.equal(plan.every(row => row.content.toString() === 'reviewed base code'), true);
}
for (const [entry, missing] of [
  ['migrations.cjs', 'migration-functions.cjs'], ['jest.cjs', 'shard-completeness.cjs'],
  ['jest.cjs', 'file-cost.cjs'], ['jest.cjs', 'jest-file-wall.cjs'],
  ['jest.cjs', 'test-selection-guard.cjs'], ['jest.cjs', 'jest-discovery.cjs'],
]) {
  assert.throws(() => guardPlan(entry, base, (args, encoding) =>
    args[4] === 'scripts/ci-hosted/' + missing ? '' : readBase(args, encoding)), /missing or not plain/);
}
assert.throws(() => guardPlan('jest.cjs', base, args => args[0] === 'show' ? Buffer.from(' ') : readBase(args)), /Empty base guard/);
assert.equal(baseReads.every(args => args[0] === 'ls-tree' ? args[2] === base : args[1].startsWith(base + ':')), true);
assert.throws(() => guardPlan('candidate.js', base, readBase));
assert.throws(() => guardPlan('jest.cjs', 'HEAD', readBase));
assert.throws(() => guardPlan('jest.cjs', base, () => `120000 blob ${base}\tfile\0`));
const loadProfile = require('../../config/ci/load-performance.json').profile;
const { compare, performanceDatabaseUrl } = require('./load-performance.cjs');
const localPerformanceDb = 'postgresql://127.0.0.1:15420/postgres';
assert.equal(performanceDatabaseUrl(localPerformanceDb), localPerformanceDb + '?sslmode=disable');
assert.throws(() => performanceDatabaseUrl('postgresql://db.example.test/postgres'), /non-loopback/);
assert.throws(() => performanceDatabaseUrl(localPerformanceDb + '?host=db.example.test'), /authority/);
const sample = { iterations: { count: loadProfile.iterations }, checks: { passes: 8, fails: 0 },
  duration: { 'p(95)': 24 } };
assert.deepEqual(compare(sample, { duration: 25 }).failures, []);
assert.deepEqual(compare(sample, { duration: 24, missing: 25 }).failures, ['duration', 'missing']);
assert.deepEqual(compare({}, {}).failures, ['iteration count', 'assertion results']);

const affected = files => Object.entries(select(files))
  .filter(([, enabled]) => enabled).map(([gate]) => gate);
const allLightChecks = ['typecheck', 'unit', 'ui'];
for (const [expected, files] of [
  [['unit'], [
    'AGENTS.md', 'DELIVERY.md', 'DESIGN.md', 'CLAUDE.md', 'GEMINI.md', 'agents.md', 'SECURITY.md', 'README.md',
    'docs/guides/synthetic.md', 'docs/api/openapi.json', 'docs/product/ux/console-portal-page-matrix.md',
    'docs/marketing/landing-v2/index.html', 'scripts/frontend/serve-landing.js',
    'scripts/frontend/build-landing.js', 'scripts/frontend/design-speed-budgets.cjs',
    'tests/landing-e2e/synthetic.spec.ts', 'playwright.landing.config.ts',
    'tests/e2e/fieldops-e2e-detox/fixture.e2e.js', 'tests/fieldops-e2e/synthetic.js',
    'playwright.fieldops.config.ts',
    'tests/load/synthetic.k6.js',
    'tests/unit/ops/dev-db-dry-run-workflow.test.js', 'tests/unit/ops/release-workflow.test.js',
  ]],
  [allLightChecks, [
    'apps/console/app/page.tsx', 'apps/portal/app/page.tsx', 'apps/landing/src/synthetic.ts',
    'apps/fieldops/src/synthetic.ts', 'apps/shared/synthetic.ts', 'apps/console-v2/package.json',
    'supabase/functions/resource-import-studio/upload-limits.ts',
    'supabase/functions/_shared/label-barcodes.ts',
    '.github/workflows/public-ci.yml', '.github/workflows/fieldops-android-ci.yml',
    '.github/workflows/fieldops-android-detox.yml', '.github/workflows/deploy.yml',
    '.github/workflows/release-on-tag.yml', '.github/actions/ci-workspace-dependencies/synthetic.js',
    'playwright.tenant-invite.config.ts', 'tests/e2e/security/tenant-user-invite-takeover.spec.ts',
    'tests/e2e/utils/tenant-user-invite-mail.ts', '.github/workflows/signed-in-browser.yml',
    'tests/e2e/console-shipment-amend-cancel.spec.ts', 'tests/e2e/portal-shipment-amend-cancel.spec.ts',
    'scripts/ci-hosted/deny-egress.cjs', 'scripts/ci-hosted/shipment-browser-evidence.py',
    'packages/ui/src/synthetic.ts', 'packages/ui/bun.lockb', 'scripts/ci-hosted/changes.cjs',
    'apps/console-v2/tests/e2e/console.label-designer.e2e.spec.ts',
    '.github/actions/ci-chromium/synthetic.ts',
    'scripts/ci-hosted/console-v2-readiness-fixture.cjs',
    'scripts/ci-hosted/console-v2-readiness-report.cjs',
    'scripts/ci-hosted/dev-e2e-reporter.cjs',
    'scripts/ci-hosted/playwright.console-hosted.cjs',
    'scripts/ci-hosted/playwright.console-live.config.cjs',
    'scripts/edge/functions-registry.js', 'scripts/edge/sync-shared.js',
    'tests/e2e/portal-tracking-flow.spec.ts',
    'scripts/ci-hosted/portal-sender-fixture.cjs',
    'scripts/ci-hosted/preview-sweep.config.cjs',
    'scripts/ci-hosted/preview-sweep-fixture.cjs',
    'scripts/ci-hosted/signed-in-journeys.cjs',
    'scripts/ci-hosted/portal-shipment-detail-fixture.cjs', 'tests/e2e/sender-shipment-detail.spec.ts',
    'scripts/ci-hosted/console-label-print-fixture.cjs', 'tests/e2e/operator-label-print.spec.ts',
    '.gitattributes', '.nvmrc', '.npmrc',
    'package-lock.json', 'config/synthetic.json', 'config/edge/functions.json', 'docs/synthetic/manifest.yaml',
    'packages/config/messages/ar.json', 'tests/fixtures/loopback-hostname-contract.json',
    'tests/fixtures/tabular-import/eocd-differential.zip',
    'unknown/path.ts', 'unknown/path.md', 'synthetic.mdx', 'scripts/ops/workspace/edge-db-jwt.js.bak',
  ]],
  [['unit', 'ui'], [
    'tests/ui/synthetic.test.tsx', 'tests/unit/app-synthetic.test.tsx', 'supabase/migrations/synthetic.sql',
    'supabase/config.toml', 'docs/product/ux/wcag22-conformance.json', 'docs/marketing/landing-v2/app.css',
    'tests/landing-e2e/conformance-report.ts',
  ]],
  [['ui'], ['tests/preview-sweep/synthetic.spec.ts']],
  [[], [
    'tests/speed-e2e/console-v2-speed-p75.spec.ts', 'tests/speed-e2e/portal-speed-p75.spec.ts',
    'tests/speed-e2e/measure-speed.ts', 'tests/speed-e2e/synthetic.spec.ts',
  ]],
]) {
  for (const file of files) {
    assert.deepEqual(affected([file]), expected, file);
    for (const event of ['merge_group', 'push', 'schedule', 'workflow_dispatch']) {
      assert.deepEqual(select([file], event), select(), file);
    }
  }
}
assert.deepEqual(affected(), allLightChecks);
assert.deepEqual(affected([]), []);
assert.deepEqual(affected(['tests/unit/synthetic.test.js', 'tests/ui/synthetic.test.tsx']), ['unit', 'ui']);
assert.deepEqual(affected(['README.md', 'unknown/path.ts']), allLightChecks);
assert.deepEqual(affected(['.github/workflows/deploy.yml', 'supabase/migrations/synthetic.sql']), allLightChecks);
assert.deepEqual(select([], 'merge_group'), select());

const edgeVerifierPaths = [
  'scripts/qa/verify-dev-edge-startup.cjs',
  'scripts/qa/verify-dev-edge-smoke.cjs',
  'tests/unit/qa/verify-dev-edge-startup.test.js',
  'tests/unit/qa/verify-dev-edge-smoke.test.js',
  'tests/unit/ops/stg-health.test.js',
];
const { registry } = loadDeploySurfaceRegistry({});
const impactRegistry = compileRegistry(registry);
for (const file of ['.github/workflows/load-performance.yml', 'config/ci/load-performance.json',
  'scripts/ci-hosted/load-performance.cjs', 'scripts/qa/run-load-test.js', 'tests/load/synthetic.k6.js']) {
  assert.ok(resolveImpactSelectionForPaths(impactRegistry, [file]).requiredSuites.includes('load_performance'), file);
}
for (const file of ['docs/guides/synthetic.md', 'scripts/qa/run-load-test.js.bak', 'apps/portal/package.json']) {
  assert.ok(!resolveImpactSelectionForPaths(impactRegistry, [file]).requiredSuites.includes('load_performance'), file);
}
for (const file of ['.github/actions/ci-pgtap-images/action.yml', 'tests/fixtures/builders/hosts.js']) {
  assert.deepEqual(affected([file]), allLightChecks, file);
  assert.deepEqual(select([file], 'merge_group'), select(), file);
}
const webhookSigningFixture = 'tests/fixtures/builders/webhook.js';
assert.deepEqual(affected([webhookSigningFixture]), []);
assert.deepEqual(select([webhookSigningFixture], 'merge_group'), select());
assert.ok(resolveImpactSelectionForPaths(impactRegistry, [webhookSigningFixture]).selectedSuites.includes('integration'));
for (const file of [
  'tests/integration/edge/api-caller-native-jwt.test.js',
  'tests/integration/fieldops/fieldops-driver-go-live.test.js',
  'tests/integration/helpers/integration-fixtures.js',
]) {
  assert.deepEqual(affected([file]), allLightChecks, file);
  assert.deepEqual(select([file], 'merge_group'), select(), file);
  assert.ok(resolveImpactSelectionForPaths(impactRegistry, [file]).selectedSuites.includes('integration'), file);
}
for (const file of edgeVerifierPaths) {
  const enabledGates = Object.entries(select([file]))
    .filter(([, enabled]) => enabled).map(([gate]) => gate);
  assert.deepEqual(enabledGates, ['unit'], file);
  assert.deepEqual(resolveImpactSelectionForPaths(impactRegistry, [file]).selectedSuites,
    ['lint_structure', 'test_unit'], file);
  assert.deepEqual(affected([file, 'scripts/qa/unclassified.cjs']), allLightChecks, file);
  assert.deepEqual(select([file], 'merge_group'), select(), file);
}

const hostedJobLimit = 22;

const {
  countHostedJobs, hostedAdmissionPlan, loadHostedWorkflows, matrixAxisValues, matrixAxisWidth, peakHostedJobs, workflowAt, workflowEvents,
} = require('./hosted-workflow-budget.cjs');

// Full CI resolves the default-branch policy once, before the producers that record it (#2659).
// Master ruling (#2659, conditional): only this exact job in public CI sits outside the limit. It must match the reviewed
// pin field for field: no pull_request run, one Ubuntu 24.04 job with a three-minute timeout, no job-level permissions,
// one step with only these fields, the default-branch variable as its only step environment, the commit as its only
// output and the reviewed script by SHA-256. It also inherits the workflow's read-only token, plain bash and no variable
// that changes how bash or Git start. Any other value removes the allowance, so the job counts against the limit.
const policyPin = {
  file: './.github/workflows/public-ci.yml', id: 'policy-base',
  job: { name: 'Pin the default-branch policy', if: "${{ github.event_name != 'pull_request' && !cancelled() }}",
    'runs-on': 'ubuntu-24.04', 'timeout-minutes': 3, outputs: { base: '${{ steps.pin.outputs.base }}' } },
  step: { name: 'Resolve the policy commit for this run', id: 'pin',
    env: { DEFAULT_BRANCH: '${{ github.event.repository.default_branch }}' } },
  // Changing the pin script means reviewing it again and updating this digest in the same critical change.
  runSha256: 'bda2f720eb5b4fb5e99603f70e6762a1d842dd89a4e670600193fb56bc872d52',
  workflow: { permissions: { contents: 'read' }, defaults: { run: { shell: 'bash' } } },
  inheritedEnv: /^(?:BASH_ENV|ENV|BASHOPTS|SHELLOPTS|BASH_FUNC_.*|GIT_.*|LD_.*|PATH|HOME|XDG_CONFIG_HOME|DEFAULT_BRANCH)$/,
};

function isPolicyPin(pin, workflow) {
  const { steps, ...job } = pin ?? {};
  const [first, ...extraSteps] = Array.isArray(steps) ? steps : [];
  const { run, ...step } = first ?? {};
  return isDeepStrictEqual(job, policyPin.job) && !extraSteps.length && isDeepStrictEqual(step, policyPin.step) &&
    typeof run === 'string' && crypto.createHash('sha256').update(run).digest('hex') === policyPin.runSha256 &&
    isDeepStrictEqual(workflow?.permissions, policyPin.workflow.permissions) &&
    isDeepStrictEqual(workflow?.defaults, policyPin.workflow.defaults) &&
    !Object.keys(workflow?.env ?? {}).some(name => policyPin.inheritedEnv.test(name));
}

function withoutJob(jobs, removed) {
  return Object.fromEntries(Object.entries(jobs).filter(([id]) => id !== removed).map(([id, job]) => [id,
    job.needs === undefined ? job : { ...job, needs: [].concat(job.needs).filter(need => need !== removed) }]));
}

function policyPinAllowance(jobs, event, readWorkflow, file) {
  if (file !== policyPin.file || !isPolicyPin(jobs[policyPin.id], readWorkflow(file))) return 0;
  const unpinned = withoutJob(jobs, policyPin.id);
  if (countHostedJobs(jobs, event, readWorkflow) !== countHostedJobs(unpinned, event, readWorkflow) + 1) return 0;
  // The pin must not raise the graph's peak concurrent jobs. Equal peak still means one more runner per run and one
  // short serial step before the jobs that need the pin, and the pin can share a runner wave with independent jobs.
  return peakHostedJobs(jobs, event, readWorkflow) === peakHostedJobs(unpinned, event, readWorkflow) ? 1 : 0;
}

function checkHostedJobLimit(jobs, event, readWorkflow, file = '') {
  // The Tier 3 suite and subsequent DEV promotion and image publication occupy separate runner waves.
  const total = (file === './.github/workflows/nightly.yml' ? peakHostedJobs : countHostedJobs)(jobs, event, readWorkflow);
  const pinned = policyPinAllowance(jobs, event, readWorkflow, file);
  const count = total - pinned;
  assert.ok(count <= hostedJobLimit, `${event} can select ${count} hosted CI jobs (limit ${hostedJobLimit})` +
    `${pinned ? ' besides the policy pin' : ''}${file ? ` in ${file}` : ''}`);
}

const hostedWorkflows = loadHostedWorkflows(root);
const readHostedWorkflow = file => workflowAt(hostedWorkflows, file);
for (const [file, { on, jobs }] of Object.entries(hostedWorkflows)) {
  for (const event of workflowEvents(on)) {
    if (event !== 'workflow_call') checkHostedJobLimit(jobs, event, readHostedWorkflow, file);
  }
}

// Exercise the proposed map at HEAD even when the PR runner uses the target's policy.
{
  const { measuredDefault, shardSkew, evidence } = require('./shard-completeness.cjs');
  const { testMatch } = require('../../config/tooling/jest.config.unit.js');
  const files = fs.globSync(testMatch, { cwd: root }).map(file => file.split(path.sep).join('/'));
  const shards = matrixAxisValues(readHostedWorkflow('./.github/workflows/public-ci.yml').jobs.unit.strategy.matrix.shard, 'schedule');
  const head = targetBase({});
  const { seconds } = require('../../config/ci/jest-unit-timings.json');
  assert.ok(Object.values(seconds).every(value => Number.isFinite(value) && value > 0));
  const plan = shards.map(index => weightedJestShard(files, index + '/' + shards.length, 'unit', head));
  assert.deepEqual(plan.flat().sort(), files.sort());
  const { jestInventory } = require('./suite-coverage.cjs');
  assert.deepEqual(jestInventory('unit', files, shards, () => assert.fail('Expected weighted Unit inventory'), head), plan.map(evidence));
  const fallback = measuredDefault(seconds);
  const loads = plan.map(group => group.reduce((sum, file) => sum + (seconds[file] ?? fallback), 0));
  assert.ok(shardSkew(loads).ok, 'Unbalanced Unit Jest shard estimates in seconds: ' + loads.join(', '));
}

const { prLayout } = require('./shard-completeness.cjs');
const publicJobs = readHostedWorkflow('./.github/workflows/public-ci.yml').jobs;
for (const { job, output, legs } of Object.values(prLayout)) {
  const prShards = matrixAxisValues(publicJobs[job].strategy.matrix.shard, 'pull_request').map(String);
  for (const leg of new Set(legs)) {
    assert.ok(prShards.includes(leg), 'Missing physical ' + job + ' leg ' + leg);
    assert.ok(publicJobs[job].outputs[output + '_' + leg], 'Missing partition output for ' + output + ' leg ' + leg);
  }
}
const prAdmission = hostedAdmissionPlan(hostedWorkflows, hostedWorkflows, 'pull_request');
// The dedicated gate is the sole pull-request workflow. Full CI remains reusable and is never a PR trigger.
assert.equal(prAdmission.planned, 6);
const ciGateWorkflow = readHostedWorkflow('./.github/workflows/ci-gate.yml');
assert.deepEqual(workflowEvents(ciGateWorkflow.on), ['pull_request']);
assert.deepEqual(ciGateWorkflow.permissions, { contents: 'read' });
assert.equal(Object.keys(ciGateWorkflow.jobs).length, 3);
assert.equal(ciGateWorkflow.jobs['ci-gate'].name, 'ci-gate');
assert.equal(ciGateWorkflow.jobs['ci-gate-checks'].name, 'ci-gate checks');
assert.deepEqual(ciGateWorkflow.jobs['ci-gate'].needs, ['ci-gate-checks', 'database-pgtap']);
assert.equal(ciGateWorkflow.jobs['ci-gate'].if, 'always()');
assert.equal(ciGateWorkflow.jobs['ci-gate']['timeout-minutes'], 5);
assert.match(ciGateWorkflow.jobs['ci-gate'].steps[0].run, /Database pgTAP verification finished/);
assert.equal(countHostedJobs(ciGateWorkflow.jobs, 'pull_request', readHostedWorkflow), 10);
assert.ok(!workflowEvents(hostedWorkflows['./.github/workflows/public-ci.yml'].on).includes('pull_request'));
const ciGateSteps = ciGateWorkflow.jobs['ci-gate-checks'].steps;
const migrationGuard = ciGateSteps.find(step => step.name === 'Require append-only migrations with protected-base guard');
assert.ok(migrationGuard?.run.includes('git show "$base:$path" > "$guard_dir/$file"'));
assert.ok(migrationGuard?.run.includes('node "$guard_dir/base-guard.cjs" migrations.cjs "$base"'));
assert.ok(migrationGuard?.run.includes('node "$guard_dir/base-guard.cjs" install-policy.cjs'));
const dependencyReview = ciGateSteps.find(step => step.name === 'Review dependency changes');
assert.equal(dependencyReview?.uses, 'actions/dependency-review-action@bbc44d14a204704ccc493733616cd1e93a0321ec');
assert.equal(dependencyReview?.if, undefined);
assert.deepEqual(dependencyReview?.with, {
  'fail-on-severity': 'high',
  'base-ref': '${{ github.event.pull_request.base.sha }}',
  'head-ref': '${{ github.event.pull_request.head.sha }}',
});
assert.ok(ciGateSteps.indexOf(dependencyReview) > ciGateSteps.indexOf(migrationGuard));
assert.ok(ciGateSteps.indexOf(dependencyReview) < ciGateSteps.findIndex(step => step.uses === './.github/actions/ci-workspace-dependencies'));
const changeSelection = ciGateSteps.find(step => step.id === 'changes');
const selectedUnit = ciGateSteps.find(step => step.name === 'Run selected pure in-memory unit tests');
const fullUnit = ciGateSteps.find(step => step.name === 'Run full pure in-memory unit suite');
assert.ok(changeSelection?.run.includes('gate=$(node "$gate_file" "$base" <<< "$selected")'));
assert.ok(changeSelection?.run.includes('gate-unit-tests.cjs'));
assert.ok(changeSelection?.run.includes('git show "$base:scripts/ci-hosted/$file" > "$selector_dir/$file"'));
assert.ok(changeSelection?.run.includes("gate='unit_full=true'"));
assert.ok(changeSelection?.run.includes('config_only=true'));
assert.ok(!changeSelection?.run.includes('.github/*'));
for (const path of ['.github/workflows/*.yml', 'scripts/ci-hosted/database-replay.cjs', 'scripts/ci-hosted/database-selfcheck.cjs', 'scripts/ci-hosted/selfcheck.cjs']) {
  assert.ok(changeSelection?.run.includes(path), `missing protected fallback allowlist entry ${path}`);
}
for (const path of ['supabase/tests/pgtap/*', 'supabase/config.toml', 'supabase/seed.sql']) {
  assert.ok(changeSelection?.run.includes(path), `missing database impact entry ${path}`);
}
assert.ok(!changeSelection?.run.includes('scripts/ci-hosted/*'));
assert.ok(!changeSelection?.run.includes('scripts/deploy/*'));
assert.ok(!changeSelection?.run.includes('config/ci/*'));
assert.ok(changeSelection?.run.includes('Protected base has no gate-unit-tests.cjs. Running bounded CI-contract unit tests'));
assert.ok(changeSelection?.run.includes('fallback_tests='));
assert.ok(changeSelection?.run.includes('tests/unit/ops/public-ci-workflow.test.js'));
assert.ok(changeSelection?.run.includes("gate=$(printf 'unit_full=false\\nunit_tests=%s' \"$fallback_tests\")"));
assert.ok(changeSelection?.run.includes("git ls-tree \"$base\" -- scripts/ci-hosted/gate-unit-tests.cjs"));
assert.equal(selectedUnit?.if, "steps.changes.outputs.unit == 'true' && steps.changes.outputs.unit_full != 'true' && steps.changes.outputs.unit_tests != ''");
assert.ok(selectedUnit?.run.includes('--maxWorkers=2 --testPathIgnorePatterns=tests/unit/e2e/ --runTestsByPath'));
assert.equal(fullUnit?.if, "steps.changes.outputs.unit_full == 'true'");
assert.equal(fullUnit?.run, 'npm run test:unit -- --maxWorkers=2 --testPathIgnorePatterns=tests/unit/e2e/');
const skippedUnit = ciGateSteps.find(step => step.name === 'Summarize skipped unit tests');
assert.equal(skippedUnit?.if, "steps.changes.outputs.unit_full != 'true' && (steps.changes.outputs.unit != 'true' || steps.changes.outputs.unit_tests == '')");
const databasePgtap = ciGateWorkflow.jobs['database-pgtap'];
const ciGateChecks = ciGateWorkflow.jobs['ci-gate-checks'];
assert.equal(ciGateChecks?.if, "\${{ !cancelled() && (github.event_name != 'pull_request' || !github.event.pull_request.draft) }}");
assert.ok(ciGateChecks?.steps.some(step => step.name === 'Verify PR checkout matches the workflow commit' && step.run.includes('GITHUB_WORKFLOW_SHA')));
assert.equal(databasePgtap?.if, "\${{ !cancelled() && (github.event_name != 'pull_request' || !github.event.pull_request.draft) && needs.ci-gate-checks.outputs.database == 'true' }}");
assert.equal(databasePgtap?.needs, 'ci-gate-checks');
assert.equal(databasePgtap?.uses, './.github/workflows/public-ci.yml');
assert.deepEqual(databasePgtap?.with, { suites: 'pgtap' });
const publicWorkflowSource = fs.readFileSync(path.resolve(__dirname, '../../.github/workflows/public-ci.yml'), 'utf8');
assert.ok(publicWorkflowSource.includes("PGTAP_ONLY !== 'true' && base_sha !== process.env.VERDICT_BASE"));
assert.ok(publicWorkflowSource.includes("if: \${{ github.event_name != 'pull_request' && !cancelled() }}"));
assert.ok(publicWorkflowSource.includes("AFFECTED_REQUESTED: \${{ github.event_name == 'pull_request' && inputs.suites != 'pgtap' }}"));
assert.ok(publicWorkflowSource.includes('fetch-depth: 2'));
for (const event of ['workflow_dispatch', 'schedule']) {
  const signing = hostedAdmissionPlan(hostedWorkflows, hostedWorkflows, event, 'fieldops-android-ci.yml');
  assert.equal(signing.planned, 2, event);
  assert.deepEqual(signing.downstream, ['./.github/workflows/fieldops-android-detox.yml'], event);
}
const nightlyDispatch = hostedAdmissionPlan(hostedWorkflows, hostedWorkflows, 'workflow_dispatch', 'nightly.yml');
assert.equal(nightlyDispatch.planned, 22);
assert.deepEqual(nightlyDispatch.downstream, []);
const nightlySchedule = hostedAdmissionPlan(hostedWorkflows, hostedWorkflows, 'schedule', 'nightly.yml');
assert.equal(nightlySchedule.planned, 22);
assert.deepEqual(nightlySchedule.downstream, []);
assert.deepEqual(prAdmission.reserve, {
  './.github/workflows/codeql.yml': 2,
  './.github/workflows/warm-ci-npm-cache.yml': 2,
});
assert.throws(() => hostedAdmissionPlan(hostedWorkflows, hostedWorkflows, 'merge_group'),
  /No workflow matches the requested event/);

for (const [file, { on }] of Object.entries(hostedWorkflows)) {
  if (!workflowEvents(on).includes('push')) continue;
  const push = on.push ?? {};
  // Reserve capacity when a GitHub branch filter uses syntax that path.matchesGlob cannot evaluate.
  const matchesMain = (pattern, mayMatch) => /[+?\\]/.test(pattern)
    ? mayMatch : path.posix.matchesGlob('main', pattern);
  const mainPush = push.branches
    ? push.branches.reduce((included, pattern) => {
      const excluded = pattern.startsWith('!');
      const glob = excluded ? pattern.slice(1) : pattern;
      return matchesMain(glob, !excluded) ? !excluded : included;
    }, false)
    : push['branches-ignore']
      ? !push['branches-ignore'].some(pattern => matchesMain(pattern, false))
      : !push.tags && !push['tags-ignore'];
  if (mainPush) assert.ok(Object.hasOwn(prAdmission.reserve, file), 'Main push workflow missing from the runner reserve: ' + file);
}

const ciJobs = hostedWorkflows['./.github/workflows/public-ci.yml'].jobs;
// Full CI runs 22 counted jobs plus the policy pin. Pull requests never run the pin.
for (const [event, expected, pin] of [
  ['workflow_call', 22, 1], ['schedule', 22, 1], ['workflow_dispatch', 22, 1],
]) {
  assert.equal(policyPinAllowance(ciJobs, event, readHostedWorkflow, policyPin.file), pin, event);
  assert.equal(countHostedJobs(ciJobs, event, readHostedWorkflow) - pin, expected, event);
}
// A leading negated input guard skips its job only in the dispatch case that sets the input.
const inputToggle = {
  regenerate: { if: "github.event_name == 'workflow_dispatch' && inputs.flag" },
  compare: { if: "${{ !inputs.flag && !cancelled() }}" },
};
assert.equal(countHostedJobs(inputToggle, 'pull_request'), 1);
assert.equal(countHostedJobs(inputToggle, 'workflow_dispatch'), 1);

const syntheticMatrix = { index: [1, 2], exclude: [{ index: 1 }], include: [{ index: 3 }] };
assert.equal(matrixAxisWidth(syntheticMatrix, 'shard'), 2);
assert.throws(() => countHostedJobs({ shard: { strategy: { matrix: syntheticMatrix } } }, 'pull_request'),
  /include can add jobs/);

const unsupportedAxis = { job: { strategy: { matrix: { shard: '${{ fromJSON(inputs.shards) }}' } } } };
assert.throws(() => countHostedJobs(unsupportedAxis, 'schedule'), /expected literal or event-selected axes/);

const syntheticCalledWorkflow = './.github/workflows/synthetic.yml';
const syntheticHostedJobs = { call: { uses: syntheticCalledWorkflow } };
const syntheticReadJobs = (length, extraJobs = {}) => () => ({
  on: { workflow_call: null },
  jobs: {
    shard: { strategy: { matrix: { index: Array.from({ length }, (_, index) => index + 1) } } },
    ...extraJobs,
  },
});
assert.doesNotThrow(() => checkHostedJobLimit(syntheticHostedJobs, 'pull_request', syntheticReadJobs(hostedJobLimit)));
assert.throws(() => checkHostedJobLimit(syntheticHostedJobs, 'pull_request', syntheticReadJobs(hostedJobLimit + 1)),
  /pull_request can select \d+ hosted CI jobs \(limit \d+\)/);

const syntheticNightlyJobs = { ...syntheticHostedJobs, extended: {} };
const readSyntheticNightlyCall = syntheticReadJobs(21, {
  visual: { if: "github.event_name == 'workflow_dispatch' && inputs.regenerate_visual_baselines" },
});
assert.doesNotThrow(() => checkHostedJobLimit(syntheticNightlyJobs, 'schedule', readSyntheticNightlyCall));
assert.doesNotThrow(() => checkHostedJobLimit(syntheticNightlyJobs, 'workflow_dispatch', readSyntheticNightlyCall));
assert.throws(() => checkHostedJobLimit({ ...syntheticNightlyJobs, rehearsal: {} }, 'schedule', readSyntheticNightlyCall),
  /schedule can select 23 hosted CI jobs \(limit 22\)/);

// The policy pin allowance covers one exact job in public CI only. Any other extra job, workflow or changed pin is refused.
{
  const pin = ciJobs[policyPin.id];
  const [step] = pin.steps;
  const counted = Object.fromEntries(Array.from({ length: hostedJobLimit }, (_, index) => ['job' + index, { needs: [policyPin.id] }]));
  const pinned = { [policyPin.id]: pin, ...counted };
  const publicCi = readHostedWorkflow(policyPin.file);
  const check = (jobs, file = policyPin.file, event = 'workflow_dispatch', workflow = publicCi) => () =>
    checkHostedJobLimit(jobs, event, name => (name === policyPin.file ? workflow : readHostedWorkflow(name)), file);
  // No allowance applies when the file follows the limit directly.
  const refused = count => new RegExp(`workflow_dispatch can select ${count} hosted CI jobs \\(limit 22\\) in `);
  assert.doesNotThrow(check(pinned));
  assert.doesNotThrow(check(pinned, policyPin.file, 'schedule'));
  assert.throws(check({ ...pinned, extra: { needs: [policyPin.id] } }), /can select 23 hosted CI jobs \(limit 22\) besides the policy pin/);
  assert.throws(check(pinned, './.github/workflows/other.yml'), refused(23));
  // Each script change must alter the text it names, so a stale substring cannot pass vacuously.
  const script = (from, to) => {
    assert.ok(step.run.includes(from), from);
    return { ...pin, steps: [{ ...step, run: step.run.replace(from, to) }] };
  };
  const withStep = changes => ({ ...pin, steps: [{ ...step, ...changes }] });
  const variants = {
    renamed: { ...pin, name: 'Another pin' },
    pull_request: { ...pin, if: '${{ !cancelled() }}' },
    always: { ...pin, if: "${{ github.event_name != 'pull_request' && always() }}" },
    matrix: { ...pin, strategy: { matrix: { shard: [1, 2] } } },
    dependent: { ...pin, needs: ['job0'] },
    permissions: { ...pin, permissions: { contents: 'write' } },
    job_env: { ...pin, env: { DEFAULT_BRANCH: 'main' } },
    job_continue_on_error: { ...pin, 'continue-on-error': true },
    job_shell: { ...pin, defaults: { run: { shell: 'sh' } } },
    larger_runner: { ...pin, 'runs-on': 'ubuntu-24.04-arm' },
    second_output: { ...pin, outputs: { ...pin.outputs, other: 'value' } },
    no_timeout: Object.fromEntries(Object.entries(pin).filter(([key]) => key !== 'timeout-minutes')),
    zero_timeout: { ...pin, 'timeout-minutes': 0 },
    negative_timeout: { ...pin, 'timeout-minutes': -1 },
    fractional_timeout: { ...pin, 'timeout-minutes': 2.5 },
    text_timeout: { ...pin, 'timeout-minutes': '3' },
    expression_timeout: { ...pin, 'timeout-minutes': '${{ 3 }}' },
    shorter: { ...pin, 'timeout-minutes': 2 },
    slower: { ...pin, 'timeout-minutes': 4 },
    second_step: { ...pin, steps: [step, { run: 'true' }] },
    called: withStep({ uses: 'actions/checkout@v4' }),
    renamed_step: withStep({ name: 'Resolve a commit' }),
    other_step_id: withStep({ id: 'resolve' }),
    step_continue_on_error: withStep({ 'continue-on-error': true }),
    step_condition: withStep({ if: 'always()' }),
    step_shell: withStep({ shell: 'sh' }),
    step_directory: withStep({ 'working-directory': '/tmp' }),
    step_timeout: withStep({ 'timeout-minutes': 1 }),
    extra_env: withStep({ env: { ...step.env, BASH_ENV: '/tmp/startup' } }),
    literal_branch: withStep({ env: { DEFAULT_BRANCH: 'main' } }),
    substituted_command: script('git ls-remote --exit-code --refs', 'curl -fsS'),
    suppressed_error: script("fail 'Could not resolve the default branch.'", 'true'),
    ignored_failure: script('printf \'base=%s\\n\' "$base" >> "$GITHUB_OUTPUT"', 'printf \'base=%s\\n\' "$base" >> "$GITHUB_OUTPUT" || true'),
    extra_shell_work: script('fail() {', 'npm ci\nfail() {'),
  };
  for (const [variant, job] of Object.entries(variants)) {
    const jobs = { ...pinned, [policyPin.id]: job };
    if (variant === 'dependent') jobs.job0 = {};
    assert.equal(policyPinAllowance(jobs, 'workflow_dispatch', readHostedWorkflow, policyPin.file), 0, variant);
    assert.throws(check(jobs), refused(variant === 'matrix' ? 24 : 23), variant);
  }
  // The pin also inherits the workflow's token permissions, default shell and environment.
  for (const [variant, workflow] of Object.entries({
    workflow_shell: { ...publicCi, defaults: { run: { shell: 'bash -c "npm ci; bash {0}"' } } },
    workflow_startup: { ...publicCi, env: { ...publicCi.env, BASH_ENV: '/tmp/startup' } },
    workflow_options: { ...publicCi, env: { ...publicCi.env, SHELLOPTS: 'xtrace' } },
    workflow_git_config: { ...publicCi, env: { ...publicCi.env, GIT_CONFIG_GLOBAL: '/tmp/gitconfig' } },
    workflow_path: { ...publicCi, env: { ...publicCi.env, PATH: '/tmp/bin' } },
    workflow_write_access: { ...publicCi, permissions: { contents: 'write' } },
    workflow_default_access: Object.fromEntries(Object.entries(publicCi).filter(([key]) => key !== 'permissions')),
  })) {
    assert.throws(check(pinned, policyPin.file, 'workflow_dispatch', workflow), refused(23), variant);
  }
  // A pin that shares the peak runner wave with the counted jobs would raise peak concurrency.
  const parallel = { [policyPin.id]: pin, ...Object.fromEntries(Object.keys(counted).map(id => [id, {}])) };
  assert.throws(check(parallel), refused(23));
  assert.equal(policyPinAllowance(pinned, 'workflow_dispatch', readHostedWorkflow, policyPin.file), 1);
}

// A choice input in a disjunction keeps mutually exclusive database builds from both counting.
const syntheticDispatchJobs = {
  cold: { if: "${{ github.event_name != 'pull_request' && !inputs.reuse && inputs.suites != 'pgtap' && !cancelled() }}" },
  replay: { if: "${{ github.event_name == 'workflow_dispatch' && (inputs.suites == 'pgtap' || inputs.reuse) }}" },
  full: { if: "${{ inputs.suites != 'pgtap' && !cancelled() }}" },
};
assert.equal(countHostedJobs(syntheticDispatchJobs, 'workflow_dispatch'), 2);
assert.equal(countHostedJobs(syntheticDispatchJobs, 'schedule'), 2);
assert.equal(countHostedJobs({ ...syntheticDispatchJobs, mixed: { if: "${{ inputs.suites == 'pgtap' || inputs.reuse && x }}" } },
  'workflow_dispatch'), 3);

const sharedPin = '0c415b795f020aa7d1a088e6be3324c66766b3fb';
const sharedLabelSync = { sync: { uses: `OpsTechs3-Platform/ci-workflows/.github/workflows/label-sync.yml@${sharedPin}` } };
const sharedPrHygieneReport = { report: { uses: `OpsTechs3-Platform/ci-workflows/.github/workflows/pr-hygiene-report.yml@${sharedPin}` } };
const sharedPrHygiene = { hygiene: { uses: `OpsTechs3-Platform/ci-workflows/.github/workflows/pr-hygiene.yml@${sharedPin}` } };
assert.equal(countHostedJobs(sharedLabelSync, 'schedule'), 1);
assert.equal(countHostedJobs(sharedLabelSync, 'workflow_dispatch'), 1);
assert.equal(countHostedJobs(sharedLabelSync, 'pull_request'), 0);
assert.equal(countHostedJobs(sharedPrHygieneReport, 'pull_request'), 1);
assert.equal(countHostedJobs(sharedPrHygieneReport, 'pull_request_target'), 1);
assert.equal(countHostedJobs(sharedPrHygieneReport, 'push'), 0);
assert.equal(countHostedJobs(sharedPrHygieneReport, 'schedule'), 0);
assert.equal(countHostedJobs(sharedPrHygiene, 'pull_request'), 1);
assert.equal(countHostedJobs(sharedPrHygiene, 'pull_request_target'), 1);
assert.equal(countHostedJobs(sharedPrHygiene, 'push'), 1);
assert.equal(countHostedJobs(sharedPrHygiene, 'schedule'), 1);
assert.throws(() => countHostedJobs({
  bad: { uses: `OpsTechs3-Platform/ci-workflows/.github/workflows/unknown.yml@${sharedPin}` },
}, 'schedule'), /unrecognized shared reusable workflow/);
assert.throws(() => countHostedJobs({
  unpinned: { uses: 'OpsTechs3-Platform/ci-workflows/.github/workflows/pr-hygiene.yml@main' },
}, 'schedule'), /expected a local reusable workflow/);

assert.deepEqual(changedPaths(base, (command, args) => {
  assert.equal(command, 'git');
  assert.deepEqual(args, ['diff', '--no-renames', '--name-only', '-z', base, 'HEAD', '--']);
  return Buffer.from('apps/portal/app/old name.tsx\0docs/guides/new\nname.md\0');
}), ['apps/portal/app/old name.tsx', 'docs/guides/new\nname.md']);
assert.throws(() => changedPaths('HEAD'));
assert.throws(() => changedPaths(base, () => Buffer.from('truncated')), /Incomplete/);
assert.throws(() => changedPaths(base, () => Buffer.from([255, 0])));

const fieldopsSource = 'apps/fieldops/src/mobile-v2-route-screen.tsx';
const consoleV2Source = 'apps/console-v2/src/synthetic.tsx';
const fieldopsOnly = [fieldopsSource, 'tests/unit/fieldops/mobile-v2-screen-digits.test.ts', 'DESIGN.md'];
assert.equal(selectConsoleV2Vitest(fieldopsOnly), false, 'isolated FieldOps diff');
assert.equal(selectConsoleV2Vitest(), true, 'unavailable diff');
for (const event of ['merge_group', 'push', 'schedule', 'workflow_dispatch']) {
  assert.equal(selectConsoleV2Vitest(fieldopsOnly, event), true, event);
}
for (const [change, paths] of [
  ['change Console V2', [consoleV2Source]],
  ['delete Console V2', ['apps/console-v2/public/removed.svg']],
  ['rename into Console V2', [fieldopsSource, consoleV2Source]],
  ['rename out of Console V2', [consoleV2Source, fieldopsSource]],
]) {
  const files = changedPaths(base, () => Buffer.from(`${paths.join('\0')}\0`));
  assert.equal(selectConsoleV2Vitest(files), true, change);
}
const consoleV2VitestEntries = [
  'apps/console-v2/src/test/catalogs.global-setup.ts',
  'apps/console-v2/src/test/setup.ts',
  'apps/console-v2/vitest.config.ts',
];
for (const file of [
  ...consoleV2VitestEntries,
  'packages/api/src/synthetic.ts', 'packages/auth/src/synthetic.ts',
  'packages/config/src/synthetic.ts', 'packages/ui/src/synthetic.ts',
  'tests/fixtures/carrier/vendor-account.synthetic.json', 'config/tooling/tsconfig.base.json',
  'scripts/ci-hosted/changes.cjs', 'apps/fieldops/package.json', 'package-lock.json', 'unknown/path.ts',
]) {
  assert.equal(selectConsoleV2Vitest([...fieldopsOnly, file]), true, file);
}

const workflow = "name: synthetic\nenv:\n  NPM_CONFIG_IGNORE_SCRIPTS: 'true'\njobs: {}\n";
const workflowPath = '.github/workflows/synthetic.yml';
const publicWorkflow = ['.github/workflows/public-ci.yml', workflow];
assert.doesNotThrow(() => enforceWorkflowInventory(new Map([publicWorkflow])));
assert.doesNotThrow(() => enforceWorkflowInventory(new Map([publicWorkflow, [workflowPath, workflow]])));
assert.throws(() => enforceWorkflowInventory(new Map([[workflowPath, workflow]])), /missing/);
assert.throws(() => enforceWorkflowInventory(new Map([publicWorkflow, ['.github/workflows/nested/extra.yml', workflow]])), /directly/);
assert.equal(workflowIgnore(workflow), true);
assert.equal(workflowIgnore("jobs:\n  x:\n    env:\n      NPM_CONFIG_IGNORE_SCRIPTS: 'true'"), false);
for (const command of ['npm ci', 'npm install x', 'pnpm add x', 'yarn install', 'npm rebuild', 'pip install x']) assert.notEqual(installCommand(command), null);
for (const command of ['npm ci --ignore-scripts', 'npm install x --ignore-scripts=true', 'pnpm add x --ignore-scripts', 'yarn install --mode=skip-builds']) assert.equal(installCommand(command), null);
assert.equal(installCommand('npm ci', true), null);
assert.notEqual(installCommand('npm --prefix app ci'), null);
assert.equal(installCommand('npm --prefix app ci --ignore-scripts'), null);
for (const [command, inherited] of [
  ['npm --cwd - install', false],
  ['npm --prefix - ci', false],
  ['npm --prefix -x ci', false],
  ['npm --prefix --a$b ci', false],
  ['yarn --cwd -app install', true],
]) assert.equal(installCommand(command, inherited), 'install lacks script disabling');
assert.equal(installCommand('npm ci --prefix tooling/apps/deploy --ignore-scripts --no-audit --no-fund'), null);
const repeatedInstallFlags = 'npm --cwd -g ' + '--cwd app '.repeat(5000) + 'run';
const installPolicyStarted = performance.now();
assert.equal(installCommand(repeatedInstallFlags), null);
assert.ok(performance.now() - installPolicyStarted < 1000);
for (const command of ['npm ci --ignore-scripts=false', 'NPM_CONFIG_IGNORE_SCRIPTS=false npm ci', 'npm_config_ignore_scripts=0 npm ci']) assert.notEqual(installCommand(command, true), null);
assert.equal(checkInstallPolicy(new Map([[workflowPath, workflow]])).length, 0);
assert.notEqual(checkInstallPolicy(new Map([[workflowPath, 'name: missing setting']])).length, 0);
assert.notEqual(checkInstallPolicy(new Map([[workflowPath, workflow + "  x:\n    env:\n      npm_config_ignore_" + "scripts: 'false'\n"]])).length, 0);
assert.notEqual(checkInstallPolicy(new Map([[workflowPath, workflow + '  x:\n    env:\n      NPM_CONFIG_IGNORE_SCRIPTS: ${{ false }}\n']])).length, 0);
// Build source fixtures from data so the static scanner does not mistake tests for install calls.
const npmCall = args => 'run' + '(' + JSON.stringify('npm') + ', ' + JSON.stringify(args) + ');';
const helperPath = 'scripts/ci-hosted/synthetic.cjs';
assert.equal(checkInstallPolicy(new Map([[workflowPath, workflow], [helperPath, npmCall(['ci'])]])).length, 0);
assert.notEqual(checkInstallPolicy(new Map([[workflowPath, workflow], [helperPath, npmCall(['ci', '--ignore-scripts=false'])]])).length, 0);
assert.notEqual(checkInstallPolicy(new Map([[helperPath, npmCall(['ci'])]])).length, 0);
assert.equal(checkInstallPolicy(new Map([[helperPath, npmCall(['ci', '--ignore-scripts'])]])).length, 0);
const pythonCall = args => 'subprocess.' + 'run' + '(' + JSON.stringify(['npm', ...args]) + ')';
assert.notEqual(checkInstallPolicy(new Map([['scripts/ci-hosted/synthetic.py', pythonCall(['ci'])]])).length, 0);
assert.equal(checkInstallPolicy(new Map([['scripts/ci-hosted/synthetic.py', pythonCall(['ci', '--ignore-scripts'])]])).length, 0);
const genMain = new Map([['20260101000000_old.sql', digest]]);
const genV2 = new Map([...genMain, ['20251231000000_early.sql', hash('early')], ['20260102000000_new.sql', hash('late')]]);
assert.equal(generate(genMain, genV2, '2026-11-17', now).includes('20251231000000_early.sql '+hash('early')), true);
assert.equal(generate(genMain, genV2, '2026-11-17', now).includes('20260102000000_new.sql'), false);
genV2.set('20260101000000_old.sql', hash('updated'));
assert.equal(generate(genMain, genV2, '2026-11-17', now).includes('20260101000000_old.sql '+hash('updated')), true);
assert.throws(() => generate(genMain, new Map(), '2026-11-17', now)); assert.throws(() => generate(genMain, genV2, '2026-11-15', now));
const savedExists = fs.existsSync; const savedOutput = process.env.GITHUB_OUTPUT; const detection = [];
try { delete process.env.GITHUB_OUTPUT; fs.existsSync = file => file.split(path.sep).join('/').endsWith('scripts/frontend/build-landing.js'); console.log = line => detection.push(line); detect('landing'); }
finally { fs.existsSync = savedExists; console.log = savedLog; if (savedOutput === undefined) delete process.env.GITHUB_OUTPUT; else process.env.GITHUB_OUTPUT = savedOutput; }
assert.deepEqual(detection, ['landing: present']);

const taskFile = require.resolve('./tasks.cjs');
const taskRequire = createRequire(taskFile);
const taskModule = { exports: {} };
const lintCalls = [];
function requireLintTask(name) {
  if (name !== 'node:child_process') return taskRequire(name);
  return {
    spawnSync(command, args) {
      lintCalls.push([command, ...args]);
      return { status: 0 };
    },
  };
}
requireLintTask.main = taskModule;
runInNewContext(fs.readFileSync(taskFile, 'utf8'), {
  module: taskModule,
  require: requireLintTask,
  process: { argv: [process.execPath, taskFile, 'lint'], cwd: () => root, env: {} },
}, { filename: taskFile });
assert.ok(
  lintCalls.some(([command, action, script]) => command === 'npm' && action === 'run' && script === 'lint:docs:ssot'),
  'Hosted Lint must run npm run lint:docs:ssot',
);
assert.equal(
  require('../../package.json').scripts['lint:docs:ssot'],
  'node scripts/tooling/docs-ssot-lint.js',
  'lint:docs:ssot must run the docs SSOT checker',
);

const docsLintRoot = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'hosted-docs-ssot-selfcheck-'));
try {
  const registry = path.join(docsLintRoot, DEFAULT_CONFIG_PATH);
  const { agentsMaxBytes, contextBudget, docs: criticalDocs } = require('../../config/docs/ssot-critical-docs.json');
  fs.mkdirSync(path.dirname(registry), { recursive: true });
  fs.writeFileSync(registry, JSON.stringify({ agentsMaxBytes, contextBudget, docs: [] }));
  assert.deepEqual(runLint({ rootDir: docsLintRoot, env: {} }).issues, ['critical_docs_registry_empty']);

  const docs = ['DELIVERY.md', 'DESIGN.md'].map(doc => ({ path: doc, checkLinks: true }));
  for (const doc of docs) fs.writeFileSync(path.join(docsLintRoot, doc.path), '# Fixture\n');
  fs.writeFileSync(path.join(docsLintRoot, 'CLAUDE.md'), ['@', 'AGENTS.md\n'].join(''));
  fs.writeFileSync(registry, JSON.stringify({ agentsMaxBytes, contextBudget, docs }));
  assert.deepEqual(runLint({ rootDir: docsLintRoot, env: {} }).issues, [
    'missing_required_link_check "AGENTS.md"',
    'missing_required_link_check "docs/guides/TESTING_GUIDE.md"',
    'missing_required_link_check "docs/guides/LOCAL_SETUP.md"',
    'AGENTS.md: file_missing',
  ]);

  for (const doc of criticalDocs) {
    const file = path.join(docsLintRoot, doc.path);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '# Fixture\n');
  }
  const agentsPath = path.join(docsLintRoot, 'AGENTS.md');
  const atLimit = 'x'.repeat(agentsMaxBytes);
  const overLimit = '\u00e9' + 'x'.repeat(agentsMaxBytes - 1);
  const sizeIssue = `AGENTS.md: ${agentsMaxBytes + 1} bytes exceeds the ${agentsMaxBytes}-byte limit`;
  fs.writeFileSync(registry, JSON.stringify({ agentsMaxBytes, contextBudget, docs: criticalDocs }));
  fs.writeFileSync(agentsPath, atLimit);
  assert.deepEqual(runLint({ rootDir: docsLintRoot, env: {} }).issues, []);
  fs.writeFileSync(agentsPath, overLimit);
  assert.deepEqual(runLint({ rootDir: docsLintRoot, env: {} }).issues, [sizeIssue]);

  fs.writeFileSync(agentsPath, atLimit);
  for (const invalidLimit of [undefined, String(agentsMaxBytes), 0, -1, 1.5]) {
    fs.writeFileSync(registry, JSON.stringify({ agentsMaxBytes: invalidLimit, contextBudget, docs: criticalDocs }));
    assert.deepEqual(runLint({ rootDir: docsLintRoot, env: {} }).issues, ['agentsMaxBytes: expected a positive integer']);
  }

  fs.writeFileSync(registry, JSON.stringify({ agentsMaxBytes, docs: criticalDocs }));
  assert.deepEqual(runLint({ rootDir: docsLintRoot, env: {} }).issues, [
    'contextBudget: expected an object with increaseLabel and files',
  ]);
  fs.writeFileSync(registry, JSON.stringify({
    agentsMaxBytes,
    contextBudget: { increaseLabel: 'context-increase', files: ['AGENTS.md'] },
    docs: criticalDocs,
  }));
  assert.deepEqual(runLint({ rootDir: docsLintRoot, env: {} }).issues, [
    'contextBudget.files: missing required tracked file "CLAUDE.md"',
  ]);
} finally {
  fs.rmSync(docsLintRoot, { recursive: true, force: true });
}

const emptyRoot = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'hosted-result-selfcheck-'));
try {
  const run = require('node:child_process').spawnSync(process.execPath, [path.join(root, 'scripts/ci-hosted/jest.cjs'), 'unit'], {
    cwd: emptyRoot, encoding: 'utf8', timeout: 10000, env: { ...process.env, JEST_SHARD: '', JEST_DIAGNOSTIC_PROPOSAL: '' },
  });
  assert.equal(run.status, 1);
  const diagnostic = JSON.parse(fs.readFileSync(path.join(emptyRoot, 'ci-reports/jest-results.unit.json'), 'utf8'));
  assert.equal(diagnostic.stage, 'configuration');
  assert.equal(diagnostic.ok, false);
  assert.equal(diagnostic.error.includes('Missing config/'), true);
  assert.deepEqual(diagnostic.reasons, ['JEST_INFRASTRUCTURE_OR_CONFIGURATION_FAILURE']);
} finally {
  assert.equal(path.dirname(emptyRoot), require('node:os').tmpdir());
  fs.rmSync(emptyRoot, { recursive: true, force: true });
}
console.log(`PASS: ${checks} synthetic helper assertions; no Docker, browser, listener or product suite executed`);
