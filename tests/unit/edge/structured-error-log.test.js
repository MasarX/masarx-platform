const { randomUUID } = require('node:crypto');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

let buildStructuredLogRecord;

beforeAll(async () => {
  const modulePath = path.resolve(__dirname, '../../../supabase/functions/_shared/mod.mjs');
  ({ buildStructuredLogRecord } = await import(pathToFileURL(modulePath).href));
});

function recordException(error, context = {}) {
  return buildStructuredLogRecord('error', 'request.failed', {
    service: 'test',
    environment: 'test',
    version: 'test',
    ...context,
    error,
  });
}

test('structured Edge exceptions retain correlation and controlled error details', () => {
  const requestId = randomUUID();
  const traceId = randomUUID().replaceAll('-', '');
  const inputLabel = ['generated', 'sample', 'label'].join(' ');
  const message = `Request timeout for ${inputLabel}`;
  const errors = [message, new Error(message), { message, code: inputLabel, status: '503' }];

  for (const error of errors) {
    const record = recordException(error, { request_id: requestId, trace_id: traceId });

    expect(record).toMatchObject({
      request_id: requestId,
      trace_id: traceId,
      error_type: 'timeout',
      error_message: 'timeout',
    });
    expect(record.error_status).toBe(typeof error.status === 'string' ? 503 : undefined);
    expect(record).not.toHaveProperty('error_stack');
    expect(record).not.toHaveProperty('error_code');
    expect(JSON.stringify(record)).not.toContain(inputLabel);
  }
});

test('keeps nested causes out of structured Edge exception records', () => {
  const causeLabel = randomUUID();
  const error = new Error('request failed', { cause: new Error(`timeout ${causeLabel}`) });
  const record = recordException(error);

  expect(record).toMatchObject({ error_type: 'unexpected', error_message: 'unexpected' });
  expect(record).not.toHaveProperty('cause');
  expect(JSON.stringify(record)).not.toContain(causeLabel);
});

test.each([7, true, Symbol('fixture')])('classifies a non-Error throw %p as unexpected', (error) => {
  const record = recordException(error);

  expect(record).toMatchObject({ error_type: 'unexpected', error_message: 'unexpected' });
  expect(record).not.toHaveProperty('error_status');
});

test.each([100, 599])('retains HTTP status %i at the boundary', (status) => {
  expect(recordException({ status }).error_status).toBe(status);
});

test.each([99, 600, 503.5])('omits invalid HTTP status %p', (status) => {
  expect(recordException({ status })).not.toHaveProperty('error_status');
});

test.each([
  ['operation timed out', 'timeout'],
  ['unauthorized request', 'auth'],
  ['invalid input', 'validation'],
  ['upstream request failed', 'external_dependency'],
])('uses the fixed category for a %s exception', (message, category) => {
  const diagnostic = randomUUID();
  const record = recordException(`${message}: ${diagnostic}`);

  expect(record).toMatchObject({ error_type: category, error_message: category });
  expect(JSON.stringify(record)).not.toContain(diagnostic);
});
