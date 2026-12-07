const assert = require('node:assert/strict');
const { isDay } = require('../../../scripts/ci/nightly-result.cjs');
const { forEachCase } = require('../../utils/seeded-properties');

test('nightly dates accept real Gregorian month boundaries and reject overflow', () =>
  forEachCase(next => {
    const year = 1900 + next() % 500;
    const month = 1 + (next() >>> 16) % 12;
    const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    const last = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
    const prefix = `${year}-${String(month).padStart(2, '0')}-`;
    return { prefix, last };
  }, ({ prefix, last }) => {
    assert.equal(isDay(`${prefix}01`), true);
    assert.equal(isDay(`${prefix}${last}`), true);
    assert.equal(isDay(`${prefix}${last + 1}`), false);
    assert.equal(isDay(`${prefix}00`), false);
  }));
