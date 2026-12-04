const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

describe('edge smoke local execution control', () => {
  test('native smoke failure classifier exposes only fixed response-shape classes', () => {
    const ts = require('typescript');
    for (const file of ['scripts/qa/smoke-edge.js']) {
      const source = fs.readFileSync(path.resolve(process.cwd(), file), 'utf8');
      const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
      const matches = [];
      const visit = node => {
        if (ts.isFunctionDeclaration(node) && node.name?.text === 'classifyApiCallerFailure') matches.push(node);
        ts.forEachChild(node, visit);
      };
      visit(ast);
      expect(matches).toHaveLength(1);
      const classify = new Function(matches[0].getText(ast) + '; return classifyApiCallerFailure;')();
      const secret = 'secret-token-should-never-escape';
      for (const [body, expected] of [
        [null, 'non_object_response'],
        [secret, 'non_object_response'],
        [{ error: 'Server missing EDGE_INTERNAL_CALLER_ROLES', token: secret }, 'missing_internal_caller_roles'],
        [{ status: 500, completed: false, body: null, error: secret }, 'caught_handler_exception'],
        [{ code: secret, message: secret }, 'runtime_code_response'],
        [{ error: secret }, 'unclassified_object_response'],
      ]) {
        expect(classify(body)).toBe(expected);
        expect(classify(body)).not.toContain(secret);
      }
    }
  });

  describe('hosted webhook smoke preflight', () => {
    const origin = 'https://console.example.test';
    const url = 'https://edge.example.test/functions/v1/webhook-receiver';
    const requestedHeaders = 'authorization, content-type, x-webhook-token, idempotency-key, x-signature, apikey, x-client-info, x-correlation-id';
    const allowed = {
      'access-control-allow-origin': origin,
      'access-control-allow-headers': requestedHeaders,
      'access-control-allow-methods': 'POST, OPTIONS',
    };

    function probe(fetchWithRetries) {
      const ts = require('typescript');
      const file = path.resolve(process.cwd(), 'scripts/qa/smoke-edge.js');
      const ast = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
      const names = ['assertStatus', 'toJson', 'checkWebhookPreflight'];
      const source = ast.statements.filter(node => names.includes(node.name?.text)
        || (ts.isVariableStatement(node) && names.includes(node.declarationList.declarations[0].name.getText(ast))));
      expect(source).toHaveLength(names.length);
      return new Function('fetchWithRetries', source.map(node => node.getText(ast)).join('\n')
        + '\nreturn checkWebhookPreflight;')(fetchWithRetries);
    }

    test('checks both browser OPTIONS requests through the same hosted gateway', async () => {
      const fetch = jest.fn()
        .mockResolvedValueOnce(new Response(null, { status: 204, headers: allowed }))
        .mockResolvedValueOnce(Response.json({ code: 'cors_request_denied' }, { status: 403 }));

      await expect(probe(fetch)(url, origin, false)).resolves.toEqual({ allowed: 204, denied: 403 });
      expect(fetch).toHaveBeenCalledTimes(2);
      for (const [index, requestOrigin] of [origin, 'https://unlisted.example.invalid'].entries()) {
        expect(fetch).toHaveBeenNthCalledWith(index + 1, url, {
          method: 'OPTIONS',
          redirect: 'error',
          headers: {
            origin: requestOrigin,
            'access-control-request-method': 'POST',
            'access-control-request-headers': requestedHeaders,
          },
        });
      }
    });

    test.each([
      ['access-control-allow-origin', '*', 'configured Console V2 origin'],
      ['access-control-allow-headers', requestedHeaders.replace('x-client-info', 'x-client-info-other'), 'allow-header x-client-info'],
      ['access-control-allow-methods', 'NOTPOST, OPTIONS', 'allow-method POST'],
      ['access-control-allow-methods', 'POST, *', 'wildcard permission'],
    ])('rejects an invalid gateway response header %s (%s)', async (name, value, reason) => {
      const fetch = jest.fn().mockResolvedValue(new Response(null, {
        status: 204, headers: { ...allowed, [name]: value },
      }));

      await expect(probe(fetch)(url, origin, false)).rejects.toThrow(reason);
    });

    test('rejects a denied-origin response that grants CORS permission', async () => {
      const fetch = jest.fn()
        .mockResolvedValueOnce(new Response(null, { status: 204, headers: allowed }))
        .mockResolvedValueOnce(Response.json({ code: 'cors_request_denied' }, {
          status: 403, headers: { 'access-control-allow-origin': '*' },
        }));

      await expect(probe(fetch)(url, origin, false)).rejects.toThrow('without CORS permissions');
    });
  });

  test('requires native JWT admission and an exact nonclaimable probe envelope', () => {
    const source = fs.readFileSync(
      path.resolve(process.cwd(), 'scripts/qa/smoke-edge.js'),
      'utf8',
    );
    expect(source).toContain('const probeJobId = crypto.randomUUID();');
    expect(source).toContain('api-caller expected nonclaimable envelope; response omitted');
    expect(source).not.toContain('JSON.stringify(apiCallerBody)');
    expect(source).not.toContain('body: apiCallerBody');
    expect(source).toContain("apiCallerBody?.result?.body?.reason !== 'job_not_claimable'");
    expect(source).toContain("assertStatus(forged.status, 401, 'api-caller forged JWT')");
    expect(source).toContain("assertHandlerReached(res, 'api-gateway')");
    expect(source).toContain("assertHandlerReached(res, 'webhook-receiver')");
    expect(source).not.toContain("job_id: '00000000-0000-0000-0000-000000000000'");
    expect(source).not.toContain('[200, 502, 500]');
    expect(source).not.toContain('422');
  });

  test('explicit local smoke opt-in survives an authoritative env-file overlay', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'masarx-edge-smoke-'));
    const envFile = path.join(tempDir, '.env.local');
    fs.writeFileSync(
      envFile,
      [
        'RUN_LOCAL_EDGE_TESTS=false',
        'SUPABASE_URL=http://127.0.0.1:1',
      ].join('\n'),
    );

    try {
      const result = spawnSync(
        process.execPath,
        [path.resolve(process.cwd(), 'scripts/qa/smoke-edge.js')],
        {
          cwd: process.cwd(),
          encoding: 'utf8',
          timeout: 10000,
          windowsHide: true,
          env: {
            PATH: process.env.PATH,
            SystemRoot: process.env.SystemRoot,
            ENV_FILE: envFile,
            ENV_FILE_OVERRIDE: '1',
            RUN_LOCAL_EDGE_TESTS: 'true',
            EDGE_SMOKE_RETRIES: '1',
            EDGE_SMOKE_TIMEOUT_MS: '1000',
          },
        },
      );

      expect(result.error).toBeUndefined();
      expect(result.status).toBe(1);
      expect(result.stdout).not.toContain('Skipping local edge smoke');
      expect(result.stderr).toContain('[load-env] Using explicit ENV_FILE=');
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test('required local smoke fails closed when it is not enabled', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'masarx-edge-smoke-required-'));
    const envFile = path.join(tempDir, '.env.local');
    fs.writeFileSync(
      envFile,
      [
        'RUN_LOCAL_EDGE_TESTS=false',
        'SUPABASE_URL=http://127.0.0.1:1',
      ].join('\n'),
    );

    try {
      const result = spawnSync(
        process.execPath,
        [path.resolve(process.cwd(), 'scripts/qa/smoke-edge.js')],
        {
          cwd: process.cwd(),
          encoding: 'utf8',
          timeout: 10000,
          windowsHide: true,
          env: {
            PATH: process.env.PATH,
            SystemRoot: process.env.SystemRoot,
            ENV_FILE: envFile,
            ENV_FILE_OVERRIDE: '1',
            RUN_LOCAL_EDGE_TESTS: 'false',
            EDGE_SMOKE_REQUIRED: '1',
          },
        },
      );

      expect(result.error).toBeUndefined();
      expect(result.status).toBe(1);
      expect(result.stdout).not.toContain('Skipping local edge smoke');
      expect(result.stderr).toContain('Local edge smoke is required');
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
