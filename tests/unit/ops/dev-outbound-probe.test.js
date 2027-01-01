const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { spawnSync } = require('node:child_process');
const { runInNewContext } = require('node:vm');
const { transpileModule, ModuleKind, ScriptTarget } = require('typescript');
const yaml = require('yaml');
const { loadRegistry, planDeploy } = require('../../../scripts/edge/functions-registry');
const { expectEdgeEnvelope } = require('../edge/response-contract-helpers');

const root = path.resolve(__dirname, '../../..');
const read = name => fs.readFileSync(path.join(root, name), 'utf8');
const workflow = yaml.parse(read('.github/workflows/scheduled-security-health.yml'));
const deploy = yaml.parse(read('.github/workflows/main.yml'));
const targetName = 'outbound-probe-ack';
const scriptName = 'scripts/deploy/dev-outbound-probe.sh';
const fixtureRef = 'abcdefghijklmnopqrst';
const completedMetrics = '21|21|0|0|1|20|21|190|240|192|247|0|0|0|0';
const metricNames = [
  'probe_enqueued', 'probe_completed', 'probe_failed', 'probe_pending', 'probe_relay_completed',
  'probe_inline_samples', 'probe_edge_samples', 'probe_inline_p50_ms', 'probe_inline_p95_ms',
  'probe_edge_p50_ms', 'probe_edge_p95_ms',
  'probe_failed_egress_proxy_unavailable', 'probe_failed_egress_proxy_misconfigured',
  'probe_failed_egress_proxy_request_failed', 'probe_failed_other',
];
const output = (metrics, stage = 'complete') => 'probe_setup_stage=' + stage + '\n' +
  metrics.split('|').map((value, i) => metricNames[i] + '=' + (value || 'null') + '\n').join('');

test('dispatch requires dev and main and shares the database apply concurrency group', () => {
  expect(workflow.on.workflow_dispatch.inputs.probe_count).toMatchObject({ type: 'number', default: 20 });
  const job = workflow.jobs['dev-outbound-probe'];
  expect(job.if).toBe("needs.admit.outputs.lane == 'dev-outbound-probe' && needs.select-dev-target.outputs.route == format('managed:{0}', github.run_attempt)");
  expect(job.steps[1].env.DEPLOY_ENV).toBe('dev');
  expect(job.environment).toBe('dev');
  expect(job.concurrency).toEqual({ group: deploy.jobs.database.concurrency.group, 'cancel-in-progress': false });
  expect(job.steps[0]).toEqual({
    uses: expect.stringMatching(/^actions\/checkout@[a-f0-9]{40}$/),
    with: { ref: '${{ github.sha }}', 'persist-credentials': false },
  });
  expect(job.steps[1].run).toBe('bash ' + scriptName);
  expect(job.steps[1].env.SUPABASE_PROJECT_REF).toBe('${{ vars.SUPABASE_PROJECT_REF }}');
  expect(read(scriptName)).not.toMatch(new RegExp('https://[a-z0-9]+[.]supabase[.]co/', 'i'));
});

test('only the DEV deployment plan contains the credential-free acknowledgement', () => {
  const registry = loadRegistry();
  expect(planDeploy(registry, 'dev').noVerifyJwt).toContainEqual({
    name: targetName, authMode: 'public_no_jwt', enabled: true, environments: ['dev'],
  });
  for (const environment of ['stg', 'prod', undefined]) {
    expect(Object.values(planDeploy(registry, environment)).flat().map(({ name }) => name)).not.toContain(targetName);
  }
  const prepare = deploy.jobs.database.steps.find(step => step.name === 'Prepare Edge deployment inventory from the verified bundle');
  expect(prepare.run).toContain('functionsForDeploy(functions, process.env.DEPLOY_ENV)');
});

