const { countOpenAlerts, mainGate } = require('../../../scripts/deploy/check-code-scanning-gate.cjs');

const env = {
  GITHUB_REF: 'refs/heads/main',
  GITHUB_SHA: 'a'.repeat(40),
  GITHUB_REPOSITORY: 'example/platform',
  GH_TOKEN: Buffer.from('synthetic fixture').toString('base64'),
};
const alert = (security, severity = 'error') => ({
  state: 'open',
  rule: { security_severity_level: security, severity },
});
const jsonResponse = body => new Response(JSON.stringify(body));
const analyses = ['javascript-typescript', 'actions'].map((language, index) => ({
  category: `/language:${language}`,
  tool: { name: 'CodeQL' },
  ref: env.GITHUB_REF,
  commit_sha: env.GITHUB_SHA,
  id: index + 101,
}));

function scanResponses(alerts) {
  return jest.fn(async url => jsonResponse(new URL(url).pathname.endsWith('/analyses') ? analyses : alerts));
}

afterEach(() => jest.restoreAllMocks());

test.each(['high', 'critical'])('blocks promotion on an open %s alert with a count-only summary', async level => {
  const log = jest.spyOn(console, 'log').mockImplementation(() => {});
  const row = { ...alert(level), html_url: 'details withheld', number: 1234 };
  await expect(mainGate(env, scanResponses([row]))).rejects.toThrow('alerts block promotion');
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
  await expect(mainGate(env, scanResponses(alerts))).resolves.toBeUndefined();
  expect(log).toHaveBeenCalledWith(`Open code-scanning alerts on main: ${summary}`);
});

test('brackets all alert pages with matching latest CodeQL analyses on main', async () => {
  const history = [...analyses, { ...analyses[0], id: 88, commit_sha: 'b'.repeat(40) }];
  const fetchRequest = jest.fn()
    .mockResolvedValueOnce(jsonResponse(history))
    .mockResolvedValueOnce(jsonResponse(Array.from({ length: 100 }, () => alert('medium'))))
    .mockResolvedValueOnce(jsonResponse([alert('high')]))
    .mockResolvedValueOnce(jsonResponse(history));
  await expect(countOpenAlerts(env, fetchRequest)).resolves.toMatchObject({ medium: 100, high: 1 });
  expect(fetchRequest).toHaveBeenCalledTimes(4);
  const endpoints = ['analyses', 'alerts', 'alerts', 'analyses'];
  for (const [index, [url, options]] of fetchRequest.mock.calls.entries()) {
    const request = new URL(url);
    expect(request.origin + request.pathname).toBe(`https://api.github.com/repos/example/platform/code-scanning/${endpoints[index]}`);
    expect(Object.fromEntries(request.searchParams)).toEqual({
      ref: 'refs/heads/main', per_page: '100',
      ...(endpoints[index] === 'alerts' ? { state: 'open', page: String(index) } : {}),
    });
    expect(options).toMatchObject({ redirect: 'error', headers: { 'X-GitHub-Api-Version': '2022-11-28' } });
  }
});

test('fails closed when a later page cannot be read', async () => {
  const fetchRequest = jest.fn()
    .mockResolvedValueOnce(jsonResponse(analyses))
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
  const fetchRequest = jest.fn()
    .mockResolvedValueOnce(jsonResponse(analyses))
    .mockImplementationOnce(async () => response());
  await expect(countOpenAlerts(env, fetchRequest)).rejects.toThrow(message);
});

test('fails closed on a network error without logging the underlying error', async () => {
  const fetchRequest = jest.fn().mockRejectedValue(new Error('details withheld'));
  await expect(countOpenAlerts(env, fetchRequest)).rejects.toThrow(/^Could not connect to the GitHub code-scanning API\.$/);
});

