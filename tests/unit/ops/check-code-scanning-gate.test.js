const { countOpenAlerts, mainGate } = require('../../../scripts/deploy/check-code-scanning-gate.cjs');

const env = {
  GITHUB_REF: 'refs/heads/main',
  GITHUB_REPOSITORY: 'example/platform',
  GH_TOKEN: Buffer.from('synthetic fixture').toString('base64'),
};
const alert = (security, severity = 'error') => ({
  state: 'open',
  rule: { security_severity_level: security, severity },
});
const jsonResponse = body => new Response(JSON.stringify(body));

afterEach(() => jest.restoreAllMocks());

test.each(['high', 'critical'])('blocks promotion on an open %s alert with a count-only summary', async level => {
  const log = jest.spyOn(console, 'log').mockImplementation(() => {});
  const row = { ...alert(level), html_url: 'details withheld', number: 1234 };
  await expect(mainGate(env, async () => jsonResponse([row]))).rejects.toThrow('alerts block promotion');
  expect(log).toHaveBeenCalledWith(
    'Open code-scanning alerts on main: critical=' + Number(level === 'critical')
    + ' high=' + Number(level === 'high') + ' medium=0 low=0 warning=0 note=0',
  );
});

test.each([
  [[], 'critical=0 high=0 medium=0 low=0 warning=0 note=0'],
  [[alert('medium')], 'critical=0 high=0 medium=1 low=0 warning=0 note=0'],
  [[alert('low'), alert(null, 'warning'), alert(undefined, 'note')],
    'critical=0 high=0 medium=0 low=1 warning=1 note=1'],
])('allows open alerts below high severity (%j)', async (alerts, summary) => {
  const log = jest.spyOn(console, 'log').mockImplementation(() => {});
  await expect(mainGate(env, async () => jsonResponse(alerts))).resolves.toBeUndefined();
  expect(log).toHaveBeenCalledWith(`Open code-scanning alerts on main: ${summary}`);
});

test('requests the paginated GitHub REST endpoint and checks later pages', async () => {
  const fetchRequest = jest.fn()
    .mockResolvedValueOnce(jsonResponse(Array.from({ length: 100 }, () => alert('medium'))))
    .mockResolvedValueOnce(jsonResponse([alert('high')]));
  await expect(countOpenAlerts(env, fetchRequest)).resolves.toMatchObject({ medium: 100, high: 1 });
  expect(fetchRequest).toHaveBeenCalledTimes(2);
  for (const [index, [url, options]] of fetchRequest.mock.calls.entries()) {
    const request = new URL(url);
    expect(request.origin + request.pathname).toBe('https://api.github.com/repos/example/platform/code-scanning/alerts');
    expect(Object.fromEntries(request.searchParams)).toEqual({
      state: 'open', ref: 'refs/heads/main', per_page: '100', page: String(index + 1),
    });
    expect(options).toMatchObject({ redirect: 'error', headers: { 'X-GitHub-Api-Version': '2022-11-28' } });
  }
});

test('fails closed when a later page cannot be read', async () => {
  const fetchRequest = jest.fn()
    .mockResolvedValueOnce(jsonResponse(Array.from({ length: 100 }, () => alert('low'))))
    .mockResolvedValueOnce(new Response('response body withheld', { status: 503 }));
  await expect(countOpenAlerts(env, fetchRequest)).rejects.toThrow(/^Code-scanning API returned HTTP 503\.$/);
});

test.each([
  [() => new Response('details withheld', { status: 403 }), 'HTTP 403'],
  [() => new Response('invalid JSON'), 'invalid JSON'],
  [() => jsonResponse({ data: [] }), 'invalid alert list'],
  [() => jsonResponse([null]), 'unclassified open alert'],
  [() => jsonResponse([alert('unknown')]), 'unclassified open alert'],
  [() => jsonResponse([alert(null)]), 'unclassified open alert'],
  [() => jsonResponse([{ ...alert('medium'), state: 'fixed' }]), 'unclassified open alert'],
])('fails closed on invalid API responses (case %#)', async (response, message) => {
  await expect(countOpenAlerts(env, async () => response())).rejects.toThrow(message);
});

test('fails closed on a network error without logging the underlying error', async () => {
  const fetchRequest = jest.fn().mockRejectedValue(new Error('details withheld'));
  await expect(countOpenAlerts(env, fetchRequest)).rejects.toThrow(/^Could not connect to the GitHub code-scanning API\.$/);
});

test('binds manual promotion to the reviewed commit if supplied', async () => {
  const sha = 'a'.repeat(40);
  const fetchRequest = jest.fn().mockImplementation(async () => jsonResponse([]));
  await expect(countOpenAlerts({ ...env, GITHUB_SHA: sha, EXPECTED_SHA: sha }, fetchRequest)).resolves.toBeDefined();
  await expect(countOpenAlerts({ ...env, GITHUB_SHA: sha, EXPECTED_SHA: 'b'.repeat(40) }, fetchRequest))
    .rejects.toThrow('Expected SHA must match the tested main commit.');
  expect(fetchRequest).toHaveBeenCalledTimes(1);
});

test.each([
  { GITHUB_REF: 'refs/heads/dev' },
  { GITHUB_REF: 'refs/pull/1/merge' },
  { GITHUB_REPOSITORY: 'example/platform\n' },
  { GITHUB_REPOSITORY: 'example/..' },
  { GITHUB_REPOSITORY: 'example/platform?ref=main' },
  { GH_TOKEN: '' },
])('rejects invalid inputs before making a request (%j)', async override => {
  const fetchRequest = jest.fn();
  await expect(countOpenAlerts({ ...env, ...override }, fetchRequest)).rejects.toThrow('Code scanning requires');
  expect(fetchRequest).not.toHaveBeenCalled();
});