function runProbe(env = {}) {
  const bash = process.platform === 'win32' ? path.join(process.env.ProgramFiles, 'Git', 'bin', 'bash.exe') : 'bash';
  const result = spawnSync(bash, ['--noprofile', '--norc', '-s'], {
    cwd: root,
    input: String.raw`
curl() {
  case "$*" in
    */config/database/pooler) cat >/dev/null; printf '[{"database_type":"PRIMARY","db_host":"%s"}]\n' "$MOCK_POOLER" ;;
    *'/outbound-wake?inline=1')
      [[ "$*" == *"$EXPECTED_BASE/outbound-wake?inline=1" && "$*" == *'--request POST'* &&
         "$*" == *'--data {}'* && "$*" != *'Authorization'* ]] || return 103
      printf '%s' "$WAKE_STATUS"
      ;;
    *--output*) ;;
    *) exit 91 ;;
  esac
}
sha256sum() { cat >/dev/null; }
timeout() { shift; "$@"; }
sleep() { METRICS="$AFTER_WAIT"; SECONDS=600; }
psql() {
  local sql
  sql=$(cat)
  [[ "$PGHOST" == "$MOCK_POOLER" && "$PGSSLMODE" == verify-full ]] || return 92
  if [[ "$sql" == *public.enqueue_outbound_call_from_operation_template_v1* ]]; then
    [[ "$*" == *"probe_base=$EXPECTED_BASE"* ]] || return 93
    [[ "$(grep -Fc '\set lane relay' <<< "$sql")" == 1 ]] || return 94
    [[ "$(grep -Fc '\set lane inline' <<< "$sql")" == "$EXPECTED_INLINE" ]] || return 95
    [[ "$(grep -Fc 'COMMIT;' <<< "$sql")" == "$((EXPECTED_INLINE + 2))" ]] || return 96
    [[ "$(grep -A3 '^COMMIT;' <<< "$sql" | grep -Fc '\echo inline_committed')" == "$((EXPECTED_INLINE + 1))" &&
       "$sql" == *'x-masarx-inline-outbound-wake'* ]] || return 104
    [[ "$sql" == *public.dispatch_outbound_call_inline* && "$sql" == *'probe_marker'* ]] || return 97
    [[ "$sql" == *'/outbound-probe-ack'* && "$sql" != *'INSERT INTO public.outbound_calls'* ]] || return 98
    [[ "$sql" == *'mapping_config_id, handler_key)'* && "$sql" == *"'outbound_http')"* ]] || return 100
    [[ "$sql" == *"value->'enabled' = 'true'::jsonb"* && "$sql" == *"'poll_max_seconds', 0"* ]] || return 101
    grep -Fq "\\echo $SETUP_STAGE" <<< "$sql" || return 102
    [[ "$SETUP_STAGE" != complete ]] || printf 'inline_committed\n'
    printf 'ready\n%s\n' "$SETUP_STAGE"
    if [[ "$SETUP_STAGE" == fixture || "$SETUP_STAGE" == handoff ]]; then
      printf '%s\n' "$EXPECTED_BASE"
      printf '%s\n' "$EXPECTED_BASE" >&2
      return 3
    fi
  else
    [[ "$sql" == *'BEGIN READ ONLY'* && "$sql" == *"a.row_old->>'status' = 'in_progress_edge'"* &&
       "$sql" == *"a.row_old->>'edge_lease_token' IS NOT NULL"* ]] || return 99
    printf '%s\n' "$METRICS"
  fi
}
source scripts/deploy/dev-outbound-probe.sh
`,
    env: {
      ...process.env,
      GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/main', DEPLOY_ENV: 'dev',
      GITHUB_RUN_ID: '1', GITHUB_RUN_ATTEMPT: '1', GITHUB_STEP_SUMMARY: '/dev/null',
      PROBE_COUNT: '', SUPABASE_PROJECT_REF: fixtureRef,
      SUPABASE_ACCESS_TOKEN: 'access-fixture', SUPABASE_DB_PASSWORD: 'password-fixture',
      MOCK_POOLER: ['aws-0-ci', 'pooler', 'supabase', 'com'].join('.'),
      EXPECTED_BASE: 'https://' + [fixtureRef, 'supabase', 'co'].join('.') + '/functions/v1',
      EXPECTED_INLINE: '20', METRICS: completedMetrics, SETUP_STAGE: 'complete', AFTER_WAIT: completedMetrics, WAKE_STATUS: '202',
      ...env,
    },
    encoding: 'utf8', timeout: 10000, windowsHide: true,
  });
  if (result.error) throw result.error;
  return { status: result.status, stdout: result.stdout.replace(/\r/g, ''), stderr: result.stderr };
}

test.each([
  { DEPLOY_ENV: 'stg' }, { DEPLOY_ENV: 'prod' }, { GITHUB_REF: 'refs/heads/other' },
  { GITHUB_EVENT_NAME: 'push' }, { PROBE_COUNT: '19' }, { PROBE_COUNT: '51' },
  { PROBE_COUNT: '20.5' }, { PROBE_COUNT: '020' }, { SUPABASE_PROJECT_REF: 'invalid' },
])('refuses invalid binding or sample count %j', env => {
  expect(runProbe(env)).toEqual({ status: 1, stdout: '', stderr: '' });
});

test.each([20, 50])('enqueues %i inline samples and one relay control without disclosing identifiers', count => {
  const metrics = [count + 1, count + 1, 0, 0, 1, count, count + 1, 190, 240, 192, 247, 0, 0, 0, 0].join('|');
  expect(runProbe({ PROBE_COUNT: count === 20 ? '' : String(count), EXPECTED_INLINE: String(count), METRICS: metrics }))
    .toEqual({ status: 0, stdout: output(metrics), stderr: '' });
});

test.each([
  ['no completion', '21|0|21|0|0|0|0|||||0|0|0|21'],
  ['inline work alone does not prove the relay', '21|20|1|0|0|20|20|120|240|120|240|0|0|0|1'],
  ['insufficient inline samples', '21|20|1|0|1|19|20|||120|240|0|0|0|1'],
  ['deadline with work pending', '21|0|0|21|0|0|0|||||0|0|0|0'],
  ['leased calls fail closed at the proxy', '21|0|21|0|0|0|0|||||18|1|1|1'],
])('returns aggregate metrics and fails on %s', (_label, metrics) => {
  expect(runProbe({ METRICS: metrics, AFTER_WAIT: metrics })).toEqual({ status: 1, stdout: output(metrics), stderr: '' });
});

