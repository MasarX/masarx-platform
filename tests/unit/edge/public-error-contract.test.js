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

  test('uses problem+json for every response carrying ErrorResponse', () => {
    const errorResponses = [];
    for (const pathItem of Object.values(contract.paths)) {
      for (const operation of Object.values(pathItem)) {
        if (!operation?.responses) continue;
        for (const [status, response] of Object.entries(operation.responses)) {
          if (response.content?.['application/problem+json']?.schema?.$ref === '#/components/schemas/ErrorResponse') {
            errorResponses.push({ status, response });
          }
        }
      }
    }
    expect(errorResponses.length).toBeGreaterThan(0);
    expect(errorResponses.filter(({ response }) => response.headers?.['RateLimit-Limit']).length).toBeGreaterThan(0);
    expect(errorResponses.every(({ response }) => !response.content?.['application/json'])).toBe(true);
  });
});
