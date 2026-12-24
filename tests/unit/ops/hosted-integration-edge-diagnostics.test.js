const { captureIntegrationEdge } = require('../../../scripts/ci-hosted/stack-diagnostics.cjs');

test('captures Edge lifecycle and renderer gateway errors without publishing container or request data', async () => {
  const at = '2026-11-28T14:15:48.384691900Z';
  const edge = 'supabase_edge_runtime_synthetic';
  const gateway = 'supabase_kong_synthetic';
  const privateText = 'synthetic-content-that-must-stay-out';
  const execute = jest.fn(async (command, args) => {
    expect(command).toBe('docker');
    const container = args.at(-1);
    if (args[0] === 'inspect') return JSON.stringify({
      id: container === edge ? 'edge-id' : 'gateway-id',
      state: { OOMKilled: container === edge, StartedAt: at, Error: privateText },
      restarts: 1,
      networks: { [privateText]: { EndpointID: 'endpoint', NetworkID: 'shared', IPAddress: privateText } },
    });
    if (args[0] === 'events') return [
      { Type: 'container', Action: 'die', Actor: { ID: 'edge-id', Attributes: { name: edge, exitCode: '137' } }, time: 1 },
      { Type: 'network', Action: 'disconnect', Actor: { Attributes: { container: 'edge-id', name: privateText } }, time: 2 },
      { Type: 'container', Action: 'oom', Actor: { Attributes: { name: 'unrelated-container' } }, time: 3 },
    ].map(row => JSON.stringify(row)).join('\n');
    if (container === edge) return `${at} worker creation failed: ${privateText}`;
    return `${at} name resolution failed for /functions/v1/label-renderer?request=${privateText}\n`
      + `${at} upstream timed out for /functions/v1/unrelated`;
  });

  const result = await captureIntegrationEdge({ project: 'synthetic', env: {}, since: at, execute });
  expect(result).toMatchObject({
    edge: { oomKilled: true, restarts: 1, startedAt: at, networkCount: 1 },
    sharedNetwork: true,
    lifecycle: [
      { service: 'edge', action: 'die', time: 1, exitCode: 137 },
      { service: 'edge', action: 'disconnect', time: 2 },
    ],
    edgeLogs: [{ at, kind: 'worker_boot' }],
    gatewayLogs: [{ at, kind: 'dns_failure' }],
  });
  expect(execute).toHaveBeenCalledWith('docker', expect.arrayContaining(['logs', '--timestamps', edge]),
    expect.objectContaining({ includeStderr: true, printQuietFailure: false }));
  expect(JSON.stringify(result)).not.toContain(privateText);
});