test('requires the inline relay to acknowledge a signal after the inline commits', () => {
  expect(runProbe({ WAKE_STATUS: '302' }))
    .toEqual({ status: 1, stdout: output(completedMetrics, 'inline_wake'), stderr: '' });
});

test('waits for pending work to complete before reporting', () => {
  expect(runProbe({ METRICS: '21|0|0|21|0|0|0|||||0|0|0|0' }))
    .toEqual({ status: 0, stdout: output(completedMetrics), stderr: '' });
});

test('reports partial writes without disclosing a database failure', () => {
  const metrics = '1|1|0|0|1|0|1|||192|192|0|0|0|0';
  expect(runProbe({ SETUP_STAGE: 'handoff', METRICS: metrics }))
    .toEqual({ status: 1, stdout: output(metrics, 'handoff'), stderr: '' });
});

test.each(['not_ready', 'fixture'])('reports setup stopping at %s with zero enqueues', stage => {
  const metrics = '0|0|0|0|0|0|0|||||0|0|0|0';
  expect(runProbe({ SETUP_STAGE: stage, METRICS: metrics }))
    .toEqual({ status: 1, stdout: output(metrics, stage), stderr: '' });
});

test('rejects mixed or unexpectedly shaped database output', () => {
  expect(runProbe({ METRICS: completedMetrics + '\nprivate-value' })).toEqual({ status: 1, stdout: '', stderr: '' });
});

test('maps fixed api-caller errors to count labels without projecting database error text', () => {
  const script = read(scriptName);
  const caller = read('supabase/functions/api-caller/egress.mjs') + read('supabase/functions/api-caller/proxy.mjs');
  const reasonCase = script.split('CASE\n      WHEN o.error_message')[1].split('END AS failure_reason')[0];
  const knownMessages = [...reasonCase.matchAll(/'(Egress policy violation: guarded proxy[^']+|(?:Guarded egress proxy|Deno guarded proxy)[^']+)'/g)];
  expect(knownMessages).toHaveLength(9);
  for (const [, message] of knownMessages) expect(caller).toContain('"' + message + '"');
  expect(script.split('SELECT count(*)')[1]).not.toContain('error_message');
});

let handler;
let shared;
beforeAll(async () => {
  shared = await import(pathToFileURL(path.join(root, 'supabase/functions/_shared/mod.mjs')).href);
  const compiled = transpileModule(read('supabase/functions/' + targetName + '/index.ts'), {
    compilerOptions: { module: ModuleKind.CommonJS, target: ScriptTarget.ES2022 },
  }).outputText;
  runInNewContext(`(function(require, exports) {${compiled}\n})`, {
    Deno: { serve: candidate => { handler = candidate; } }, Response,
  })(specifier => {
    if (specifier === './_shared/mod.mjs') return shared;
    throw new Error('Unexpected import: ' + specifier);
  }, {});
});
const requestUrl = 'https://' + ['probe', 'test'].join('.') + '/?query=fixture-query';
const requestId = '6b4f7e20-8e4a-4d4c-9f9b-2a3f16c77d41';

test('returns a fixed acknowledgement without reading the request body or reflecting request data', async () => {
  const req = new Request(requestUrl, {
    method: 'POST', headers: { 'content-length': '4096', 'x-probe-header': 'fixture-header', 'x-request-id': requestId }, body: 'fixture-body',
  });
  const response = await handler(req);
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toBe('application/json');
  expect(response.headers.get('x-correlation-id')).toBe(requestId);
  expect(response.headers.get('x-request-id')).toBe(requestId);
  expectEdgeEnvelope(await response.json(), { ok: true });
  expect(req.bodyUsed).toBe(false);
});

test.each([
  ['POST', '4097'], ['POST', undefined], ['GET', '4097'], ['POST', '1, 2'], ['POST', '-1'],
])('refuses %s with Content-Length %s without reading the body', async (method, length) => {
  const req = new Request(requestUrl, {
    method, headers: length === undefined ? { 'x-request-id': requestId } : { 'content-length': length, 'x-request-id': requestId },
    body: method === 'POST' ? 'fixture-body' : undefined,
  });
  const response = await handler(req);
  expect(response.status).toBe(413);
  expect(response.body).toBeNull();
  expect(req.bodyUsed).toBe(false);
});

test.each(['GET', 'HEAD', 'OPTIONS'])('accepts bodyless %s without Content-Length', async method => {
  const response = await handler(new Request(requestUrl, { method, headers: { 'x-request-id': requestId } }));
  expect(response.status).toBe(200);
  if (method === 'HEAD') {
    expect(await response.text()).toBe('');
  } else {
    expectEdgeEnvelope(await response.json(), { ok: true });
  }
});
