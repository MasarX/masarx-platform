const { assertionValue } = require('../../../scripts/ci-hosted/fieldops-case-evidence.cjs');

test('retains failed-delivery evidence and omits note text even when it matches a safe value', () => {
  const evidence = {
    state: 'failed',
    status: 'failed',
    outcome: 'failed',
    failed_delivery: { reason_code: 'recipient_unavailable', reattempt: true, note: 'failed' },
  };

  expect(assertionValue(evidence, [])).toEqual({
    state: 'failed',
    status: 'failed',
    outcome: 'failed',
    failed_delivery: { reason_code: 'recipient_unavailable', reattempt: true },
  });
});
