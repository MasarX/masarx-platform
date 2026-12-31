const { buildCompatOperation } = require('../../../scripts/docs/generate-public-openapi');
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '../../..');
const contract = JSON.parse(fs.readFileSync(path.join(root, 'docs/api/openapi.json'), 'utf8'));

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

  test('every documented platform error and generated mirror uses problem+json', () => {
    const quota = contract.paths['/v1/webhook'].post.responses[429];
    const { operation } = buildCompatOperation({ method: 'GET', path_template: '/api/example' }, quota);
    const operations = [...Object.values(contract.paths).flatMap(item => Object.values(item)), operation];
    for (const op of operations.filter(item => item?.responses)) {
      expect(op.responses[429].headers).toEqual(quota.headers);
      for (const [status, response] of Object.entries(op.responses)) {
        if (Number(status) < 400) continue;
        expect(Object.keys(response.content)).toEqual(['application/problem+json']);
        const problem = response.content['application/problem+json'];
        expect(problem.schema.$ref).toBe('#/components/schemas/ErrorResponse');
        for (const { value } of Object.values(problem.examples || {})) {
          expect(Object.keys(value)).toEqual(expect.arrayContaining(contract.components.schemas.ErrorResponse.required));
          expect(value.error.code).toEqual(expect.any(String));
          expect(value.detail).toBe(value.message);
        }
      }
    }
    expect(Object.keys(quota.headers).sort()).toEqual([
      'RateLimit-Limit', 'RateLimit-Remaining', 'RateLimit-Reset', 'Retry-After',
    ]);
  });
});