// Runs captureFailedSuiteLogs over one failed and one passing file with the given synthetic container output.
async function captureFailedFile({ edgeLines, gatewayLines, env, configure, skip = false }) {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { captureFailedSuiteLogs } = require('../../../scripts/ci-hosted/stack-diagnostics.cjs');
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'failed-suite-logs-'));
  const reportFile = path.join(temp, 'integration-jest.json');
  const startTime = Date.parse('2026-12-08T09:00:10.000Z');
  const report = { testResults: [
    { name: path.join(temp, 'tests/integration/edge/failing.test.js'), status: 'failed', startTime, endTime: startTime + 16000 },
    { name: path.join(temp, 'tests/integration/edge/passing.test.js'), status: 'passed', startTime, endTime: startTime + 1000 },
  ] };
  for (const { name } of report.testResults) {
    fs.mkdirSync(path.dirname(name), { recursive: true });
    fs.writeFileSync(name, '');
  }
  configure?.(report);
  fs.writeFileSync(reportFile, JSON.stringify(report));
  const execute = jest.fn(async (command, args, options) => {
    expect(command).toBe('docker');
    expect(args.slice(0, 6)).toEqual(['logs', '--since', '2026-12-08T09:00:09.000Z', '--until', '2026-12-08T09:00:27.000Z', '--timestamps']);
    expect(options).toMatchObject({ includeStderr: true, printQuietFailure: false });
    return (args.at(-1) === 'supabase_edge_runtime_synthetic' ? edgeLines : gatewayLines).join('\n');
  });
  try {
    const [failed, ...rest] = await captureFailedSuiteLogs({ project: 'synthetic', env, reportFile, root: temp, execute });
    expect(rest).toEqual([]);
    if (skip) {
      expect(execute).not.toHaveBeenCalled();
      expect(failed).toBeUndefined();
      return;
    }
    expect(execute).toHaveBeenCalledTimes(2);
    expect(failed.file).toBe('tests/integration/edge/failing.test.js');
    return failed;
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

const at = '2026-12-08T09:00:12.000000000Z';
const functionPath = ['', 'home', 'deno', 'functions', 'driver-signup-intake'].join('/');

test('keeps function request logs for each failed integration file window without addresses or host names', async () => {
  const secret = 'synthetic-secret-value-for-redaction';
  const address = ['10', '1', '2', '3'].join('.');
  const failed = await captureFailedFile({ env: { SYNTHETIC_TOKEN: secret }, edgeLines: [
    `${at} serving the request with ${functionPath}`,
    `${at} function console line with ${secret}`,
    `${at} early termination has been triggered: retiring the worker`,
    `${at} Listening on http://${address}:9000/`,
  ], gatewayLines: [
    `${at} ${address} - - "POST /functions/v1/driver-signup-intake HTTP/1.1" 499 0 "-" "node"`,
    `${at} label_render request_id=synthetic status=499 upstream_status=- upstream_response_time=15.002 request_time=15.002`,
    `${at} ${address} - - "GET /rest/v1/organizations HTTP/1.1" 200 2 "-" "node"`,
    `${at} upstream timed out, client: ${address}, server: kong, request: "POST /functions/v1/driver-signup-intake HTTP/1.1", `
      + `upstream: "http://edge.synthetic.invalid:9000/functions/v1/driver-signup-intake", host: "localhost:54321"`,
  ] });
  const edge = failed.logs.edge.output.split('\n');
  expect(edge).toEqual([
    `${at} serving the request with ${functionPath}`,
    `${at} early termination has been triggered: retiring the worker`,
  ]);
  const gateway = failed.logs.gateway.output;
  expect(gateway).toContain('"POST /functions/v1/driver-signup-intake HTTP/1.1" 499');
  expect(gateway).toContain('status=499 upstream_status=- upstream_response_time=15.002 request_time=15.002');
  expect(gateway).toContain('upstream: "http://[REDACTED_HOST]/functions/v1/driver-signup-intake"');
  expect(gateway).not.toContain('/rest/v1/');
  for (const leaked of [secret, address, 'edge.synthetic.invalid', 'localhost']) {
    expect(JSON.stringify(failed)).not.toContain(leaked);
  }
});

test('redacts secrets, emails, IPv6, URL userinfo and server fields inside kept lines', async () => {
  // Built from parts at runtime; no credential-shaped literal is committed.
  const secret = ['synthetic', 'kept', 'line', 'secret'].join('-');
  const email = ['synthetic-driver', ['example', 'invalid'].join('.')].join('@');
  const ipv6 = ['fd00', '', '41'].join(':');
  const user = ['synthetic', 'user'].join('-');
  const userinfo = ['synthetic', 'userinfo', 'value'].join('-');
  const server = ['gateway', 'synthetic', 'invalid'].join('.');
  const upstreamHost = ['edge', 'synthetic', 'invalid'].join('.');
  const inspectorHost = ['inspector', 'synthetic', 'invalid'].join('.');
  const failed = await captureFailedFile({ env: { SYNTHETIC_TOKEN: secret }, edgeLines: [
    `${at} serving the request with ${functionPath} for ${email} (${secret})`,
    `${at} worker boot completed, inspector ws://${user}:${userinfo}@${inspectorHost}:9229/ws`,
  ], gatewayLines: [
    `${at} ${ipv6} - - "POST /functions/v1/driver-signup-intake HTTP/1.1" 499 0 "-" "node"`,
    `${at} upstream prematurely closed, client: ${ipv6}, server: ${server}, request: "POST /functions/v1/driver-signup-intake HTTP/1.1", `
      + `upstream: "http://${user}:${userinfo}@${upstreamHost}:9000/functions/v1/driver-signup-intake"`,
  ] });
  expect(failed.logs.edge.output.split('\n')).toEqual([
    `${at} serving the request with ${functionPath} for [REDACTED_EMAIL] ([REDACTED])`,
    `${at} worker boot completed, inspector ws://[REDACTED_HOST]/ws`,
  ]);
  expect(failed.logs.gateway.output.split('\n')).toEqual([
    `${at} [REDACTED_ADDRESS] - - "POST /functions/v1/driver-signup-intake HTTP/1.1" 499 0 "-" "node"`,
    `${at} upstream prematurely closed, client: [REDACTED_HOST], server: [REDACTED_HOST], `
      + 'request: "POST /functions/v1/driver-signup-intake HTTP/1.1", upstream: "[REDACTED_CONNECTION]"',
  ]);
  for (const leaked of [secret, email, ipv6, user, userinfo, server, upstreamHost, inspectorHost]) {
    expect(JSON.stringify(failed)).not.toContain(leaked);
  }
});

test('redacts percent-encoded and internationalized emails in kept function rows', async () => {
  const mailbox = ['synthetic', 'driver'].join('.');
  const encoded = `${mailbox}%40example.invalid`;
  const unicode = `${mailbox}@bücher.example`;
  const failed = await captureFailedFile({ env: {}, edgeLines: [
    `${at} serving the request with ${functionPath} for ${unicode}`,
  ], gatewayLines: [
    `${at} "GET /functions/v1/driver-signup-intake?email=${encoded} HTTP/1.1" 200 2 "-" "node"`,
  ] });
  expect(failed.logs.edge.output).toBe(`${at} serving the request with ${functionPath} for [REDACTED_EMAIL]`);
  expect(failed.logs.gateway.output)
    .toBe(`${at} "GET /functions/v1/driver-signup-intake?email=[REDACTED_EMAIL] HTTP/1.1" 200 2 "-" "node"`);
  expect(JSON.stringify(failed)).not.toMatch(/@|%40/);
});

test('redacts email forms as a whole in captured function logs', async () => {
  const domain = ['example', 'invalid'].join('.');
  const mailbox = ['synthetic', 'operator'].join('.');
  const addresses = [
    encodeURIComponent(encodeURIComponent(`${mailbox}@${domain}`)),
    `+${mailbox}@${domain}٢`,
    `${mailbox}@${domain}é2`,
    `${mailbox}@${['l·l', 'invalid'].join('.')}`,
    ...['\u3002', '\uff0e', '\uff61'].map(dot => `${mailbox}@${['bücher', 'invalid'].join(dot)}`),
  ];
  const row = contact => `${at} serving the request with ${functionPath} for ${contact}.`;
  const failed = await captureFailedFile({ env: {}, edgeLines: addresses.map(row), gatewayLines: [] });
  expect(failed.logs.edge.output.split('\n')).toEqual(addresses.map(() => row('[REDACTED_EMAIL]')));
});

test('redacts SQL arguments in captured function logs containing quoted and truncated statements', async () => {
  const value = ['synthetic', 'argument', 'value'].join('-');
  const call = argument => `crypt('${argument}')`;
  const row = sql => `${at} serving the request with ${functionPath} ${sql}`;
  const quoted = argument => `set_config('application_name', $sample$${call(argument)}$sample$, false)`;
  const identifier = argument => `set_config("${call(argument)}", 'setting', false)`;
  const truncated = argument => `set_config('application_name', 'truncated crypt('${argument}'`;
  const statements = [quoted, identifier, truncated];
  const failed = await captureFailedFile({ env: {}, edgeLines: statements.map(statement => row(statement(value))), gatewayLines: [] });
  expect(failed.logs.edge.output.split('\n')).toEqual(statements.map(statement => row(statement('[REDACTED]'))));
});

test('reads a long kept line in linear time and still redacts its URL authority', async () => {
  // A rule that rescans the line from every start costs about 100x for 10x the input; allow 30x over the best of
  // three runs so a loaded runner cannot fail a linear rule.
  const host = ['inspector', 'synthetic', 'invalid'].join('.');
  const line = length => `${at} serving the request with ${functionPath} ${'a.'.repeat(length / 2)} ws://${host}:9229/ws`;
  const fastest = async length => {
    const times = [];
    for (let run = 0; run < 3; run++) {
      const started = process.hrtime.bigint();
      const failed = await captureFailedFile({ env: {}, edgeLines: [line(length)], gatewayLines: [] });
      times.push(Number(process.hrtime.bigint() - started) / 1e6);
      expect(failed.logs.edge.output.endsWith(' ws://[REDACTED_HOST]/ws')).toBe(true);
    }
    return Math.min(...times);
  };
  const short = await fastest(8000);
  const elapsed = await fastest(80000);
  expect(elapsed).toBeLessThan(30 * Math.max(short, 3));
});

function withReporter(report) {
  const { fileWall } = require('../../../scripts/ci-hosted/file-cost.cjs');
  report.fileWalls = Object.fromEntries(report.testResults.map(({ name, startTime, endTime }) =>
    [name, fileWall(startTime, endTime)]));
  const [suite] = report.testResults;
  suite.endTime += 60000;
  suite.startTime = suite.endTime;
  return suite;
}

test('uses the reporter window for teardown placeholders and retains only sanitized request evidence', async () => {
  const marker = ['private', 'synthetic', 'marker'].join('-');
  const failed = await captureFailedFile({ configure: withReporter, env: { SYNTHETIC_TOKEN: marker },
    edgeLines: [`${at} serving the request with ${functionPath} ${marker}`],
    gatewayLines: [`${at} label_render request_id=synthetic status=499`] });
  expect(failed.logs.edge.output).toContain(functionPath);
  expect(failed.logs.gateway.output).toContain('status=499');
  expect(JSON.stringify(failed)).not.toContain(marker);
});

test('uses the reporter when Jest times are absent', async () => {
  const failed = await captureFailedFile({ env: {}, edgeLines: [], gatewayLines: [], configure(report) {
    const suite = withReporter(report);
    delete suite.startTime;
    delete suite.endTime;
  } });
  expect(failed.logs.edge.output).toBe('');
});

test('keeps distinct Jest timestamps even in reverse order with a wider reporter window', async () => {
  const failed = await captureFailedFile({ env: {}, edgeLines: [], gatewayLines: [], configure(report) {
    const [suite] = report.testResults;
    const { startTime, endTime } = suite;
    suite.endTime += 20000;
    withReporter(report);
    Object.assign(suite, { startTime: endTime, endTime: startTime });
  } });
  expect(failed.logs.edge.output).toBe('');
});

test.each([
  ['incomplete inventory', report => { delete report.fileWalls[report.testResults[1].name]; }],
  ['inconsistent duration', (report, suite) => { report.fileWalls[suite.name].durationMs++; }],
  ['unrepresentable date', (report, suite) => {
    report.fileWalls[suite.name] = require('../../../scripts/ci-hosted/file-cost.cjs').fileWall(1, 8640000000000000);
  }],
  ['outside the inventory', (report, suite) => {
    const wall = report.fileWalls[suite.name];
    delete report.fileWalls[suite.name];
    suite.name = require('node:path').resolve(suite.name, '../../../../outside.test.js');
    report.fileWalls[suite.name] = wall;
  }],
])('skips placeholder log reads with %s', async (_, invalidate) => {
  await captureFailedFile({ env: {}, skip: true, configure(report) {
    invalidate(report, withReporter(report));
  } });
});
