const { buildCompatOperation } = require('../../../scripts/docs/generate-public-openapi');
const Ajv2020 = require('ajv/dist/2020');
const addFormats = require('ajv-formats');
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '../../..');
const contract = JSON.parse(fs.readFileSync(path.join(root, 'docs/api/openapi.json'), 'utf8'));
const ajv = addFormats(new Ajv2020());
const validateProblem = ajv.compile(contract.components.schemas.ErrorResponse);
const webhook = contract.paths['/v1/webhook'].post;
const quota = webhook.responses[429];
const limiterHeaders = ['RateLimit-Limit', 'RateLimit-Remaining', 'RateLimit-Reset', 'Retry-After'];
const legacyFunctions = new Set([
  'marketing-lead-intake', 'driver-signup-intake', 'driver-application-documents',
  'driver-application-status', 'public-shipment-tracking', 'tenant-signup-intake',
]);

// Classify by the serving handler, never by the response we are checking.
function usesProblems(route, operation) {
  const name = route.match(/^\/functions\/v\d+\/([^/]+)/)?.[1];
  if (name && operation['x-masarx-edge-function']) expect(operation['x-masarx-edge-function']).toBe(name);
  if (route.startsWith('/api/') || /^\/v\d+\/webhook(?:\/|$)/.test(route)
    || name === 'api-gateway' || name === 'webhook-receiver') return true;
  if (legacyFunctions.has(name)) return false;
  throw new Error(`Unclassified public error contract: ${route}`);
}

