const assert = require('node:assert/strict');
const { isDay } = require('../../../scripts/ci/nightly-result.cjs');

test('nightly dates accept real Gregorian month boundaries and reject overflow', () => {
  const seed = process.env.NIGHTLY_PROPERTY_SEED ?? '00000392';
  const cases = Number(process.env.NIGHTLY_PROPERTY_CASES ?? 32);
  assert.match(seed, /^[0-9a-f]{8}$/);
  assert(Number.isSafeInteger(cases) && cases >= 1 && cases <= 10_000);
  let state = parseInt(seed, 16);
  const next = () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0);

  for (let index = 0; index < cases; index++) {
    const year = 1900 + next() % 500;
    const month = 1 + (next() >>> 16) % 12;
    const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    const last = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
    const prefix = `${year}-${String(month).padStart(2, '0')}-`;
    const context = `${prefix} seed ${seed} case ${index + 1}`;
    assert.equal(isDay(`${prefix}01`), true, context);
    assert.equal(isDay(`${prefix}${last}`), true, context);
    assert.equal(isDay(`${prefix}${last + 1}`), false, context);
    assert.equal(isDay(`${prefix}00`), false, context);
  }
});
