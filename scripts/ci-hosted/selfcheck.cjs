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
const { changedPaths, select, selectConsoleV2Vitest, selectDatabase } = require('./changes.cjs');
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
    '.github/workflows/ci-gate.yml', '.github/workflows/main.yml',
    '.github/workflows/scheduled-security-health.yml', '.github/actions/ci-workspace-dependencies/synthetic.js',
    'playwright.tenant-invite.config.ts', 'tests/e2e/security/tenant-user-invite-takeover.spec.ts',
    'tests/e2e/utils/tenant-user-invite-mail.ts',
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
assert.deepEqual(affected(['.github/workflows/main.yml', 'supabase/migrations/synthetic.sql']), allLightChecks);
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
for (const file of ['.github/workflows/scheduled-security-health.yml', 'config/ci/load-performance.json',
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
// The pin counts against the job limit like every other job. It must still match the reviewed definition field for field:
// one Ubuntu 24.04 job with a three-minute timeout, no job-level permissions or environment, one step with only these
// fields, the default-branch variable as its only step environment, the commit as its only output and the reviewed script
// by SHA-256. It also inherits the workflow's read-only token, plain bash and no variable that changes how bash or Git start.
const policyPin = {
  file: './.github/workflows/main.yml', id: 'policy-base',
  job: { name: 'Pin the default-branch policy', needs: ['admit'],
    if: "${{ (needs.admit.outputs.lane == 'train' || needs.admit.outputs.lane == 'nightly' || needs.admit.outputs.lane == 'hosted-ci') && !cancelled() }}",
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

function checkHostedJobLimit(jobs, event, readWorkflow, file = '') {
  // The suites, the DEV promotion and the staging promotion occupy separate runner waves.
  const count = peakHostedJobs(jobs, event, readWorkflow);
  assert.ok(count <= hostedJobLimit,
    `${event} can select ${count} hosted CI jobs (limit ${hostedJobLimit})${file ? ` in ${file}` : ''}`);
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
  const shards = matrixAxisValues(readHostedWorkflow('./.github/workflows/main.yml').jobs.unit.strategy.matrix.shard, 'schedule');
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
const publicJobs = readHostedWorkflow('./.github/workflows/main.yml').jobs;
for (const { job, output, legs } of Object.values(prLayout)) {
  const prShards = matrixAxisValues(publicJobs[job].strategy.matrix.shard, 'pull_request').map(String);
  for (const leg of new Set(legs)) {
    assert.ok(prShards.includes(leg), 'Missing physical ' + job + ' leg ' + leg);
    assert.ok(publicJobs[job].outputs[output + '_' + leg], 'Missing partition output for ' + output + ' leg ' + leg);
  }
}
const prAdmission = hostedAdmissionPlan(hostedWorkflows, hostedWorkflows, 'pull_request');
// Three workflows, one role each. A fourth file is a new role and needs a reviewed change here.
assert.deepEqual(Object.keys(hostedWorkflows).sort(), [
  './.github/workflows/ci-gate.yml', './.github/workflows/main.yml', './.github/workflows/scheduled-security-health.yml',
]);
// Main-only steps never run on a pull request, so a reference to a removed workflow would first fail after merge.
{
  const sources = fs.globSync(['.github/**/*.{yml,yaml}', 'scripts/{ci,ci-hosted,deploy}/**/*.{cjs,js,mjs,sh,py}'], { cwd: root })
    .filter(file => !/(?:\.test\.|selfcheck\.cjs$)/.test(file));
  assert.ok(sources.length > 100);
  for (const file of sources) {
    const text = fs.readFileSync(path.join(root, file), 'utf8');
    const names = [
      ...[...text.matchAll(/\.github\/workflows\/([\w-]+)\.ya?ml(?!@['`]\))/g)].map(([, name]) => name),
      ...[...text.matchAll(/\bworkflow\('([\w-]+)'\)/g)].map(([, name]) => name),
    ];
    for (const name of names) {
      assert.ok(Object.hasOwn(hostedWorkflows, `./.github/workflows/${name}.yml`), `${file} reads a missing workflow: ${name}`);
    }
  }
}
const ciGateWorkflow = readHostedWorkflow('./.github/workflows/ci-gate.yml');
const mainWorkflow = readHostedWorkflow('./.github/workflows/main.yml');
const scheduledWorkflow = readHostedWorkflow('./.github/workflows/scheduled-security-health.yml');
assert.deepEqual(workflowEvents(ciGateWorkflow.on), ['pull_request', 'merge_group']);
assert.deepEqual(workflowEvents(mainWorkflow.on).sort(), ['push', 'schedule', 'workflow_dispatch']);
assert.deepEqual(workflowEvents(scheduledWorkflow.on).sort(), ['schedule', 'workflow_dispatch']);
for (const [file, { permissions, jobs }] of Object.entries(hostedWorkflows)) {
  assert.deepEqual(permissions, { contents: 'read' }, file);
  for (const [id, job] of Object.entries(jobs)) assert.equal(job.uses, undefined, file + ' calls a reusable workflow in ' + id);
}
// Every job after admission names its lanes. Without one a job would run for every event and operation.
for (const { jobs } of [mainWorkflow, scheduledWorkflow]) {
  const { admit, ...others } = jobs;
  assert.equal(admit.if, undefined);
  assert.deepEqual(admit.permissions, {});
  for (const [id, job] of Object.entries(others)) {
    assert.ok([].concat(job.needs).includes('admit') && /needs\.admit\.outputs\.lane == '/.test(job.if), 'Job without a lane: ' + id);
  }
}
// GitHub skips a job when any ancestor was skipped, unless its condition calls a status function. Suites always skip some
// legs, so every later job in the train must check its own results.
{
  const { jobs } = mainWorkflow;
  const afterSuites = id => id === 'main-gate' || [].concat(jobs[id].needs ?? []).some(afterSuites);
  for (const id of Object.keys(jobs).filter(afterSuites)) {
    assert.match(jobs[id].if, /!cancelled\(\)|always\(\)/, 'Skipped suite legs would skip ' + id);
  }
}
assert.equal(prAdmission.planned, 1);
assert.equal(Object.keys(ciGateWorkflow.jobs).length, 1);
assert.equal(ciGateWorkflow.jobs['ci-gate'].name, 'ci-gate');
const requiredCheck = ciGateWorkflow.jobs['ci-gate'].name;
for (const { jobs } of [mainWorkflow, scheduledWorkflow]) {
  for (const [id, { name = id }] of Object.entries(jobs)) {
    assert.ok(!name.includes("'" + requiredCheck + "'") && name !== requiredCheck, id + ' reuses the required pull request check name');
  }
}
{
  const steps = ciGateWorkflow.jobs['ci-gate'].steps;
  const find = name => {
    const index = steps.findIndex(step => step.name === name);
    assert.ok(index >= 0, 'Missing pull request gate step: ' + name);
    return { ...steps[index], index };
  };
  const plan = steps.find(step => step.id === 'plan');
  assert.match(plan.run, /^for file in changes\.cjs workspace-tia\.cjs gate-units\.cjs; do$/m);
  assert.match(plan.run, /git show "\$base:scripts\/ci-hosted\/\$file"/, 'The plan must use the base selector');
  const units = find('Run pure in-memory unit tests');
  assert.equal(units.if, "steps.plan.outputs.mode != 'skip'");
  assert.match(units.run, /^jest_args=\(--maxWorkers=4\)$/m);
  assert.match(units.run, /^ {2}full\) jest_args\+=\("--testPathIgnorePatterns=tests\/unit\/e2e\|tests\/unit\/ops\/\.\*\\\\\.postgres\\\\\.test\\\\\.js"\) ;;$/m);
  assert.match(units.run, /jest_args\+=\(--runTestsByPath "\$\{selected\[@\]\}"\) ;;$/m);
  // The suites fail without these fixtures, and the Edge mirrors must exist before Jest starts.
  assert.match(find('Prepare the Edge unit fixtures').run, /^npm run edge:sync-shared$/m);
  assert.ok(find('Prepare the Edge unit fixtures').index < units.index);
  for (const name of ['Require append-only migrations', 'Review dependency changes', 'Check test budgets', 'Check formatting',
    'Run source and frontend lint', 'Typecheck frontend applications']) {
    assert.equal(find(name).if, undefined, name + ' must run on every pull request');
  }
  assert.equal(find('Check workflow and CI contracts').if, "steps.plan.outputs.contracts == 'true'");
}
{
  const { planUnits } = require('./gate-units.cjs');
  const tia = (tests, extra = {}) => () => ({ unit: true, tia_mode: 'tia', affected_unit_tests: tests, ...extra });
  const refuse = () => assert.fail('CI-only changes must not reach the import graph');
  const outcome = (files, select) => { const { mode, tests, contracts } = planUnits(files, { select }); return { mode, tests, contracts }; };
  for (const files of [['.github/workflows/main.yml'], ['config/ci/deploy-surfaces.json', 'DELIVERY.md'], []]) {
    const plan = planUnits(files, { select: refuse });
    assert.equal(plan.mode, 'skip', files.join());
    assert.match(plan.reason, /^Only workflow, CI configuration or documentation files changed\.$/);
  }
  // CI files never hide a source change that ships with them.
  let seen;
  const mixed = planUnits(['.github/workflows/main.yml', 'scripts/deploy/apply-guard.cjs'], {
    select: files => { seen = files; return tia('tests/unit/ops/a.test.js')(); },
  });
  assert.deepEqual([seen, mixed.mode, mixed.tests, mixed.contracts],
    [['scripts/deploy/apply-guard.cjs'], 'selected', ['tests/unit/ops/a.test.js'], true]);
  assert.deepEqual(outcome(['tests/unit/ops/release-workflow.test.js'], refuse), {
    mode: 'selected', tests: ['tests/unit/ops/release-workflow.test.js'], contracts: false,
  });
  assert.equal(planUnits(['tests/unit/ops/missing.test.js', 'scripts/deploy/apply-guard.cjs'], {
    select: () => tia('tests/unit/ops/a.test.js')(), root: '/tmp/does-not-exist',
  }).mode, 'full');
  for (const file of ['package-lock.json', 'tsconfig.json', '.nvmrc', 'config/edge/functions.json', 'config/tooling/jest.shared.js',
    'packages/ui/src/synthetic.ts', 'scripts/deploy/require-ci-gate.sh', 'unknown/path.ts']) {
    assert.equal(planUnits([file]).mode, 'full', file);
  }
  assert.equal(planUnits(['scripts/ci-hosted/changes.cjs']).mode, 'skip');
  const source = ['apps/portal/app/page.tsx'];
  assert.deepEqual(outcome(undefined, refuse), { mode: 'full', tests: [], contracts: true });
  assert.equal(outcome(source, tia('', { tia_mode: 'full' })).mode, 'full');
  assert.equal(outcome(source, tia('', { unit: undefined })).mode, 'full');
  assert.match(planUnits(source, { select: tia('') }).reason, /No unit test imports: apps\/portal\/app\/page\.tsx/);
  assert.deepEqual(outcome(source, tia('tests/unit/e2e/x.test.ts,tests/unit/a.test.ts')).tests, ['tests/unit/a.test.ts']);
}
assert.deepEqual(prAdmission.reserve, { './.github/workflows/main.yml': 21 });
const mergeGroupAdmission = hostedAdmissionPlan(hostedWorkflows, hostedWorkflows, 'merge_group');
assert.deepEqual(mergeGroupAdmission, { planned: 1, reserve: { './.github/workflows/main.yml': 21 }, downstream: [] });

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

assert.ok(isPolicyPin(mainWorkflow.jobs[policyPin.id], mainWorkflow), 'The policy pin differs from its reviewed definition');
// Lanes are exclusive, so only the jobs of one lane share a runner wave.
const laneJobs = {
  train: { if: "${{ (needs.admit.outputs.lane == 'train' || needs.admit.outputs.lane == 'nightly') && !cancelled() }}" },
  staging: { if: "needs.admit.outputs.lane == 'staging'" },
  either: { if: "${{ needs.admit.outputs.lane == 'staging' || needs.admit.outputs.lane == 'nightly' }}" },
};
for (const event of ['push', 'workflow_dispatch']) assert.equal(countHostedJobs(laneJobs, event), 2, event);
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

// Any change to the reviewed pin is refused.
{
  const pin = mainWorkflow.jobs[policyPin.id];
  const [step] = pin.steps;
  // Each script change must alter the text it names, so a stale substring cannot pass vacuously.
  const script = (from, to) => {
    assert.ok(step.run.includes(from), from);
    return { ...pin, steps: [{ ...step, run: step.run.replace(from, to) }] };
  };
  const withStep = changes => ({ ...pin, steps: [{ ...step, ...changes }] });
  const variants = {
    renamed: { ...pin, name: 'Another pin' },
    every_lane: { ...pin, if: '${{ !cancelled() }}' },
    always: { ...pin, if: pin.if.replace('!cancelled()', 'always()') },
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
  for (const [variant, job] of Object.entries(variants)) assert.equal(isPolicyPin(job, mainWorkflow), false, variant);
  // The pin also inherits the workflow's token permissions, default shell and environment.
  for (const [variant, workflow] of Object.entries({
    workflow_shell: { ...mainWorkflow, defaults: { run: { shell: 'bash -c "npm ci; bash {0}"' } } },
    workflow_startup: { ...mainWorkflow, env: { ...mainWorkflow.env, BASH_ENV: '/tmp/startup' } },
    workflow_options: { ...mainWorkflow, env: { ...mainWorkflow.env, SHELLOPTS: 'xtrace' } },
    workflow_git_config: { ...mainWorkflow, env: { ...mainWorkflow.env, GIT_CONFIG_GLOBAL: '/tmp/gitconfig' } },
    workflow_path: { ...mainWorkflow, env: { ...mainWorkflow.env, PATH: '/tmp/bin' } },
    workflow_write_access: { ...mainWorkflow, permissions: { contents: 'write' } },
    workflow_default_access: Object.fromEntries(Object.entries(mainWorkflow).filter(([key]) => key !== 'permissions')),
  })) {
    assert.equal(isPolicyPin(pin, workflow), false, variant);
  }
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
const requiredWorkflows = ['ci-gate', 'main', 'scheduled-security-health'].map(name => [`.github/workflows/${name}.yml`, workflow]);
assert.doesNotThrow(() => enforceWorkflowInventory(new Map(requiredWorkflows)));
for (const [name] of requiredWorkflows) {
  assert.throws(() => enforceWorkflowInventory(new Map(requiredWorkflows.filter(([file]) => file !== name))), /missing/);
}
assert.throws(() => enforceWorkflowInventory(new Map([[workflowPath, workflow]])), /missing/);
assert.throws(() => enforceWorkflowInventory(new Map([...requiredWorkflows, ['.github/workflows/nested/extra.yml', workflow]])), /directly/);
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
