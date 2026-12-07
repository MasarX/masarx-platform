const { failureCode, formatFailure } = require('../../../scripts/ci-hosted/console-v2-auth-qualification.cjs');

describe('Auth qualification failure codes', () => {
  test.each([
    ['image policy denial', { code: 'DOCKER_IMAGE_POLICY_DENIED' }, 'DOCKER_IMAGE_POLICY_DENIED'],
    ['runner timeout with a signal', { failure: { timeout: true, signal: 'SIGTERM' } }, 'TIMEOUT_OR_LIMIT'],
    ['named timeout', { name: 'TimeoutError' }, 'TIMEOUT_OR_LIMIT'],
    ['child process timeout', { code: 'ETIMEDOUT' }, 'TIMEOUT_OR_LIMIT'],
    ['child process output limit', { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }, 'TIMEOUT_OR_LIMIT'],
    ['failed assertion', { code: 'ERR_ASSERTION' }, 'CHECK_FAILED'],
    ['malformed output', new SyntaxError('Invalid JSON'), 'INVALID_OUTPUT'],
    ['runner signal', { failure: { signal: 'SIGTERM' } }, 'COMMAND_SIGNAL'],
    ['child process signal', { signal: 'SIGTERM' }, 'COMMAND_SIGNAL'],
    ['unclassified error', new Error('Synthetic failure'), 'OPERATION_FAILED'],
  ])('classifies %s', (_description, error, code) => {
    expect(failureCode(error)).toBe(code);
  });

  test('keeps the image policy denial code when the command exits nonzero', () => {
    const error = { code: 'DOCKER_IMAGE_POLICY_DENIED', failure: { exitCode: 1 } };

    expect(formatFailure('isolatedSupabase', 'imagePolicy', error)).toEqual({
      reason: { step: 'imagePolicy', code: 'DOCKER_IMAGE_POLICY_DENIED', exitCode: 1 },
      line: 'isolatedSupabase: FAIL imagePolicy DOCKER_IMAGE_POLICY_DENIED exit=1',
    });
  });

  test.each([
    ['runner exit code', { failure: { exitCode: 7 }, status: 1 }],
    ['child process status', { status: 7 }],
  ])('prints the numeric %s without exposing raw diagnostics', (_description, fields) => {
    const credential = Buffer.from('synthetic credential seed').toString('base64url');
    const message = `Synthetic command output: Bearer ${credential}`;
    const error = Object.assign(new Error(message), fields, { stdout: message, stderr: message });

    expect(formatFailure('isolatedSupabase', 'stackStart', error)).toEqual({
      reason: { step: 'stackStart', code: 'COMMAND_EXIT', exitCode: 7 },
      line: 'isolatedSupabase: FAIL stackStart COMMAND_EXIT exit=7',
    });
  });

  test.each([
    ['missing status', {}],
    ['string status', { status: '7' }],
    ['fractional exit code', { failure: { exitCode: 7.5 } }],
  ])('omits the exit suffix for %s', (_description, error) => {
    expect(formatFailure('isolatedSupabase', 'stackStart', error)).toEqual({
      reason: { step: 'stackStart', code: 'OPERATION_FAILED', exitCode: undefined },
      line: 'isolatedSupabase: FAIL stackStart OPERATION_FAILED',
    });
  });
});
