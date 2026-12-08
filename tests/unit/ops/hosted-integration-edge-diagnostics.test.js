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

test('keeps function request logs for each failed integration file window without addresses or host names', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { captureFailedSuiteLogs } = require('../../../scripts/ci-hosted/stack-diagnostics.cjs');
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'failed-suite-logs-'));
  const reportFile = path.join(temp, 'integration-jest.json');
  const startTime = Date.parse('2026-12-08T09:00:10.000Z');
  fs.writeFileSync(reportFile, JSON.stringify({ testResults: [
    { name: path.join(temp, 'tests/integration/edge/failing.test.js'), status: 'failed', startTime, endTime: startTime + 16000 },
    { name: path.join(temp, 'tests/integration/edge/passing.test.js'), status: 'passed', startTime, endTime: startTime + 1000 },
  ] }));
  const secret = 'synthetic-secret-value-for-redaction';
  const address = ['10', '1', '2', '3'].join('.');
  const at = '2026-12-08T09:00:12.000000000Z';
  const functionPath = ['', 'home', 'deno', 'functions', 'driver-signup-intake'].join('/');
  const execute = jest.fn(async (command, args, options) => {
    expect(command).toBe('docker');
    expect(args.slice(0, 6)).toEqual(['logs', '--since', '2026-12-08T09:00:09.000Z', '--until', '2026-12-08T09:00:27.000Z', '--timestamps']);
    expect(options).toMatchObject({ includeStderr: true, printQuietFailure: false });
    if (args.at(-1) === 'supabase_edge_runtime_synthetic') return [
      `${at} serving the request with ${functionPath}`,
      `${at} function console line with ${secret}`,
      `${at} early termination has been triggered: retiring the worker`,
      `${at} Listening on http://${address}:9000/`,
    ].join('\n');
    return [
      `${at} ${address} - - "POST /functions/v1/driver-signup-intake HTTP/1.1" 499 0 "-" "node"`,
      `${at} label_render request_id=synthetic status=499 upstream_status=- upstream_response_time=15.002 request_time=15.002`,
      `${at} ${address} - - "GET /rest/v1/organizations HTTP/1.1" 200 2 "-" "node"`,
      `${at} upstream timed out, client: ${address}, server: kong, request: "POST /functions/v1/driver-signup-intake HTTP/1.1", `
        + `upstream: "http://edge.synthetic.invalid:9000/functions/v1/driver-signup-intake", host: "localhost:54321"`,
    ].join('\n');
  });

  return captureFailedSuiteLogs({ project: 'synthetic', env: { SYNTHETIC_TOKEN: secret }, reportFile, root: temp, execute })
    .then(([failed, ...rest]) => {
      expect(rest).toEqual([]);
      expect(execute).toHaveBeenCalledTimes(2);
      expect(failed.file).toBe('tests/integration/edge/failing.test.js');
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
    })
    .finally(() => fs.rmSync(temp, { recursive: true, force: true }));
});
