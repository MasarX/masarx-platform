const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createHash, randomBytes, webcrypto } = require('node:crypto');
const { pathToFileURL } = require('node:url');
const { transformSync } = require('esbuild');

const repoRoot = path.resolve(__dirname, '../../..');
const functionsRoot = path.join(repoRoot, 'supabase/functions');
const dispatcherPath = path.join(repoRoot, 'config/ops/images/dev-runtime/edge-dispatcher.mjs');
const registryPath = path.join(repoRoot, 'config/edge/functions.json');

const HOSTED_ORIGIN = 'https://console-v2.example.test';
const EVIL_ORIGIN = 'https://evil.example.test';
const LOCAL_ORIGIN = 'http://127.0.0.1:5175';

const AUTHENTICATED_BROWSER_FUNCTIONS = [
  { name: 'support-case-files', method: 'POST', allowedMethods: ['POST', 'OPTIONS'], missingAuthStatus: 401 },
  { name: 'ui-resource-download', method: 'GET', allowedMethods: ['GET', 'POST', 'OPTIONS'], missingAuthStatus: 401 },
  { name: 'label-designer-assets', method: 'POST', allowedMethods: ['POST', 'OPTIONS'], missingAuthStatus: 403 },
  { name: 'fieldops-reassignment-request', method: 'POST', allowedMethods: ['POST', 'OPTIONS'], missingAuthStatus: 401 },
  { name: 'user-password-reset', method: 'POST', allowedMethods: ['POST', 'OPTIONS'], missingAuthStatus: 401 },
  { name: 'integration-plugin-studio', method: 'POST', allowedMethods: ['POST', 'OPTIONS'], missingAuthStatus: 401 },
  { name: 'resource-import-studio', method: 'POST', allowedMethods: ['POST', 'OPTIONS'], missingAuthStatus: 401 },
  { name: 'tenant-signup-console-request', method: 'POST', allowedMethods: ['POST', 'OPTIONS'], missingAuthStatus: 401 },
  { name: 'tenant-user-invite', method: 'POST', allowedMethods: ['POST', 'OPTIONS'], missingAuthStatus: 401 },
  { name: 'tenant-signup-review', method: 'POST', allowedMethods: ['POST', 'OPTIONS'], missingAuthStatus: 401 },
  { name: 'organization-profile', method: 'POST', allowedMethods: ['POST', 'OPTIONS'], missingAuthStatus: 401 },
  { name: 'integration-connection-oauth', method: 'POST', allowedMethods: ['POST', 'OPTIONS'], missingAuthStatus: 403 },
];

const compiledCache = new Map();