function expectQuota(operation) {
  const headers = operation.responses[429].headers;
  const expected = {};
  for (const name of limiterHeaders) {
    expect(quota.headers[name]).toEqual({ $ref: `#/components/headers/${name}` });
    expected[name] = quota.headers[name];
  }
  if (operation.deprecated === true) {
    const sunset = new Date(operation['x-masarx-sunset']);
    const link = operation['x-masarx-deprecation-link'];
    expect(sunset.valueOf()).not.toBeNaN();
    expect(link).toMatch(/\/v\d+\//);
    const header = example => expect.objectContaining({ schema: expect.objectContaining({ type: 'string' }), example });
    expected.Deprecation = header('true');
    expected.Sunset = header(sunset.toUTCString());
    expected.Link = header(`<${link}>; rel="deprecation"`);
  }
  expect(headers).toEqual(expected);
}

function expectLegacySchema(schema, schemas) {
  expect(schema.$ref).toBe('#/components/schemas/LegacyEdgeError');
  const validate = ajv.compile(schemas.LegacyEdgeError);
  const { correlation_id, request_id, trace_id } = webhook.responses[400].content['application/problem+json'].examples.invalidJson.value;
  const body = { ok: false, error: { code: 'invalid_json' }, correlation_id, request_id, trace_id };
  expect(validate(body)).toBe(true);
  expect(validate({ ...body, error: 'invalid_json' })).toBe(false);
  expect(validate({})).toBe(false);
}

function expectContracts(paths, schemas = contract.components.schemas) {
  for (const [route, item] of Object.entries(paths)) {
    for (const [method, op] of Object.entries(item)) {
      if (!/^(get|put|post|delete|options|head|patch|trace)$/.test(method)) continue;
      const rfc = usesProblems(route, op);
      if (rfc) expectQuota(op);
      const errors = Object.entries(op.responses).filter(([status]) => Number(status) >= 400 || /^(4XX|5XX|default)$/.test(status));
      expect(errors.length).toBeGreaterThan(0);
      for (const [, response] of errors) {
        const media = rfc ? 'application/problem+json' : 'application/json';
        expect(Object.keys(response.content)).toEqual([media]);
        const content = response.content[media];
        if (!rfc) {
          expectLegacySchema(content.schema, schemas);
          continue;
        }
        expect(content.schema.$ref).toBe('#/components/schemas/ErrorResponse');
        for (const { value } of Object.values(content.examples || {})) {
          expect(Object.keys(value)).toEqual(expect.arrayContaining(schemas.ErrorResponse.required));
          expect(validateProblem(value)).toBe(true);
          expect(value.detail).toBe(value.message);
        }
      }
    }
  }
}

describe('RFC 9457 public error contract', () => {
  test('declares required problem fields and tracing extensions', () => {
    const schema = contract.components.schemas.ErrorResponse;
    expect(schema.required).toEqual(expect.arrayContaining([
      'type', 'title', 'status', 'detail', 'instance',
      'correlation_id', 'trace_id', 'request_id',
    ]));
    expect(schema.properties.detail_ar.description).toMatch(/Arabic/);
    expect(schema.properties.trace_id.type).toEqual(['string', 'null']);
    expect(schema.properties.request_id.type).toEqual(['string', 'null']);
  });

  test('checks every documented operation and a generated gateway mirror against its runtime contract', () => {
    const { operation } = buildCompatOperation({ method: 'GET', path_template: '/api/example' }, quota);
    expectContracts(contract.paths);
    expectContracts({ '/api/example': { get: operation } });
  });

  test('shares window-neutral limits and relative reset and retry times', () => {
    const headers = contract.components.headers;
    for (const name of limiterHeaders) {
      const header = headers[name];
      expect(header.schema).toEqual({ type: 'integer', minimum: name === 'RateLimit-Remaining' ? 0 : 1 });
      expect(header.description).not.toMatch(/hour|day|daily|webhook/i);
    }
    expect(headers['RateLimit-Limit'].description).toMatch(/request limit/i);
    expect(headers['RateLimit-Remaining'].description).toMatch(/requests remaining/i);
    expect(headers['RateLimit-Reset'].description).toMatch(/seconds until/i);
    expect(headers['Retry-After'].description).toMatch(/seconds to wait/i);
  });

  test('distinguishes hourly webhook sources from configured UTC key quotas on gateway routes and mirrors', () => {
    expect(quota.description).toMatch(/webhook source.*hourly/i);
    expect(quota.description).not.toMatch(/daily/i);
    const { operation } = buildCompatOperation({ method: 'GET', path_template: '/api/example' }, quota);
    for (const op of [
      contract.paths['/api/v1/shipments'].post,
      contract.paths['/api/v1/shipments/{reference}'].get,
      operation,
    ]) {
      const limit = op.responses[429];
      expect(limit.description).not.toMatch(/webhook/i);
      expect(limit.description).toMatch(/key/i);
      expect(limit.description).toMatch(/hourly or daily/i);
      expect(limit.description).toContain('UTC');
      expect(limit.headers).toEqual(quota.headers);
      expect(limit.content).toEqual(quota.content);
    }
  });

  test('keeps legacy JSON separate from canonical and deprecated webhook problems', () => {
    const legacy = { content: { 'application/json': { schema: { $ref: '#/components/schemas/LegacyEdgeError' } } } };
    const schemas = {
      ...contract.components.schemas,
      LegacyEdgeError: {
        type: 'object', required: ['ok', 'error'],
        properties: { ok: { const: false }, error: { type: 'object', required: ['code'], properties: { code: { type: 'string' } } } },
      },
    };
    const receiver = structuredClone(webhook);
    receiver['x-masarx-edge-function'] = 'webhook-receiver';
    receiver.deprecated = true;
    receiver['x-masarx-sunset'] = '2030-01-01T00:00:00Z';
    receiver['x-masarx-deprecation-link'] = '/v1/deprecation';
    const header = example => ({ schema: { type: 'string' }, example });
    const headers = receiver.responses[429].headers;
    Object.assign(headers, {
      Deprecation: header('true'), Sunset: header('Tue, 01 Jan 2030 00:00:00 GMT'),
      Link: header('</v1/deprecation>; rel="deprecation"'),
    });
    const paths = {
      '/v1/webhook': { post: webhook },
      '/functions/v1/webhook-receiver/{token}': { post: receiver },
      '/functions/v1/api-gateway/{path}': { get: webhook },
      '/functions/v1/marketing-lead-intake': { post: { responses: { 400: legacy, 429: legacy } } },
    };
    expectContracts(paths, schemas);
    for (const name of limiterHeaders) {
      const incomplete = { ...headers };
      delete incomplete[name];
      expect(() => expectQuota({ ...receiver, responses: { 429: { headers: incomplete } } })).toThrow();
    }
    expect(() => expectQuota({ ...receiver, deprecated: false })).toThrow();
    expect(() => expectQuota({ ...receiver, responses: { 429: { headers: { ...headers, Extra: header('unexpected') } } } })).toThrow();
    expect(() => expectQuota({ ...receiver, 'x-masarx-deprecation-link': '/v1/other' })).toThrow();
    expect(() => expectContracts({ '/functions/v1/unknown': { get: webhook } })).toThrow('Unclassified');
    expect(() => expectContracts({ '/functions/v1/driver-signup-intake': { post: webhook } })).toThrow();
    expect(() => expectContracts(paths, { ...schemas, LegacyEdgeError: schemas.ErrorResponse })).toThrow();
    const incorrectRef = { $ref: '#/components/schemas/ErrorResponse' };
    expect(() => expectLegacySchema(incorrectRef, schemas)).toThrow();
    receiver.responses[400] = legacy;
    expect(() => expectContracts(paths, schemas)).toThrow();
  });

  test('restricts the legacy string error to the fixed malformed webhook response', () => {
    const { invalidJson } = webhook.responses[400].content['application/problem+json'].examples;
    expect(invalidJson.value.error).toBe('Invalid JSON payload');
    expect(validateProblem(invalidJson.value)).toBe(true);
    for (const change of [{ status: 500 }, { code: 'different' }, { error: 'Invalid JSON payload: diagnostic' }]) {
      expect(validateProblem({ ...invalidJson.value, ...change })).toBe(false);
    }
  });
});
