const { newViolations } = require('../../../scripts/ci-hosted/log-boundary.cjs');

const file = 'supabase/functions/sample/index.ts';

test('reports new raw runtime logs and private structured fields by line', () => {
  const previous = 'console.warn(legacyValue);';
  const proposed = [
    '',
    previous,
    'globalThis.console["error"](',
    '  payload,',
    ');',
    'logStructured("warn", "edge.request.failed", { request_id: requestId, recipient_name: input });',
    'logStructured("warn", "edge.request.failed", { request_id: requestId, error });',
  ].join('\n');

  expect(newViolations(file, previous, proposed).map(({ line, rule }) => [line, rule])).toEqual([
    [3, 'direct console log'],
    [6, 'private structured log field'],
  ]);
});

test('an extra copy of an unchanged log is a new violation', () => {
  const source = 'console.error(raw);';
  expect(newViolations(file, source, `${source}\n${source}`).map(({ line }) => line)).toEqual([2]);
});
