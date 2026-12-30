const { randomUUID } = require('node:crypto');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

let buildStructuredLogRecord;

beforeAll(async () => {
  ({ buildStructuredLogRecord } = await import(pathToFileURL(path.resolve(
    __dirname,
    '../../../supabase/functions/_shared/mod.mjs',
  )).href));
});

test('structured Edge logs preserve request lineage while redacting PII and secrets', () => {
  const requestId = randomUUID();
  const correlationId = randomUUID();
  const traceId = randomUUID().replaceAll('-', '');
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.fixture.signature';
  const record = buildStructuredLogRecord('error', 'edge.fixture.failed', {
    service: 'fixture-edge',
    environment: 'test',
    request_id: requestId,
    correlation_id: correlationId,
    trace_id: traceId,
    span_id: '0123456789abcdef',
    email: 'alice@example.test',
    phone: '+966 50 123 4567',
    authorization: 'Bearer fixture-secret-token',
    metadata: {
      password: 'fixture-password',
      access_token: jwt,
      callback_url: 'https://example.test/hook?token=fixture-query-secret',
      diagnostic: 'https://example.test/hook?token=fixture-query-secret',
    },
  });

  expect(record).toMatchObject({
    request_id: requestId,
    correlation_id: correlationId,
    trace_id: traceId,
    span_id: '0123456789abcdef',
  });
  const serialized = JSON.stringify(record);
  for (const secret of [
    'alice@example.test',
    '+966 50 123 4567',
    'fixture-secret-token',
    'fixture-password',
    jwt,
    'fixture-query-secret',
  ]) {
    expect(serialized).not.toContain(secret);
  }
  expect(record.email).toBe('[redacted]');
  expect(record.authorization).toBe('[redacted]');
  expect(record.metadata).toEqual({
    password: '[redacted]',
    access_token: '[redacted]',
    callback_url: '[redacted]',
    diagnostic: 'https://example.test/hook?token=[redacted]',
  });
});
