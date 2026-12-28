const { spawnSync } = require('node:child_process');
const { mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { cloudflareApi } = require('../../../config/ci/managed-hosting.json');
const { buildStaticSecurityHeaders } = require('../../../apps/shared/security-headers');
const { buildWebHealthResponse } = require('../../../apps/shared/web-health.ts');
const consoleHealthRoute = require('../../../apps/console/app/healthz/route.ts');
const portalHealthRoute = require('../../../apps/portal/app/healthz/route.ts');
const { buildHeaders } = require('../../../scripts/frontend/build-landing.js');
const {
  restorePagesDeployment,
  verifyAndRollback,
} = require('../../../scripts/deploy/post-deploy-verify.cjs');

const root = resolve(__dirname, '../../..');
const account = 'a'.repeat(32);
const previousId = '11111111-1111-4111-8111-111111111111';
const candidateId = '22222222-2222-4222-8222-222222222222';
const rollbackId = '33333333-3333-4333-8333-333333333333';

let consoleV2Worker;

beforeAll(async () => {
  ({ default: consoleV2Worker } = await import('../../../tooling/apps/console-v2-worker/index.mjs'));
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('Web and worker /healthz readiness endpoints', () => {
  const validEnv = {
    NEXT_PUBLIC_SUPABASE_URL: 'https://aaaaaaaaaaaaaaaaaaaa.supabase.co',
    NEXT_PUBLIC_SUPABASE_ANON_KEY: 'sb_publishable_fixture',
  };

  test.each([
    ['console', consoleHealthRoute],
    ['portal', portalHealthRoute],
  ])('%s /healthz returns 200 JSON on GET and empty 200 on HEAD when configured', async (service, route) => {
    const prevUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const prevKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    process.env.NEXT_PUBLIC_SUPABASE_URL = validEnv.NEXT_PUBLIC_SUPABASE_URL;
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = validEnv.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    try {
      const getRes = route.GET();
      expect(getRes.status).toBe(200);
      expect(getRes.headers.get('cache-control')).toBe('no-store');
      expect(getRes.headers.get('content-type')).toBe('application/json; charset=utf-8');
      expect(getRes.headers.get('x-content-type-options')).toBe('nosniff');
      await expect(getRes.json()).resolves.toEqual({ ok: true, service });

      const headRes = route.HEAD();
      expect(headRes.status).toBe(200);
      expect(headRes.headers.get('cache-control')).toBe('no-store');
      expect(await headRes.text()).toBe('');
    } finally {
      if (prevUrl === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
      else process.env.NEXT_PUBLIC_SUPABASE_URL = prevUrl;
      if (prevKey === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
      else process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = prevKey;
    }
  });

  test.each([
    ['missing URL', { NEXT_PUBLIC_SUPABASE_ANON_KEY: validEnv.NEXT_PUBLIC_SUPABASE_ANON_KEY }],
    ['missing anon key', { NEXT_PUBLIC_SUPABASE_URL: validEnv.NEXT_PUBLIC_SUPABASE_URL }],
    ['credentialed URL', { ...validEnv, NEXT_PUBLIC_SUPABASE_URL: 'https://user:pass@example.invalid' }],
    ['non-http URL', { ...validEnv, NEXT_PUBLIC_SUPABASE_URL: 'ftp://example.invalid' }],
  ])('buildWebHealthResponse fails closed with 503 on %s', async (_label, env) => {
    const res = buildWebHealthResponse('console', 'GET', env);
    expect(res.status).toBe(503);
    expect(res.headers.get('cache-control')).toBe('no-store');
    await expect(res.json()).resolves.toEqual({ ok: false, service: 'console' });
  });

  test('console-v2 worker /healthz returns 200 when bindings are configured and 503 when missing', async () => {
    const origin = 'https://console-v2.example.test';
    const workerEnv = {
      DEV_ORIGIN: origin,
      SUPABASE_URL: 'https://aaaaaaaaaaaaaaaaaaaa.supabase.co',
      NONCE_PLACEHOLDER: 'nonce-placeholder',
      ASSETS: { fetch: jest.fn() },
    };

    const getRes = await consoleV2Worker.fetch(new Request(`${origin}/healthz`, { method: 'GET' }), workerEnv);
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get('cache-control')).toBe('no-store');
    expect(getRes.headers.get('content-type')).toBe('application/json; charset=utf-8');
    for (const { key, value } of buildStaticSecurityHeaders()) {
      expect(getRes.headers.get(key)).toBe(value);
    }
    await expect(getRes.json()).resolves.toEqual({ ok: true, service: 'console-v2' });
    expect(workerEnv.ASSETS.fetch).not.toHaveBeenCalled();

    const headRes = await consoleV2Worker.fetch(new Request(`${origin}/healthz`, { method: 'HEAD' }), workerEnv);
    expect(headRes.status).toBe(200);
    expect(await headRes.text()).toBe('');

    const brokenRes = await consoleV2Worker.fetch(
      new Request(`${origin}/healthz`, { method: 'GET' }),
      { ...workerEnv, SUPABASE_URL: '' },
    );
    expect(brokenRes.status).toBe(503);
    await expect(brokenRes.json()).resolves.toEqual({ ok: false, service: 'console-v2' });

    const wrongOrigin = await consoleV2Worker.fetch(
      new Request('https://other.example.test/healthz', { method: 'GET' }),
      workerEnv,
    );
    expect(wrongOrigin.status).toBe(404);
  });

  test('landing build emits /healthz JSON artifact and no-store JSON header rule', () => {
    const headers = buildHeaders({ isDev: false });
    expect(headers).toContain('/healthz\n  ! Cache-Control\n  Cache-Control: no-store\n  Content-Type: application/json; charset=utf-8');

    const outDir = mkdtempSync(join(tmpdir(), 'landing-healthz-'));
    try {
      const res = spawnSync(process.execPath, [join(root, 'scripts/frontend/build-landing.js'), '--out', outDir], {
        cwd: root,
        encoding: 'utf8',
        env: {
          ...process.env,
          DEPLOY_ENV: 'dev',
          NEXT_PUBLIC_SUPABASE_URL: 'https://aaaaaaaaaaaaaaaaaaaa.supabase.co',
          NEXT_PUBLIC_SUPABASE_ANON_KEY: 'sb_publishable_fixture',
        },
      });
      expect(res.status).toBe(0);
      const body = JSON.parse(readFileSync(join(outDir, 'healthz'), 'utf8'));
      expect(body).toEqual({ ok: true, service: 'landing' });
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });
});

describe('restorePagesDeployment', () => {
  test('restores the previous Pages deployment and confirms canonical_deployment readback', async () => {
    const cf = jest.fn()
      .mockResolvedValueOnce({ canonical_deployment: { id: candidateId } })
      .mockResolvedValueOnce({ id: previousId })
      .mockResolvedValueOnce({ canonical_deployment: { id: previousId } });

    await expect(restorePagesDeployment({ previous: previousId, candidate: candidateId }, cf))
      .resolves.toBe('restored');
    expect(cf.mock.calls).toEqual([
      [''],
      [`/deployments/${previousId}/rollback`, 'POST'],
      [''],
    ]);
  });

  test('returns unchanged when previous is already active and fails closed on drift or unconfirmed readback', async () => {
    const alreadyActive = jest.fn().mockResolvedValueOnce({ canonical_deployment: { id: previousId } });
    await expect(restorePagesDeployment({ previous: previousId, candidate: candidateId }, alreadyActive))
      .resolves.toBe('unchanged');

    const drifted = jest.fn().mockResolvedValueOnce({ canonical_deployment: { id: rollbackId } });
    await expect(restorePagesDeployment({ previous: previousId, candidate: candidateId }, drifted))
      .rejects.toThrow('Active Pages deployment changed');

    const unconfirmed = jest.fn()
      .mockResolvedValueOnce({ canonical_deployment: { id: candidateId } })
      .mockResolvedValueOnce({ id: previousId })
      .mockResolvedValueOnce({ canonical_deployment: { id: candidateId } });
    await expect(restorePagesDeployment({ previous: previousId, candidate: candidateId }, unconfirmed))
      .rejects.toThrow('Could not confirm the restored Pages deployment');
  });
});

describe('verifyAndRollback', () => {
  const origins = {
    console: 'https://console-dev.example.invalid',
    portal: 'https://portal-dev.example.invalid',
    'console-v2': 'https://console-v2-dev.example.invalid',
    landing: 'https://dev.landing-fixture.pages.dev',
    ingress: 'https://ingress-dev.example.workers.dev',
    database: 'https://aaaaaaaaaaaaaaaaaaaa.supabase.co',
  };

  function makePlan(envName = 'dev') {
    return {
      envName,
      surfaces: [
        {
          surface: 'console',
          origin: origins.console,
          rollback: {
            kind: 'vercel-alias',
            surface: 'console',
            previous: 'dpl_prev_console',
            candidate: 'dpl_cand_console',
            orgId: 'team_fixture',
            projectId: 'prj_console',
            token: 'vercel-token',
          },
        },
        {
          surface: 'console-v2',
          origin: origins['console-v2'],
          rollback: {
            kind: 'worker',
            name: 'console-v2-dev',
            accountId: account,
            token: 'cf-token',
            previous: previousId,
            candidate: candidateId,
          },
        },
        {
          surface: 'landing',
          origin: origins.landing,
          rollback: {
            kind: 'pages',
            projectName: 'landing-fixture',
            accountId: account,
            token: 'cf-token',
            previous: previousId,
            candidate: candidateId,
          },
        },
        {
          surface: 'ingress',
          origin: origins.ingress,
          ingress: {
            name: 'ingress-dev',
            accountId: account,
            token: 'cf-token',
            candidate: candidateId,
            expectedCrons: ['* * * * *'],
          },
          rollback: {
            kind: 'worker',
            name: 'ingress-dev',
            accountId: account,
            token: 'cf-token',
            previous: previousId,
            candidate: candidateId,
            previousCrons: ['* * * * *'],
          },
        },
        {
          surface: 'database',
          origin: origins.database,
          apiKey: 'sb_publishable_fixture',
        },
      ],
      edgeSmoke: {
        projectRef: 'a'.repeat(20),
        anonKey: 'sb_publishable_fixture',
        origins: { landing: origins.landing, tracking: origins.landing },
      },
    };
  }

  test('passes all surfaces and edge smoke without rolling back and writes summary', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'post-deploy-verify-'));
    const summaryPath = join(dir, 'summary.md');
    const log = { log: jest.fn(), error: jest.fn() };
    const cfResp = result => Response.json({ success: true, result });

    const request = jest.fn(async (url) => {
      const href = String(url);
      if (href === `${cloudflareApi}/accounts/${account}/workers/scripts/ingress-dev/deployments`) {
        return cfResp({ deployments: [{ versions: [{ version_id: candidateId, percentage: 100 }] }] });
      }
      if (href === `${cloudflareApi}/accounts/${account}/workers/scripts/ingress-dev/schedules`) {
        return cfResp({ schedules: [{ cron: '* * * * *' }] });
      }
      if (href.endsWith('/healthz')) return Response.json({ ok: true });
      if (href.endsWith('/auth/v1/health')) return new Response('ok', { status: 200 });
      return new Response('<html>ok</html>', { status: 200 });
    });
    const runEdgeSmoke = jest.fn(async () => [{ name: 'api-gateway', outcome: 'PASS', status: 401 }]);

    try {
      const result = await verifyAndRollback(makePlan('dev'), {
        request,
        wait: jest.fn(),
        concurrency: 2,
        summaryPath,
        log,
        runEdgeSmoke,
      });
      expect(result.ok).toBe(true);
      expect(result.rollbackOutcomes.size).toBe(0);
      expect(runEdgeSmoke).toHaveBeenCalledTimes(1);
      const summary = readFileSync(summaryPath, 'utf8');
      expect(summary).toContain('| console | passed | not-needed |');
      expect(summary).toContain('| console-v2 | passed | not-needed |');
      expect(summary).toContain('| edge-smoke | passed | not-needed |');
      expect(summary).toContain('| ingress | passed | not-needed |');
      expect(summary).toContain('| landing | passed | not-needed |');
      expect(summary).toContain('| database | passed | not-needed |');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('automatically rolls back all rollback-capable surfaces on smoke breach and verifies restored health', async () => {
    const log = { log: jest.fn(), error: jest.fn() };
    const cfResp = result => Response.json({ success: true, result });
    const state = {
      consoleAlias: 'dpl_cand_console',
      consoleV2Version: candidateId,
      ingressVersion: candidateId,
      landingDeployment: candidateId,
    };

    const request = jest.fn(async (url, init = {}) => {
      const parsed = new URL(String(url));
      const method = (init.method || 'GET').toUpperCase();

      // Vercel alias API
      if (parsed.origin === 'https://api.vercel.com') {
        if (parsed.pathname.includes('/domains/')) {
          return Response.json({ name: 'console-dev.example.invalid', projectId: 'prj_console', verified: true });
        }
        if (parsed.pathname.startsWith('/v4/aliases/')) {
          return Response.json({ alias: 'console-dev.example.invalid', projectId: 'prj_console', deploymentId: state.consoleAlias });
        }
        if (parsed.pathname.startsWith('/v13/deployments/')) {
          return Response.json({ id: 'dpl_prev_console', projectId: 'prj_console', readyState: 'READY', target: 'preview' });
        }
        if (parsed.pathname === '/v2/deployments/dpl_prev_console/aliases' && method === 'POST') {
          state.consoleAlias = 'dpl_prev_console';
          return Response.json({ alias: 'console-dev.example.invalid' });
        }
      }

      // Cloudflare Worker & Pages API
      if (parsed.href.startsWith(`${cloudflareApi}/accounts/${account}/workers/scripts/`)) {
        const isConsoleV2 = parsed.pathname.includes('/scripts/console-v2-dev/');
        const key = isConsoleV2 ? 'consoleV2Version' : 'ingressVersion';
        if (parsed.pathname.endsWith('/deployments') && method === 'GET') {
          return cfResp({ deployments: [{ versions: [{ version_id: state[key], percentage: 100 }] }] });
        }
        if (parsed.pathname.endsWith('/deployments') && method === 'POST') {
          state[key] = previousId;
          return cfResp({ id: rollbackId });
        }
        if (parsed.pathname.endsWith(`/deployments/${rollbackId}`) && method === 'GET') {
          return cfResp({ id: rollbackId, versions: [{ version_id: previousId, percentage: 100 }] });
        }
        if (parsed.pathname.endsWith('/schedules') && method === 'GET') {
          return cfResp({ schedules: [{ cron: '* * * * *' }] });
        }
      }
      if (parsed.pathname === `/client/v4/accounts/${account}/pages/projects/landing-fixture` && method === 'GET') {
        return cfResp({ canonical_deployment: { id: state.landingDeployment } });
      }
      if (parsed.pathname === `/client/v4/accounts/${account}/pages/projects/landing-fixture/deployments/${previousId}/rollback` && method === 'POST') {
        state.landingDeployment = previousId;
        return cfResp({ id: previousId });
      }

      // Simulate console-v2 smoke breach on '/' while candidate is active; restored previous lacks /healthz (404) but serves '/'
      if (parsed.origin === origins['console-v2']) {
        if (state.consoleV2Version === candidateId && parsed.pathname === '/') {
          return new Response('broken', { status: 503 });
        }
        if (state.consoleV2Version === previousId && parsed.pathname === '/healthz') {
          return new Response(null, { status: 404 });
        }
      }

      if (parsed.pathname === '/healthz') return Response.json({ ok: true });
      if (parsed.pathname === '/auth/v1/health') return new Response('ok', { status: 200 });
      return new Response('<html>ok</html>', { status: 200 });
    });

    const result = await verifyAndRollback(makePlan('dev'), {
      request,
      wait: jest.fn(),
      concurrency: 2,
      log,
      runEdgeSmoke: jest.fn(async () => [{ name: 'api-gateway', outcome: 'PASS', status: 401 }]),
    });

    expect(result.ok).toBe(false);
    expect(result.healthResults.get('console-v2')).toEqual({ ok: false, reason: 'http-503' });
    expect(Object.fromEntries(result.rollbackOutcomes)).toEqual({
      console: 'restored',
      'console-v2': 'restored',
      landing: 'restored',
      ingress: 'restored',
      database: 'unavailable',
    });
    expect(state).toEqual({
      consoleAlias: 'dpl_prev_console',
      consoleV2Version: previousId,
      ingressVersion: previousId,
      landingDeployment: previousId,
    });
  });

  test('keeps production rollback owner-gated unless PROD_ROLLBACK_APPROVED is explicitly granted', async () => {
    const log = { log: jest.fn(), error: jest.fn() };
    const request = jest.fn(async (url) => {
      const parsed = new URL(String(url));
      if (parsed.origin === origins.console && parsed.pathname === '/healthz') {
        return new Response('down', { status: 503 });
      }
      if (parsed.pathname.endsWith('/deployments')) {
        return Response.json({ success: true, result: { deployments: [{ versions: [{ version_id: candidateId, percentage: 100 }] }] } });
      }
      if (parsed.pathname.endsWith('/schedules')) {
        return Response.json({ success: true, result: { schedules: [{ cron: '* * * * *' }] } });
      }
      if (parsed.pathname === '/healthz') return Response.json({ ok: true });
      if (parsed.pathname === '/auth/v1/health') return new Response('ok', { status: 200 });
      return new Response('<html>ok</html>', { status: 200 });
    });

    const result = await verifyAndRollback(makePlan('prod'), {
      request,
      wait: jest.fn(),
      prodRollbackApproved: false,
      log,
      runEdgeSmoke: jest.fn(async () => [{ name: 'api-gateway', outcome: 'PASS', status: 401 }]),
    });

    expect(result.ok).toBe(false);
    expect(Object.fromEntries(result.rollbackOutcomes)).toEqual({
      console: 'owner-approval-required',
      'console-v2': 'owner-approval-required',
      landing: 'owner-approval-required',
      ingress: 'owner-approval-required',
      database: 'unavailable',
    });
    // No POST mutation calls should have been made to Vercel or Cloudflare
    expect(request.mock.calls.some(([, init]) => (init?.method || 'GET').toUpperCase() === 'POST')).toBe(false);
  });

  test('fails closed on invalid environment or empty surfaces', async () => {
    await expect(verifyAndRollback({ envName: 'qa', surfaces: [] })).rejects.toThrow('Invalid deployment verification environment');
    const log = { log: jest.fn(), error: jest.fn() };
    const empty = await verifyAndRollback({ envName: 'dev', surfaces: [] }, { log });
    expect(empty.ok).toBe(false);
    expect(log.error).toHaveBeenCalledWith('post-deploy health=no-surfaces');
  });
});
