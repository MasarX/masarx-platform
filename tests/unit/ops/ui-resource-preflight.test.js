jest.mock('../../../scripts/utils/load-env', () => ({
  loadEnv: jest.fn(),
}));

const fs = require('fs');
const path = require('path');
const {
  parseArgs,
  readPositiveInt,
  runUiResourcePreflight,
} = require('../../../scripts/ops/gates/ui-resource-preflight');

describe('ui-resource-preflight', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    jest.spyOn(global, 'fetch');
    process.env = {
      ...originalEnv,
      CONSOLE_BASE_URL: 'https://unjijvxjrwurjgsnokovrvom.example.invalid',
      PORTAL_BASE_URL: 'https://hrorzpuminkttynstpljzjuu.example.invalid',
      DEPLOY_UI_READY_MAX_WAIT_MS: '20000',
      DEPLOY_UI_READY_RETRY_DELAY_MS: '4000',
      UI_SURFACE_SMOKE_MAX_ATTEMPTS: '9',
      DEPLOY_UI_READY_REQUEST_TIMEOUT_MS: '12000',
    };
  });

  afterEach(() => {
    jest.restoreAllMocks();
    process.env = originalEnv;
  });

  test('parseArgs accepts summary-out flags', () => {
    expect(parseArgs(['--summary-out', 'tmp/ui-resource-preflight.json'])).toEqual({
      'summary-out': 'tmp/ui-resource-preflight.json',
    });
  });

  test('readPositiveInt falls back on invalid values', () => {
    process.env.TEST_POSITIVE_INT = 'invalid';
    expect(readPositiveInt('TEST_POSITIVE_INT', 42)).toBe(42);
  });

  test('writes ready summary when ui smoke succeeds', async () => {
    const summaryPath = path.join(process.cwd(), '.tmp', 'tests', 'ui-resource-preflight.json');
    fs.rmSync(summaryPath, { force: true });
    global.fetch.mockImplementation(async () => new Response('<html>' + 'x'.repeat(250)));

    const result = await runUiResourcePreflight({
      argv: ['--summary-out', summaryPath],
    });

    expect(global.fetch.mock.calls.map(([url]) => url)).toEqual([
      process.env.CONSOLE_BASE_URL + '/',
      process.env.PORTAL_BASE_URL + '/',
    ]);
    expect(result.summary.results.map(row => row.attempts)).toEqual([1, 1]);
    expect(result.summary).toMatchObject({ request_timeout_ms: 12000, max_attempts: 1, retry_delay_ms: 0 });
    expect(result.summary.status).toBe('passed');
    expect(result.summary.ui_state).toBe('ready');
    expect(result.summary.full_gate_ran).toBe(false);
    expect(fs.existsSync(summaryPath)).toBe(true);
  });

  test('classifies unavailable hosted resources before full gate runs', async () => {
    const summaryPath = path.join(process.cwd(), '.tmp', 'tests', 'ui-resource-preflight-failed.json');
    fs.rmSync(summaryPath, { force: true });
    global.fetch.mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockImplementation(async () => new Response('<html>' + 'x'.repeat(250)));

    await expect(runUiResourcePreflight({
      argv: ['--summary-out', summaryPath],
    })).rejects.toMatchObject({
      summary: expect.objectContaining({
        status: 'failed',
        failure_class: 'resource-unavailable',
        full_gate_ran: false,
      }),
    });

    const payload = JSON.parse(fs.readFileSync(summaryPath, 'utf8'));
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(payload.failure_class).toBe('resource-unavailable');
    expect(payload.matched_text).toContain('console returned HTTP 503');
    expect(payload.max_attempts).toBe(1);
    expect(payload.retry_delay_ms).toBe(0);
  });

  test('fails on a redirect loop without making a second probe', async () => {
    global.fetch.mockRejectedValue(new Error('fetch failed', { cause: new Error('redirect count exceeded') }));
    await expect(runUiResourcePreflight({
      argv: ['--summary-out', '.tmp/tests/ui-preflight-redirect.json'],
    })).rejects.toMatchObject({
      summary: expect.objectContaining({ matched_text: 'fetch failed' }),
      originalError: expect.objectContaining({ message: expect.stringContaining('redirect count exceeded') }),
    });
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });
});