test('binds manual promotion to the reviewed commit if supplied', async () => {
  const fetchRequest = scanResponses([]);
  await expect(countOpenAlerts({ ...env, EXPECTED_SHA: env.GITHUB_SHA }, fetchRequest)).resolves.toBeDefined();
  await expect(countOpenAlerts({ ...env, EXPECTED_SHA: 'b'.repeat(40) }, fetchRequest))
    .rejects.toThrow('Expected SHA must match the tested main commit.');
  expect(fetchRequest).toHaveBeenCalledTimes(3);
});

test.each([undefined, '', 'a'.repeat(39), 'A'.repeat(40), 'a'.repeat(40) + '\n'])(
  'rejects a missing or invalid GITHUB_SHA before fetching (%j)', async sha => {
    const fetchRequest = jest.fn();
    await expect(countOpenAlerts({ ...env, GITHUB_SHA: sha }, fetchRequest))
      .rejects.toThrow('Code scanning requires a valid GITHUB_SHA.');
    expect(fetchRequest).not.toHaveBeenCalled();
  },
);

test.each(analyses.map(row => [row.category, row]))('requires the latest %s CodeQL analysis for the tested SHA',
  async (category, row) => {
    const fetchRequest = jest.fn().mockResolvedValueOnce(jsonResponse([
      { ...row, id: 103, commit_sha: 'b'.repeat(40) }, ...analyses,
    ]));
    await expect(countOpenAlerts(env, fetchRequest))
      .rejects.toThrow(`Latest CodeQL analysis for ${category} does not match GITHUB_SHA.`);
    expect(fetchRequest).toHaveBeenCalledTimes(1);
  });

test.each(analyses.map(row => [row.category, row]))('fails closed when the %s CodeQL analysis is missing',
  async (category, row) => {
    const fetchRequest = jest.fn().mockResolvedValueOnce(jsonResponse([
      ...analyses.filter(analysis => analysis !== row), { ...row, tool: { name: 'Other scanner' } },
    ]));
    await expect(countOpenAlerts(env, fetchRequest)).rejects.toThrow(`Missing valid CodeQL analysis for ${category}`);
    expect(fetchRequest).toHaveBeenCalledTimes(1);
  });

test.each([
  ['changed SHA', [{ ...analyses[0], id: 103, commit_sha: 'b'.repeat(40) }, ...analyses], 'does not match GITHUB_SHA'],
  ['changed ID on the same SHA', [{ ...analyses[1], id: 103 }, ...analyses], 'changed while reading open alerts'],
  ['missing category', [analyses[0]], 'Missing valid CodeQL analysis for /language:actions'],
  ['wrong ref', [analyses[0], { ...analyses[1], ref: 'refs/heads/dev' }], 'Missing valid CodeQL analysis'],
  ['invalid ID', [analyses[0], { ...analyses[1], id: null }], 'Missing valid CodeQL analysis'],
])('fails closed on the post-pagination analysis read with %s', async (_case, after, message) => {
  const fetchRequest = scanResponses([])
    .mockResolvedValueOnce(jsonResponse(analyses))
    .mockResolvedValueOnce(jsonResponse([]))
    .mockResolvedValueOnce(jsonResponse(after));
  await expect(countOpenAlerts(env, fetchRequest)).rejects.toThrow(message);
  expect(fetchRequest).toHaveBeenCalledTimes(3);
});

test.each([
  [() => new Response('details withheld', { status: 403 }), 'HTTP 403'],
  [() => new Response('invalid JSON'), 'invalid JSON'],
  [() => jsonResponse({ data: [] }), 'invalid analysis list'],
])('fails closed on invalid analyses before and after reading alerts (case %#)', async (response, message) => {
  await expect(countOpenAlerts(env, jest.fn().mockImplementationOnce(async () => response()))).rejects.toThrow(message);
  const fetchRequest = jest.fn()
    .mockResolvedValueOnce(jsonResponse(analyses))
    .mockResolvedValueOnce(jsonResponse([]))
    .mockImplementationOnce(async () => response());
  await expect(countOpenAlerts(env, fetchRequest)).rejects.toThrow(message);
  expect(fetchRequest).toHaveBeenCalledTimes(3);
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