function loadEdgeHandler(functionName, envRef) {
  const createClient = jest.fn(() => {
    throw new Error('Unexpected database call before CORS validation');
  });
  let handler;
  const sandbox = vm.createContext({
    Request,
    Response,
    Headers,
    URL,
    URLSearchParams,
    Blob,
    File,
    FormData,
    TextEncoder,
    TextDecoder,
    Uint8Array,
    ArrayBuffer,
    AbortController,
    AbortSignal,
    DOMException,
    performance,
    setTimeout,
    clearTimeout,
    btoa,
    atob,
    crypto: webcrypto,
    fetch: async () => {
      throw new Error('Unexpected network call');
    },
    console: { log() {}, warn() {}, error() {}, info() {} },
    Deno: {
      env: { get: (key) => envRef.current[key] },
      serve: (fn) => {
        handler = fn;
      },
    },
  });

  const moduleCache = new Map();
  const loadFile = (filename) => {
    const resolved = path.resolve(filename);
    if (moduleCache.has(resolved)) return moduleCache.get(resolved).exports;
    const mod = { exports: {} };
    moduleCache.set(resolved, mod);
    if (!compiledCache.has(resolved)) {
      compiledCache.set(
        resolved,
        transformSync(fs.readFileSync(resolved, 'utf8'), {
          loader: resolved.endsWith('.ts') ? 'ts' : 'js',
          format: 'cjs',
          target: 'es2022',
        }).code,
      );
    }
    const code = compiledCache.get(resolved);
    vm.runInContext(`(function(require,module,exports){\n${code}\n})`, sandbox, {
      filename: resolved,
      timeout: 2000,
    })(
      (specifier) => {
        if (specifier.startsWith('npm:@supabase/')) return { createClient };
        if (specifier.startsWith('npm:')) return { default: {}, DOMParser: class {} };
        if (specifier === './_vendor/exceljs.mjs') return { Workbook: class {} };
        if (specifier.startsWith('./_shared/')) {
          return loadFile(path.join(functionsRoot, '_shared', specifier.slice('./_shared/'.length)));
        }
        if (specifier.startsWith('../_shared/')) {
          return loadFile(path.join(functionsRoot, '_shared', specifier.slice('../_shared/'.length)));
        }
        if (specifier.startsWith('.')) {
          return loadFile(path.resolve(path.dirname(resolved), specifier));
        }
        throw new Error(`Unexpected import in ${functionName}: ${specifier}`);
      },
      mod,
      mod.exports,
    );
    return mod.exports;
  };

  loadFile(path.join(functionsRoot, functionName, 'index.ts'));
  if (!handler) throw new Error(`Handler did not register Deno.serve for ${functionName}`);
  return { handler, createClient };
}

