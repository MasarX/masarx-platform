const { matchesDevArchiveReceiptDelta } = require('../../../scripts/deploy/match-dev-archive-receipt-delta.cjs');

const objects = [41, 42, 43, 44].flatMap(week => [
  `archive.api_call_log_2025_w${week}_p0`,
  `archive.webhook_log_2025_w${week}_p0`,
]);
objects.push('archive.decision_log_2025_10_p0');

test.each([
  ['the exact rows in any order', delta => delta.reverse(), true],
  ['an extra row', delta => [...delta, { ...delta[0], direction: 'extra' }], false],
  ['a missing row', delta => delta.slice(1), false],
  ['a different privilege', delta => [{ ...delta[0], privilege: 'UPDATE' }, ...delta.slice(1)], false],
  ['a duplicate replacing an expected row', delta => [delta[1], ...delta.slice(1)], false],
])('matches the DEV archive receipt delta with %s', (_name, change, expected) => {
  const delta = change(objects.map(object => ({
    object, direction: 'missing', object_kind: 'relation', privilege: 'SELECT', column: null, exists: true,
  })));
  expect(matchesDevArchiveReceiptDelta({ seal_valid: true, delta })).toBe(expected);
  expect(matchesDevArchiveReceiptDelta({ seal_valid: false, delta })).toBe(false);
});
