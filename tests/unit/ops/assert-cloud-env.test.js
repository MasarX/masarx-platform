const { supabasePoolerHost } = require('../../fixtures/builders/hosts');

const eastPooler1 = supabasePoolerHost(1, 'us-test-1');

const assertCloudEnv = require('../../../scripts/ops/assert-cloud-env');
const { validateCloudEnv } = assertCloudEnv;

function b64url(obj) {
  return Buffer.from(JSON.stringify(obj))
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function makeJwt(payload) {
  return `${b64url({ alg: 'HS256', typ: 'JWT' })}.${b64url(payload)}.sig`;
}

function baseEnv(overrides = {}) {
  return {
    DATABASE_URL: (['postgresql',":","/","/",'postgres',":",'fake-db-password',"@",'db.abcdefghijklmnopqrst.supabase.co',":",'5432',"/",'postgres'].join("")),
    EDGE_INTERNAL_CALLER_ROLES:
      'edge_api_gateway_role,edge_webhook_role,edge_api_caller_role,service_role',
    GITHUB_ACTIONS: 'false',
    ...overrides,
  };
}

function guardedEgressProofEnv(overrides = {}) {
  return {
    API_CALLER_GUARDED_EGRESS_PROOF_REQUIRED: '1',
    API_CALLER_GUARDED_EGRESS_PROOF_LANE: 'db-dev',
    API_CALLER_GUARDED_EGRESS_PROOF_SHA: '0123456789abcdef0123456789abcdef01234567',
    API_CALLER_GUARDED_EGRESS_PROXY_URL: 'https://proxy.example.test',
    API_CALLER_GUARDED_EGRESS_PROXY_USERNAME: 'api-caller',
    API_CALLER_GUARDED_EGRESS_PROXY_PASSWORD: 'proxy-password',
    API_CALLER_GUARDED_EGRESS_PROXY_HEALTH_URL: 'https://proxy.example.test/healthz',
    API_CALLER_GUARDED_EGRESS_PUBLIC_PROBE_URL: 'https://probe.example.test/egress-ip',
    API_CALLER_GUARDED_EGRESS_EXPECTED_PUBLIC_IP: '8.8.8.8',
    API_CALLER_GUARDED_EGRESS_POLICY_DENIED_PROBE_URL: 'https://192.0.2.10',
    API_CALLER_GUARDED_EGRESS_REBINDING_PROBE_URL: 'https://rebinding-probe.example.test',
    API_CALLER_GUARDED_EGRESS_POLICY_DENIED_CODE: 'NON_PUBLIC_DESTINATION_DENIED',
    ...overrides,
  };
}

describe('assert-cloud-env', () => {
  test('non-preview requires EDGE_REQUIRE_DB_JWT=1', () => {
    expect(() => validateCloudEnv({ env: baseEnv() })).toThrow(/EDGE_REQUIRE_DB_JWT must be set to 1/i);
  });

  test('non-preview passes when EDGE_REQUIRE_DB_JWT=1 and DB JWTs have expected roles', () => {
    expect(() =>
      validateCloudEnv({
        env: baseEnv({
          EDGE_REQUIRE_DB_JWT: '1',
          API_GATEWAY_DB_JWT: makeJwt({ role: 'edge_api_gateway_role' }),
          WEBHOOK_DB_JWT: makeJwt({ role: 'edge_webhook_role' }),
          API_CALLER_DB_JWT: makeJwt({ role: 'edge_api_caller_role' }),
          LABEL_RENDERER_DB_JWT: makeJwt({ role: 'edge_label_renderer_role' }),
        }),
      }),
    ).not.toThrow();
  });

  test('guarded egress proof requirement fails closed on missing lane configuration', () => {
    expect(() => validateCloudEnv({
      env: baseEnv({
        EDGE_REQUIRE_DB_JWT: '1',
        API_GATEWAY_DB_JWT: makeJwt({ role: 'edge_api_gateway_role' }),
        WEBHOOK_DB_JWT: makeJwt({ role: 'edge_webhook_role' }),
        API_CALLER_DB_JWT: makeJwt({ role: 'edge_api_caller_role' }),
        LABEL_RENDERER_DB_JWT: makeJwt({ role: 'edge_label_renderer_role' }),
        API_CALLER_GUARDED_EGRESS_PROOF_REQUIRED: '1',
        API_CALLER_GUARDED_EGRESS_PROOF_LANE: 'db-dev',
      }),
    })).toThrow(/API_CALLER_GUARDED_EGRESS_(?:PROOF_SHA|PROXY_URL)/);
  });

  test('guarded egress proof requirement accepts the complete exact lane configuration', () => {
    expect(() => validateCloudEnv({
      env: baseEnv({
        EDGE_REQUIRE_DB_JWT: '1',
        API_GATEWAY_DB_JWT: makeJwt({ role: 'edge_api_gateway_role' }),
        WEBHOOK_DB_JWT: makeJwt({ role: 'edge_webhook_role' }),
        API_CALLER_DB_JWT: makeJwt({ role: 'edge_api_caller_role' }),
        LABEL_RENDERER_DB_JWT: makeJwt({ role: 'edge_label_renderer_role' }),
        ...guardedEgressProofEnv(),
      }),
    })).not.toThrow();
  });

  test('non-preview rejects service_role DB JWTs for gateway/webhook/api-caller', () => {
    expect(() =>
      validateCloudEnv({
        env: baseEnv({
          EDGE_REQUIRE_DB_JWT: '1',
          API_GATEWAY_DB_JWT: makeJwt({ role: 'service_role' }),
          WEBHOOK_DB_JWT: makeJwt({ role: 'service_role' }),
          API_CALLER_DB_JWT: makeJwt({ role: 'service_role' }),
          LABEL_RENDERER_DB_JWT: makeJwt({ role: 'edge_label_renderer_role' }),
        }),
      }),
    ).toThrow(/API_GATEWAY_DB_JWT must have role=edge_api_gateway_role; got role=service_role/i);
  });

  test('non-preview rejects service_role LABEL_RENDERER_DB_JWT even when service_role is allowed internally', () => {
    expect(() =>
      validateCloudEnv({
        env: baseEnv({
          EDGE_REQUIRE_DB_JWT: '1',
          API_GATEWAY_DB_JWT: makeJwt({ role: 'edge_api_gateway_role' }),
          WEBHOOK_DB_JWT: makeJwt({ role: 'edge_webhook_role' }),
          API_CALLER_DB_JWT: makeJwt({ role: 'edge_api_caller_role' }),
          LABEL_RENDERER_DB_JWT: makeJwt({ role: 'service_role' }),
        }),
      }),
    ).toThrow(/LABEL_RENDERER_DB_JWT must have role=edge_label_renderer_role; got role=service_role/i);
  });

  test('non-preview rejects unsupported label fallback override variable', () => {
    expect(() =>
      validateCloudEnv({
        env: baseEnv({
          EDGE_REQUIRE_DB_JWT: '1',
          LABEL_RENDERER_DB_JWT_ALLOW_SERVICE_ROLE_FALLBACK: '1',
          API_GATEWAY_DB_JWT: makeJwt({ role: 'edge_api_gateway_role' }),
          WEBHOOK_DB_JWT: makeJwt({ role: 'edge_webhook_role' }),
          API_CALLER_DB_JWT: makeJwt({ role: 'edge_api_caller_role' }),
          LABEL_RENDERER_DB_JWT: makeJwt({ role: 'edge_label_renderer_role' }),
        }),
      }),
    ).toThrow(/LABEL_RENDERER_DB_JWT_ALLOW_SERVICE_ROLE_FALLBACK is not supported/i);
  });

  test('non-preview rejects service_role DB JWTs when service_role is not allowed internally', () => {
    expect(() =>
      validateCloudEnv({
        env: baseEnv({
          EDGE_INTERNAL_CALLER_ROLES: 'edge_api_gateway_role,edge_webhook_role,edge_api_caller_role',
          EDGE_REQUIRE_DB_JWT: '1',
          API_GATEWAY_DB_JWT: makeJwt({ role: 'service_role' }),
          WEBHOOK_DB_JWT: makeJwt({ role: 'service_role' }),
          API_CALLER_DB_JWT: makeJwt({ role: 'service_role' }),
          LABEL_RENDERER_DB_JWT: makeJwt({ role: 'service_role' }),
        }),
      }),
    ).toThrow(/must have role=edge_api_gateway_role; got role=service_role/i);
  });

  test('preview allows EDGE_REQUIRE_DB_JWT=0 without DB JWTs', () => {
    const res = validateCloudEnv({
      env: baseEnv({
        PREVIEW_SUPABASE_ACCESS_TOKEN: 'EXAMPLE_PASSWORD',
        EDGE_REQUIRE_DB_JWT: '0',
      }),
    });
    expect(res.preview).toBe(true);
    expect(res.edgeRequireDbJwt).toBe('0');
  });

  test('preview rejects invalid EDGE_REQUIRE_DB_JWT values', () => {
    expect(() =>
      validateCloudEnv({
        env: baseEnv({
          PREVIEW_SUPABASE_ACCESS_TOKEN: 'EXAMPLE_PASSWORD',
          EDGE_REQUIRE_DB_JWT: '2',
        }),
      }),
    ).toThrow(/EDGE_REQUIRE_DB_JWT must be 0 or 1 for preview environments/i);
  });

  test('preview with EDGE_REQUIRE_DB_JWT=1 still requires per-function DB JWTs', () => {
    expect(() =>
      validateCloudEnv({
        env: baseEnv({
          PREVIEW_SUPABASE_ACCESS_TOKEN: 'EXAMPLE_PASSWORD',
          EDGE_REQUIRE_DB_JWT: '1',
        }),
      }),
    ).toThrow(/Missing required environment variable: API_GATEWAY_DB_JWT/);
  });

  test('rejects non-supabase DATABASE_URL host when db-smoke fallback is not selected', () => {
    expect(() =>
      validateCloudEnv({
        env: baseEnv({
          DATABASE_URL: (['postgresql',":","/","/",'postgres',":",'pass',"@",'192.0.2.10',":",'5432',"/",'postgres'].join("")),
          EDGE_REQUIRE_DB_JWT: '1',
          API_GATEWAY_DB_JWT: makeJwt({ role: 'edge_api_gateway_role' }),
          WEBHOOK_DB_JWT: makeJwt({ role: 'edge_webhook_role' }),
          API_CALLER_DB_JWT: makeJwt({ role: 'edge_api_caller_role' }),
          LABEL_RENDERER_DB_JWT: makeJwt({ role: 'edge_label_renderer_role' }),
        }),
      }),
    ).toThrow(/DATABASE_URL host must end with \.supabase\.co or \.supabase\.com/i);
  });

  test('does not expose the removed temporary fallback helper', () => {
    expect(assertCloudEnv.isSelectedDbHostFallback).toBeUndefined();
  });

  test('rejects non-supabase DATABASE_URL host even with db-smoke ipv4host marker and canonical fallback env', () => {
    expect(() =>
      validateCloudEnv({
        env: baseEnv({
          DATABASE_URL: (['postgresql',":","/","/",'postgres',":",'pass',"@",'192.0.2.10',":",'5432',"/",'postgres'].join("")),
          DATABASE_URL_DIRECT: (['postgresql',":","/","/",'postgres',":",'fake-db-password',"@",'db.abcdefghijklmnopqrst.supabase.co',":",'5432',"/",'postgres'].join("")),
          DB_SMOKE_SELECTED_DSN_NAME: 'DATABASE_URL+ipv4host',
          EDGE_REQUIRE_DB_JWT: '1',
          API_GATEWAY_DB_JWT: makeJwt({ role: 'edge_api_gateway_role' }),
          WEBHOOK_DB_JWT: makeJwt({ role: 'edge_webhook_role' }),
          API_CALLER_DB_JWT: makeJwt({ role: 'edge_api_caller_role' }),
          LABEL_RENDERER_DB_JWT: makeJwt({ role: 'edge_label_renderer_role' }),
        }),
      }),
    ).toThrow(/DATABASE_URL host must end with \.supabase\.co or \.supabase\.com/i);
  });

  test('rejects non-supabase DATABASE_URL host even with selected preview ipv4host/hostaddr markers and canonical pooler DSN', () => {
    expect(() =>
      validateCloudEnv({
        env: baseEnv({
          DATABASE_URL: (['postgresql',":","/","/",'postgres',":",'pass',"@",'192.0.2.10',":",'5432',"/",'postgres'].join("")),
          DATABASE_URL_DIRECT: (['postgresql',":","/","/",'postgres',":",'fake-db-password',"@",'db.abcdefghijklmnopqrst.supabase.co',":",'5432',"/",'postgres'].join("")),
          DATABASE_URL_POOLER:
            (['postgresql',":","/","/",'postgres.abcdefghijklmnopqrst',":",'fake-db-password',"@",eastPooler1,":",'5432',"/",'postgres'].join("")),
          DATABASE_URL_SELECTED_DSN_NAME: 'DATABASE_URL_POOLER+ipv4host',
          EDGE_REQUIRE_DB_JWT: '1',
          API_GATEWAY_DB_JWT: makeJwt({ role: 'edge_api_gateway_role' }),
          WEBHOOK_DB_JWT: makeJwt({ role: 'edge_webhook_role' }),
          API_CALLER_DB_JWT: makeJwt({ role: 'edge_api_caller_role' }),
          LABEL_RENDERER_DB_JWT: makeJwt({ role: 'edge_label_renderer_role' }),
        }),
      }),
    ).toThrow(/DATABASE_URL host must end with \.supabase\.co or \.supabase\.com/i);
  });

  test('rejects non-supabase DATABASE_URL host even when hostaddr query param and canonical DSNs are present', () => {
    expect(() =>
      validateCloudEnv({
        env: baseEnv({
          DATABASE_URL: (['postgresql',":","/","/",'postgres',":",'pass',"@",'evil.example.invalid',":",'5432',"/",'postgres',"?",'hostaddr=192.0.2.10'].join("")),
          DATABASE_URL_DIRECT: (['postgresql',":","/","/",'postgres',":",'fake-db-password',"@",'db.abcdefghijklmnopqrst.supabase.co',":",'5432',"/",'postgres'].join("")),
          DATABASE_URL_POOLER:
            (['postgresql',":","/","/",'postgres.abcdefghijklmnopqrst',":",'fake-db-password',"@",eastPooler1,":",'5432',"/",'postgres'].join("")),
          DB_SMOKE_SELECTED_DSN_NAME: 'DATABASE_URL_POOLER+hostaddr',
          DATABASE_URL_SELECTED_DSN_NAME: 'DATABASE_URL_POOLER+hostaddr',
          EDGE_REQUIRE_DB_JWT: '1',
          API_GATEWAY_DB_JWT: makeJwt({ role: 'edge_api_gateway_role' }),
          WEBHOOK_DB_JWT: makeJwt({ role: 'edge_webhook_role' }),
          API_CALLER_DB_JWT: makeJwt({ role: 'edge_api_caller_role' }),
          LABEL_RENDERER_DB_JWT: makeJwt({ role: 'edge_label_renderer_role' }),
        }),
      }),
    ).toThrow(/DATABASE_URL host must end with \.supabase\.co or \.supabase\.com/i);
  });

  test('accepts canonical Supabase pooler DATABASE_URL with explicit non-loopback hostaddr', () => {
    expect(() =>
      validateCloudEnv({
        env: baseEnv({
          DATABASE_URL: (['postgresql',":","/","/",'postgres.abcdefghijklmnopqrst',":",'fake-db-password',"@",eastPooler1,":",'5432',"/",'postgres',"?",'sslmode=require&hostaddr=192.0.2.10'].join("")),
          EDGE_REQUIRE_DB_JWT: '1',
          API_GATEWAY_DB_JWT: makeJwt({ role: 'edge_api_gateway_role' }),
          WEBHOOK_DB_JWT: makeJwt({ role: 'edge_webhook_role' }),
          API_CALLER_DB_JWT: makeJwt({ role: 'edge_api_caller_role' }),
          LABEL_RENDERER_DB_JWT: makeJwt({ role: 'edge_label_renderer_role' }),
        }),
      }),
    ).not.toThrow();
  });

  test('rejects canonical Supabase URL when hostaddr, host, or service params divert to loopback or non-Supabase targets', () => {
    const validJwtEnv = {
      EDGE_REQUIRE_DB_JWT: '1',
      API_GATEWAY_DB_JWT: makeJwt({ role: 'edge_api_gateway_role' }),
      WEBHOOK_DB_JWT: makeJwt({ role: 'edge_webhook_role' }),
      API_CALLER_DB_JWT: makeJwt({ role: 'edge_api_caller_role' }),
      LABEL_RENDERER_DB_JWT: makeJwt({ role: 'edge_label_renderer_role' }),
    };

    expect(() =>
      validateCloudEnv({
        env: baseEnv({
          ...validJwtEnv,
          DATABASE_URL: (['postgresql',":","/","/",'postgres',":",'fake-db-password',"@",'db.abcdefghijklmnopqrst.supabase.co',":",'5432',"/",'postgres',"?",'hostaddr=127.0.0.1'].join("")),
        }),
      }),
    ).toThrow(/DATABASE_URL must point to cloud; got hostaddr=127\.0\.0\.1/i);

    expect(() =>
      validateCloudEnv({
        env: baseEnv({
          ...validJwtEnv,
          DATABASE_URL: (['postgresql',":","/","/",'postgres',":",'fake-db-password',"@",'db.abcdefghijklmnopqrst.supabase.co',":",'5432',"/",'postgres',"?",'hostaddr=::1'].join("")),
        }),
      }),
    ).toThrow(/DATABASE_URL must point to cloud; got hostaddr=::1/i);

    expect(() =>
      validateCloudEnv({
        env: baseEnv({
          ...validJwtEnv,
          DATABASE_URL: (['postgresql',":","/","/",'postgres',":",'fake-db-password',"@",'db.abcdefghijklmnopqrst.supabase.co',":",'5432',"/",'postgres',"?",'hostaddr=not-an-ip'].join("")),
        }),
      }),
    ).toThrow(/DATABASE_URL hostaddr must be a valid IP literal/i);

    expect(() =>
      validateCloudEnv({
        env: baseEnv({
          ...validJwtEnv,
          DATABASE_URL: (['postgresql',":","/","/",'postgres',":",'fake-db-password',"@",'db.abcdefghijklmnopqrst.supabase.co',":",'5432',"/",'postgres',"?",'host=evil.example.invalid'].join("")),
        }),
      }),
    ).toThrow(/DATABASE_URL host must end with \.supabase\.co or \.supabase\.com; got evil\.example\.invalid/i);

    expect(() =>
      validateCloudEnv({
        env: baseEnv({
          ...validJwtEnv,
          DATABASE_URL: (['postgresql',":","/","/",'postgres',":",'fake-db-password',"@",'db.abcdefghijklmnopqrst.supabase.co',":",'5432',"/",'postgres',"?",'service=local'].join("")),
        }),
      }),
    ).toThrow(/must not use service or servicefile/i);

    expect(() =>
      validateCloudEnv({
        env: baseEnv({
          ...validJwtEnv,
          DATABASE_URL: (['postgresql',":","/","/",'postgres',":",'fake-db-password',"@",'db.abcdefghijklmnopqrst.supabase.co:5432,evil.example.invalid:5432',"/",'postgres'].join("")),
        }),
      }),
    ).toThrow(/DATABASE_URL host must end with \.supabase\.co or \.supabase\.com; got evil\.example\.invalid/i);
  });

  test('validates libpq key-value DATABASE_URL strictly without allowing hostaddr-only routes', () => {
    const validJwtEnv = {
      EDGE_REQUIRE_DB_JWT: '1',
      API_GATEWAY_DB_JWT: makeJwt({ role: 'edge_api_gateway_role' }),
      WEBHOOK_DB_JWT: makeJwt({ role: 'edge_webhook_role' }),
      API_CALLER_DB_JWT: makeJwt({ role: 'edge_api_caller_role' }),
      LABEL_RENDERER_DB_JWT: makeJwt({ role: 'edge_label_renderer_role' }),
    };

    expect(() =>
      validateCloudEnv({
        env: baseEnv({
          ...validJwtEnv,
          DATABASE_URL: 'host=db.abcdefghijklmnopqrst.supabase.co hostaddr=192.0.2.10 port=5432 dbname=postgres',
        }),
      }),
    ).not.toThrow();

    expect(() =>
      validateCloudEnv({
        env: baseEnv({
          ...validJwtEnv,
          DATABASE_URL: 'hostaddr=192.0.2.10 port=5432 dbname=postgres',
        }),
      }),
    ).toThrow(/DATABASE_URL host must end with \.supabase\.co or \.supabase\.com; got 192\.0\.2\.10/i);

    expect(() =>
      validateCloudEnv({
        env: baseEnv({
          ...validJwtEnv,
          DATABASE_URL: 'host=db.abcdefghijklmnopqrst.supabase.co hostaddr=127.0.0.1 port=5432 dbname=postgres',
        }),
      }),
    ).toThrow(/DATABASE_URL must point to cloud; got hostaddr=127\.0\.0\.1/i);
  });

  test('validates portless multi-host libpq URIs strictly across every authority entry', () => {
    const validJwtEnv = {
      EDGE_REQUIRE_DB_JWT: '1',
      API_GATEWAY_DB_JWT: makeJwt({ role: 'edge_api_gateway_role' }),
      WEBHOOK_DB_JWT: makeJwt({ role: 'edge_webhook_role' }),
      API_CALLER_DB_JWT: makeJwt({ role: 'edge_api_caller_role' }),
      LABEL_RENDERER_DB_JWT: makeJwt({ role: 'edge_label_renderer_role' }),
    };
    const makePgUrl = (authorityHost, query = '') =>
      [
        'postgresql', ':', '/', '/', 'postgres', ':', 'fake-db-password', '@',
        authorityHost, '/postgres', query ? `?${query}` : '',
      ].join('');

    expect(() =>
      validateCloudEnv({
        env: baseEnv({
          ...validJwtEnv,
          DATABASE_URL: makePgUrl('127.0.0.1,db.abcdefghijklmnopqrst.supabase.co'),
        }),
      }),
    ).toThrow(/DATABASE_URL must point to cloud; got host=127\.0\.0\.1/i);

    expect(() =>
      validateCloudEnv({
        env: baseEnv({
          ...validJwtEnv,
          DATABASE_URL: makePgUrl('localhost,db.abcdefghijklmnopqrst.supabase.co'),
        }),
      }),
    ).toThrow(/DATABASE_URL must point to cloud; got host=localhost/i);

    expect(() =>
      validateCloudEnv({
        env: baseEnv({
          ...validJwtEnv,
          DATABASE_URL: makePgUrl('evil.example.invalid,db.abcdefghijklmnopqrst.supabase.co'),
        }),
      }),
    ).toThrow(/DATABASE_URL host must end with \.supabase\.co or \.supabase\.com; got evil\.example\.invalid/i);

    expect(() =>
      validateCloudEnv({
        env: baseEnv({
          ...validJwtEnv,
          DATABASE_URL: makePgUrl('db.abcdefghijklmnopqrst.supabase.co,evil.example.invalid'),
        }),
      }),
    ).toThrow(/DATABASE_URL host must end with \.supabase\.co or \.supabase\.com; got evil\.example\.invalid/i);

    expect(() =>
      validateCloudEnv({
        env: baseEnv({
          ...validJwtEnv,
          DATABASE_URL: makePgUrl('db.abcdefghijklmnopqrst.supabase.co,127.0.0.1'),
        }),
      }),
    ).toThrow(/DATABASE_URL must point to cloud; got host=127\.0\.0\.1/i);

    expect(() =>
      validateCloudEnv({
        env: baseEnv({
          ...validJwtEnv,
          DATABASE_URL: makePgUrl('127.0.0.1%2Cdb.abcdefghijklmnopqrst.supabase.co'),
        }),
      }),
    ).toThrow(/DATABASE_URL must point to cloud; got host=127\.0\.0\.1/i);

    expect(() =>
      validateCloudEnv({
        env: baseEnv({
          ...validJwtEnv,
          DATABASE_URL: makePgUrl('db.abcdefghijklmnopqrst.supabase.co,'),
        }),
      }),
    ).toThrow(/DATABASE_URL must not contain empty host entries/i);

    expect(() =>
      validateCloudEnv({
        env: baseEnv({
          ...validJwtEnv,
          DATABASE_URL: makePgUrl('db.abcdefghijklmnopqrst.supabase.co.'),
        }),
      }),
    ).toThrow(/DATABASE_URL host must end with \.supabase\.co or \.supabase\.com/i);

    expect(() =>
      validateCloudEnv({
        env: baseEnv({
          ...validJwtEnv,
          DATABASE_URL: makePgUrl(`db.abcdefghijklmnopqrst.supabase.co,${eastPooler1}`),
        }),
      }),
    ).not.toThrow();
  });

  test('validates libpq key-value syntax with whitespace around = and rejects diversions', () => {
    const validJwtEnv = {
      EDGE_REQUIRE_DB_JWT: '1',
      API_GATEWAY_DB_JWT: makeJwt({ role: 'edge_api_gateway_role' }),
      WEBHOOK_DB_JWT: makeJwt({ role: 'edge_webhook_role' }),
      API_CALLER_DB_JWT: makeJwt({ role: 'edge_api_caller_role' }),
      LABEL_RENDERER_DB_JWT: makeJwt({ role: 'edge_label_renderer_role' }),
    };

    expect(() =>
      validateCloudEnv({
        env: baseEnv({
          ...validJwtEnv,
          DATABASE_URL: 'host=db.abcdefghijklmnopqrst.supabase.co hostaddr = 127.0.0.1 dbname=postgres',
        }),
      }),
    ).toThrow(/DATABASE_URL must point to cloud; got hostaddr=127\.0\.0\.1/i);

    expect(() =>
      validateCloudEnv({
        env: baseEnv({
          ...validJwtEnv,
          DATABASE_URL: 'host=db.abcdefghijklmnopqrst.supabase.co service = local dbname=postgres',
        }),
      }),
    ).toThrow(/must not use service or servicefile/i);

    expect(() =>
      validateCloudEnv({
        env: baseEnv({
          ...validJwtEnv,
          DATABASE_URL: 'host=db.abcdefghijklmnopqrst.supabase.co host = evil.example.invalid dbname=postgres',
        }),
      }),
    ).toThrow(/DATABASE_URL host must end with \.supabase\.co or \.supabase\.com; got evil\.example\.invalid/i);

    expect(() =>
      validateCloudEnv({
        env: baseEnv({
          ...validJwtEnv,
          DATABASE_URL: 'host=db.abcdefghijklmnopqrst.supabase.co servicefile = /tmp/pg_service.conf dbname=postgres',
        }),
      }),
    ).toThrow(/must not use service or servicefile/i);

    expect(() =>
      validateCloudEnv({
        env: baseEnv({
          ...validJwtEnv,
          DATABASE_URL: "host='db.abcdefghijklmnopqrst.supabase.co'hostaddr = '127.0.0.1' dbname=postgres",
        }),
      }),
    ).toThrow(/DATABASE_URL must point to cloud; got hostaddr=127\.0\.0\.1/i);

    expect(() =>
      validateCloudEnv({
        env: baseEnv({
          ...validJwtEnv,
          DATABASE_URL: "host=db.abcdefghijklmnopqrst.supabase.co host = '' dbname=postgres",
        }),
      }),
    ).toThrow(/DATABASE_URL must not contain empty host entries/i);

    expect(() =>
      validateCloudEnv({
        env: baseEnv({
          ...validJwtEnv,
          DATABASE_URL: 'host = db.abcdefghijklmnopqrst.supabase.co hostaddr = 192.0.2.10 port = 5432 dbname = postgres',
        }),
      }),
    ).not.toThrow();

    expect(() =>
      validateCloudEnv({
        env: baseEnv({
          ...validJwtEnv,
          DATABASE_URL: 'host=db.abcdefghijklmnopqrst.supabase.co dbname=postgres application_name="batch',
        }),
      }),
    ).not.toThrow();

    expect(() =>
      validateCloudEnv({
        env: baseEnv({
          ...validJwtEnv,
          DATABASE_URL: 'host=db.abcdefghijklmnopqrst.supabase.co dbname=postgres application_name="batch"',
        }),
      }),
    ).not.toThrow();

    expect(() =>
      validateCloudEnv({
        env: baseEnv({
          ...validJwtEnv,
          DATABASE_URL: "host=db.abcdefghijklmnopqrst.supabase.co dbname=postgres application_name='it\\'s \\\\ ok'",
        }),
      }),
    ).not.toThrow();

    expect(() =>
      validateCloudEnv({
        env: baseEnv({
          ...validJwtEnv,
          DATABASE_URL: "host=db.abcdefghijklmnopqrst.supabase.co application_name='batch",
        }),
      }),
    ).toThrow(/DATABASE_URL contains malformed libpq key-value syntax/i);

    expect(() =>
      validateCloudEnv({
        env: baseEnv({
          ...validJwtEnv,
          DATABASE_URL: 'host="127.0.0.1" dbname=postgres',
        }),
      }),
    ).toThrow(/DATABASE_URL host must end with \.supabase\.co or \.supabase\.com; got "127\.0\.0\.1"/i);

    expect(() =>
      validateCloudEnv({
        env: baseEnv({
          ...validJwtEnv,
          DATABASE_URL: 'host=db.abcdefghijklmnopqrst.supabase.co hostaddr="127.0.0.1" dbname=postgres',
        }),
      }),
    ).toThrow(/DATABASE_URL hostaddr must be a valid IP literal; got "127\.0\.0\.1"/i);

    expect(() =>
      validateCloudEnv({
        env: baseEnv({
          ...validJwtEnv,
          DATABASE_URL: 'host=db.abcdefghijklmnopqrst.supabase.co application_name="a hostaddr=127.0.0.1 options=b"',
        }),
      }),
    ).toThrow(/DATABASE_URL must point to cloud; got hostaddr=127\.0\.0\.1/i);
  });

  test('rejects non-canonical IPv6 loopback/unspecified hostaddr and bracketed URI loopback forms', () => {
    const validJwtEnv = {
      EDGE_REQUIRE_DB_JWT: '1',
      API_GATEWAY_DB_JWT: makeJwt({ role: 'edge_api_gateway_role' }),
      WEBHOOK_DB_JWT: makeJwt({ role: 'edge_webhook_role' }),
      API_CALLER_DB_JWT: makeJwt({ role: 'edge_api_caller_role' }),
      LABEL_RENDERER_DB_JWT: makeJwt({ role: 'edge_label_renderer_role' }),
    };
    const makePgUrl = (authorityHost, query = '') =>
      [
        'postgresql', ':', '/', '/', 'postgres', ':', 'fake-db-password', '@',
        authorityHost, '/postgres', query ? `?${query}` : '',
      ].join('');

    for (const addr of [
      '0:0:0:0:0:ffff:127.0.0.1',
      '0::1',
      '::0001',
      '0::0',
      '::ffff:0:0000',
      '0:0:0:0:0:ffff:127.255.255.254',
      '::ffff:0.255.255.255',
      '0.0.0.1',
    ]) {
      expect(() =>
        validateCloudEnv({
          env: baseEnv({
            ...validJwtEnv,
            DATABASE_URL: makePgUrl('db.abcdefghijklmnopqrst.supabase.co:5432', `hostaddr=${addr}`),
          }),
        }),
      ).toThrow(/DATABASE_URL must point to cloud; got hostaddr=/i);
    }

    for (const query of [
      'HOSTADDR=127.0.0.1',
      'hostaddr=192.0.2.10%2C127.0.0.1',
      'hostaddr=%3A%3A0001',
      'hostaddr=::1%25lo0',
    ]) {
      expect(() =>
        validateCloudEnv({
          env: baseEnv({
            ...validJwtEnv,
            DATABASE_URL: makePgUrl('db.abcdefghijklmnopqrst.supabase.co:5432', query),
          }),
        }),
      ).toThrow(/DATABASE_URL must point to cloud; got hostaddr=/i);
    }

    expect(() =>
      validateCloudEnv({
        env: baseEnv({
          ...validJwtEnv,
          DATABASE_URL: makePgUrl(
            'db.abcdefghijklmnopqrst.supabase.co:5432',
            'host=db.abcdefghijklmnopqrst.supabase.co%2Cevil.example.invalid',
          ),
        }),
      }),
    ).toThrow(/DATABASE_URL host must end with \.supabase\.co or \.supabase\.com; got evil\.example\.invalid/i);

    expect(() =>
      validateCloudEnv({
        env: baseEnv({
          ...validJwtEnv,
          DATABASE_URL: makePgUrl('db.abcdefghijklmnopqrst.supabase.co:5432', 'host='),
        }),
      }),
    ).toThrow(/DATABASE_URL must not contain empty host entries/i);

    for (const authorityHost of [
      '[0::1]',
      '[::0001]:5432',
      '[0:0:0:0:0:ffff:127.0.0.1]:5432',
      '[0::1],db.abcdefghijklmnopqrst.supabase.co',
    ]) {
      expect(() =>
        validateCloudEnv({
          env: baseEnv({
            ...validJwtEnv,
            DATABASE_URL: makePgUrl(authorityHost),
          }),
        }),
      ).toThrow(/DATABASE_URL must point to cloud; got host=/i);
    }

    expect(() =>
      validateCloudEnv({
        env: baseEnv({
          ...validJwtEnv,
          DATABASE_URL: makePgUrl('db.abcdefghijklmnopqrst.supabase.co:5432', 'hostaddr=2001:db8::1'),
        }),
      }),
    ).not.toThrow();

    expect(() =>
      validateCloudEnv({
        env: baseEnv({
          ...validJwtEnv,
          DATABASE_URL: makePgUrl('db.abcdefghijklmnopqrst.supabase.co:5432', 'hostaddr=::ffff:192.0.2.10'),
        }),
      }),
    ).not.toThrow();
  });

  test('rejects custom SUPABASE_URL host unless explicitly allowed', () => {
    expect(() =>
      validateCloudEnv({
        env: baseEnv({
          DATABASE_URL: (['postgresql',":","/","/",'postgres',":",'fake-db-password',"@",'db.abcdefghijklmnopqrst.supabase.co',":",'5432',"/",'postgres'].join("")),
          SUPABASE_PROJECT_ID: 'abcdefghijklmnopqrst',
          SUPABASE_URL: 'https://fake-api.example.invalid',
          EDGE_REQUIRE_DB_JWT: '1',
          API_GATEWAY_DB_JWT: makeJwt({ role: 'edge_api_gateway_role' }),
          WEBHOOK_DB_JWT: makeJwt({ role: 'edge_webhook_role' }),
          API_CALLER_DB_JWT: makeJwt({ role: 'edge_api_caller_role' }),
          LABEL_RENDERER_DB_JWT: makeJwt({ role: 'edge_label_renderer_role' }),
        }),
      }),
    ).toThrow(/SUPABASE_URL custom host .* is not allowed/i);
  });

  test('allows custom SUPABASE_URL host when allowlisted and project ref is explicit', () => {
    expect(() =>
      validateCloudEnv({
        env: baseEnv({
          DATABASE_URL: (['postgresql',":","/","/",'postgres',":",'fake-db-password',"@",'db.abcdefghijklmnopqrst.supabase.co',":",'5432',"/",'postgres'].join("")),
          SUPABASE_PROJECT_ID: 'abcdefghijklmnopqrst',
          SUPABASE_URL: 'https://fake-api.example.invalid',
          SUPABASE_ALLOWED_CUSTOM_DOMAINS: 'fake-api.example.invalid',
          EDGE_REQUIRE_DB_JWT: '1',
          API_GATEWAY_DB_JWT: makeJwt({ role: 'edge_api_gateway_role' }),
          WEBHOOK_DB_JWT: makeJwt({ role: 'edge_webhook_role' }),
          API_CALLER_DB_JWT: makeJwt({ role: 'edge_api_caller_role' }),
          LABEL_RENDERER_DB_JWT: makeJwt({ role: 'edge_label_renderer_role' }),
        }),
      }),
    ).not.toThrow();
  });

  test('rejects custom SUPABASE_URL host when SUPABASE_PROJECT_ID is missing', () => {
    expect(() =>
      validateCloudEnv({
        env: baseEnv({
          DATABASE_URL: (['postgresql',":","/","/",'postgres',":",'fake-db-password',"@",'db.abcdefghijklmnopqrst.supabase.co',":",'5432',"/",'postgres'].join("")),
          SUPABASE_URL: 'https://fake-api.example.invalid',
          SUPABASE_ALLOWED_CUSTOM_DOMAINS: 'fake-api.example.invalid',
          EDGE_REQUIRE_DB_JWT: '1',
          API_GATEWAY_DB_JWT: makeJwt({ role: 'edge_api_gateway_role' }),
          WEBHOOK_DB_JWT: makeJwt({ role: 'edge_webhook_role' }),
          API_CALLER_DB_JWT: makeJwt({ role: 'edge_api_caller_role' }),
          LABEL_RENDERER_DB_JWT: makeJwt({ role: 'edge_label_renderer_role' }),
        }),
      }),
    ).toThrow(/SUPABASE_PROJECT_ID must be set .* custom domain/i);
  });

  test('rejects project mismatch between SUPABASE_PROJECT_ID and DATABASE_URL project ref', () => {
    expect(() =>
      validateCloudEnv({
        env: baseEnv({
          DATABASE_URL: (['postgresql',":","/","/",'postgres',":",'fake-db-password',"@",'db.bcdefghijklmnopqrstu.supabase.co',":",'5432',"/",'postgres'].join("")),
          SUPABASE_PROJECT_ID: 'abcdefghijklmnopqrst',
          SUPABASE_URL: 'https://fake-api.example.invalid',
          SUPABASE_ALLOWED_CUSTOM_DOMAINS: 'fake-api.example.invalid',
          EDGE_REQUIRE_DB_JWT: '1',
          API_GATEWAY_DB_JWT: makeJwt({ role: 'edge_api_gateway_role' }),
          WEBHOOK_DB_JWT: makeJwt({ role: 'edge_webhook_role' }),
          API_CALLER_DB_JWT: makeJwt({ role: 'edge_api_caller_role' }),
          LABEL_RENDERER_DB_JWT: makeJwt({ role: 'edge_label_renderer_role' }),
        }),
      }),
    ).toThrow(/Project mismatch/i);
  });
});