describe('authenticated Edge function CORS boundary', () => {
  test('removes unrestricted buildCorsHeaders from shared CORS helper and forbids raw origin reflection across all functions', () => {
    const corsSource = fs.readFileSync(path.join(functionsRoot, '_shared/cors.mjs'), 'utf8');
    expect(corsSource).not.toContain('export const buildCorsHeaders');
    expect(corsSource).not.toContain('normalizeOrigin');

    const functionDirs = fs
      .readdirSync(functionsRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name !== '_shared' && !entry.name.startsWith('.'));

    for (const entry of functionDirs) {
      const indexFile = path.join(functionsRoot, entry.name, 'index.ts');
      if (!fs.existsSync(indexFile)) continue;
      const source = fs.readFileSync(indexFile, 'utf8');
      expect(source).not.toMatch(/["']access-control-allow-origin["']\s*:\s*[^,\n]*(?:req\.headers\.get\(["']origin["']\)|origin\s*(?:\?\.trim\(\)\s*)?(?:\|\||\?\?)\s*["']\*["'])/i);
      expect(source).not.toMatch(/import\s*\{[^}]*\bbuildCorsHeaders\b[^}]*\}\s*from\s*["']\.\.?\/_shared\/cors\.mjs["']/);
    }
  });

  test('DEV edge dispatcher forwards hosted and local CORS allowlists so real workers allow loopback preflights', async () => {
    const { createDispatcher } = await import(pathToFileURL(dispatcherPath).href);
    global.crypto ??= webcrypto;
    const rawRegistry = fs.readFileSync(registryPath);
    const inventory = 'sha256:' + createHash('sha256').update(rawRegistry).digest('hex');
    const commit = 'a'.repeat(40);
    const handlers = new Map();
    const dispatch = await createDispatcher({
      rawRegistry,
      release: { commit, inventory },
      env: {
        JWT_SECRET: randomBytes(32).toString('hex'),
        MASARX_RELEASE_SHA: commit,
        MASARX_EDGE_FUNCTIONS_SHA256: inventory,
        EDGE_ENVIRONMENT: 'dev',
        EDGE_REQUIRE_DB_JWT: '1',
        EDGE_ALLOW_SERVICE_ROLE_FALLBACK: '0',
        EDGE_SUPABASE_URL: 'https://db.example.test',
        SUPABASE_ANON_KEY: 'synthetic-anon',
        SUPABASE_SERVICE_ROLE_KEY: 'synthetic-service',
        API_GATEWAY_CORS_ALLOW_ORIGINS: HOSTED_ORIGIN,
        PUBLIC_INGRESS_LOCAL_CORS_ALLOW_ORIGINS: LOCAL_ORIGIN,
      },
      start: (name, pairs, req) => {
        const scopedEnv = Object.fromEntries(pairs);
        let entry = handlers.get(name);
        if (!entry) {
          const envRef = { current: scopedEnv };
          entry = { ...loadEdgeHandler(name, envRef), envRef };
          handlers.set(name, entry);
        }
        entry.envRef.current = scopedEnv;
        return entry.handler(req);
      },
    });

    for (const { name, method } of AUTHENTICATED_BROWSER_FUNCTIONS) {
      const loopbackPreflight = await dispatch(
        new Request(`http://127.0.0.1:54321/functions/v1/${name}`, {
          method: 'OPTIONS',
          headers: { origin: LOCAL_ORIGIN, 'access-control-request-method': method },
        }),
      );
      expect(loopbackPreflight.status).toBe(204);
      expect(loopbackPreflight.headers.get('access-control-allow-origin')).toBe(LOCAL_ORIGIN);

      const hostedSpoof = await dispatch(
        new Request(`https://edge.example.test/functions/v1/${name}`, {
          method: 'OPTIONS',
          headers: { origin: LOCAL_ORIGIN, 'access-control-request-method': method },
        }),
      );
      expect(hostedSpoof.status).toBe(403);
      expect(hostedSpoof.headers.get('access-control-allow-origin')).toBeNull();
    }
  });

  describe.each(AUTHENTICATED_BROWSER_FUNCTIONS)(
    '$name enforces fail-closed origin allowlist and preflight validation',
    ({ name, method, allowedMethods, missingAuthStatus }) => {
      const hostedUrl = `https://edge.example.test/functions/v1/${name}`;
      const localUrl = `http://127.0.0.1:54321/functions/v1/${name}`;
      const baseEnv = {
        EDGE_SUPABASE_URL: 'https://db.example.test',
        EDGE_SUPABASE_ANON_KEY: 'synthetic-anon',
        EDGE_SUPABASE_SERVICE_ROLE_KEY: 'synthetic-service',
        EDGE_SUPABASE_SECRET_KEY: 'sb_secret_fixture',
      };
      const envRef = { current: { ...baseEnv } };
      let handler;
      let createClient;

      beforeAll(() => {
        ({ handler, createClient } = loadEdgeHandler(name, envRef));
      });

      beforeEach(() => {
        createClient.mockClear();
        envRef.current = { ...baseEnv, API_GATEWAY_CORS_ALLOW_ORIGINS: HOSTED_ORIGIN };
      });

      test('allows configured hosted HTTPS origin on preflight without credentials header', async () => {
        const response = await handler(
          new Request(hostedUrl, {
            method: 'OPTIONS',
            headers: {
              origin: HOSTED_ORIGIN,
              'access-control-request-method': method,
              'access-control-request-headers': 'authorization, apikey, content-type, x-client-info',
            },
          }),
        );

        expect(response.status).toBe(204);
        expect(response.headers.get('access-control-allow-origin')).toBe(HOSTED_ORIGIN);
        expect(response.headers.get('access-control-allow-credentials')).toBeNull();
        expect(response.headers.get('access-control-allow-methods')).toBe(allowedMethods.join(', '));
        expect(response.headers.get('vary')).toContain('Origin');
        expect(createClient).not.toHaveBeenCalled();
      });

      test('rejects unlisted origin on both preflight and actual request without reflecting ACAO', async () => {
        for (const reqMethod of ['OPTIONS', method]) {
          const response = await handler(
            new Request(hostedUrl, {
              method: reqMethod,
              headers: {
                origin: EVIL_ORIGIN,
                ...(reqMethod === 'OPTIONS' ? { 'access-control-request-method': method } : {}),
              },
            }),
          );
          expect(response.status).toBe(403);
          expect(response.headers.get('access-control-allow-origin')).toBeNull();
          expect(response.headers.get('access-control-allow-credentials')).toBeNull();
          expect(response.headers.get('vary')).toContain('Origin');
        }
        expect(createClient).not.toHaveBeenCalled();
      });

      test('fails closed when allowlist is missing or malformed (wildcard / http)', async () => {
        for (const badConfig of ['', '*', 'http://console-v2.example.test']) {
          envRef.current = { ...baseEnv, API_GATEWAY_CORS_ALLOW_ORIGINS: badConfig };
          const response = await handler(
            new Request(hostedUrl, {
              method: 'OPTIONS',
              headers: {
                origin: HOSTED_ORIGIN,
                'access-control-request-method': method,
              },
            }),
          );
          expect(response.status).toBe(403);
          expect(response.headers.get('access-control-allow-origin')).toBeNull();
        }
      });

      test('rejects unconfigured requested headers and disallowed methods cleanly', async () => {
        const badHeaderRes = await handler(
          new Request(hostedUrl, {
            method: 'OPTIONS',
            headers: {
              origin: HOSTED_ORIGIN,
              'access-control-request-method': method,
              'access-control-request-headers': 'x-unconfigured-header',
            },
          }),
        );
        expect(badHeaderRes.status).toBe(403);
        expect(badHeaderRes.headers.get('access-control-allow-origin')).toBeNull();
        expect(badHeaderRes.headers.get('access-control-allow-headers')).toBeNull();

        const badPreflightMethodRes = await handler(
          new Request(hostedUrl, {
            method: 'OPTIONS',
            headers: {
              origin: HOSTED_ORIGIN,
              'access-control-request-method': 'DELETE',
            },
          }),
        );
        expect(badPreflightMethodRes.status).toBe(403);
        expect(badPreflightMethodRes.headers.get('access-control-allow-origin')).toBeNull();

        const badActualMethodRes = await handler(
          new Request(hostedUrl, {
            method: 'DELETE',
            headers: {
              origin: HOSTED_ORIGIN,
            },
          }),
        );
        expect(badActualMethodRes.status).toBe(405);
        expect(badActualMethodRes.headers.get('access-control-allow-origin')).toBeNull();
      });

      test('allows configured local loopback origin only on loopback requests, never on hosted URLs', async () => {
        envRef.current = {
          ...baseEnv,
          API_GATEWAY_CORS_ALLOW_ORIGINS: HOSTED_ORIGIN,
          PUBLIC_INGRESS_LOCAL_CORS_ALLOW_ORIGINS: LOCAL_ORIGIN,
        };

        const localRes = await handler(
          new Request(localUrl, {
            method: 'OPTIONS',
            headers: {
              origin: LOCAL_ORIGIN,
              'access-control-request-method': method,
            },
          }),
        );
        expect(localRes.status).toBe(204);
        expect(localRes.headers.get('access-control-allow-origin')).toBe(LOCAL_ORIGIN);

        const spoofedHostedRes = await handler(
          new Request(hostedUrl, {
            method: 'OPTIONS',
            headers: {
              origin: LOCAL_ORIGIN,
              'access-control-request-method': method,
            },
          }),
        );
        expect(spoofedHostedRes.status).toBe(403);
        expect(spoofedHostedRes.headers.get('access-control-allow-origin')).toBeNull();
      });

      test('preserves Origin-less startup OPTIONS and server-to-server requests without emitting ACAO', async () => {
        const startupRes = await handler(new Request(hostedUrl, { method: 'OPTIONS' }));
        expect(startupRes.status).toBe(204);
        expect(startupRes.headers.get('access-control-allow-origin')).toBeNull();

        const serverRes = await handler(new Request(hostedUrl, { method }));
        expect(serverRes.status).toBe(missingAuthStatus);
        expect(serverRes.headers.get('access-control-allow-origin')).toBeNull();
      });
    },
  );
});
