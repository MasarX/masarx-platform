const assert = require('node:assert/strict');
const { parseOriginList } = require('../../apps/shared/next-dev-origins');
const { normalizeOutboxLimit, MAX_OUTBOX_QUERY_LIMIT } = require('../../packages/mobile-core/src/outbox');
const { formatDateTime } = require('../../packages/ui/src/pickup-operations-utils');
const { forEachCase, readPropertySettings } = require('../utils/seeded-properties');

test('origin lists trim entries, discard blanks and keep the first occurrence order', () =>
  forEachCase(next => {
    const origins = Array.from({ length: 2 + (next() >>> 16) % 5 }, (_, index) =>
      `site-${next()}-${index}.example.test`,
    );
    const entries = origins.flatMap((origin, index) => [
      ` \t${origin}\n`,
      ' ',
      origins[(next() >>> 16) % (index + 1)],
    ]);
    return { input: entries.join(','), origins };
  }, ({ input, origins }) => {
    assert.deepEqual(parseOriginList(input), origins);
  }));

test('outbox query limits floor fractions, clamp both ends and use the fallback for strings', () =>
  forEachCase(next => {
    const whole = (next() >>> 16) % (MAX_OUTBOX_QUERY_LIMIT + 1);
    const excess = 1 + next() % 10_000;
    return {
      below: -excess,
      within: whole + 0.5,
      above: MAX_OUTBOX_QUERY_LIMIT + excess,
      text: String(whole),
      fallback: (whole + 1) % (MAX_OUTBOX_QUERY_LIMIT + 1),
    };
  }, ({ below, within, above, text, fallback }) => {
    assert.equal(normalizeOutboxLimit(below, fallback), 0);
    assert.equal(normalizeOutboxLimit(within, fallback), within - 0.5);
    assert.equal(normalizeOutboxLimit(above, fallback), MAX_OUTBOX_QUERY_LIMIT);
    assert.equal(normalizeOutboxLimit(text, fallback), fallback);
  }));

const locale = 'en-US';
const utcFormatter = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' });
const minuteMs = 60_000;

test.each([
  ['spring forward', '2024-03-10T07:00:00Z', -300, -240],
  ['fall back', '2024-11-03T06:00:00Z', -240, -300],
])('pickup times apply the New York offsets around %s', (_name, transition, beforeOffset, afterOffset) =>
  forEachCase(next => {
    const transitionMs = Date.parse(transition);
    const minutes = (next() >>> 16) % (24 * 60);
    return {
      before: new Date(transitionMs - (minutes + 1) * minuteMs).toISOString(),
      after: new Date(transitionMs + minutes * minuteMs).toISOString(),
      timeZone: 'America/New_York',
    };
  }, ({ before, after, timeZone }) => {
    // Format the known local wall time in UTC to avoid depending on localized punctuation.
    assert.equal(
      formatDateTime(before, locale, timeZone),
      utcFormatter.format(Date.parse(before) + beforeOffset * minuteMs),
    );
    assert.equal(
      formatDateTime(after, locale, timeZone),
      utcFormatter.format(Date.parse(after) + afterOffset * minuteMs),
    );
  }));

test('the same seed replays the sequence, including seed zero', () => {
  const sequence = (seed, runs) => {
    const cases = [];
    forEachCase(next => next(), value => cases.push(value), { seed, runs });
    return cases;
  };
  const cases = sequence(0, 8);
  assert.deepEqual(cases, sequence(0, 8));
  assert.deepEqual(cases.slice(0, 4), sequence(0, 4));
  assert.notDeepEqual(cases, sequence(1, 8));
  assert.equal(new Set(cases).size, 8);
  assert.deepEqual(readPropertySettings({ PROPERTY_TEST_SEED: '0', PROPERTY_TEST_RUNS: '1' }), { seed: 0, runs: 1 });
});

test.each([
  ['PROPERTY_TEST_SEED', ''],
  ['PROPERTY_TEST_SEED', '-1'],
  ['PROPERTY_TEST_SEED', '4294967296'],
  ['PROPERTY_TEST_SEED', '1.5'],
  ['PROPERTY_TEST_SEED', 'bad'],
  ['PROPERTY_TEST_RUNS', ''],
  ['PROPERTY_TEST_RUNS', '0'],
  ['PROPERTY_TEST_RUNS', '-2'],
  ['PROPERTY_TEST_RUNS', '1.5'],
  ['PROPERTY_TEST_RUNS', '10001'],
  ['PROPERTY_TEST_RUNS', '1e3'],
])('invalid setting %s=%j fails before generating inputs', (name, value) => {
  assert.throws(() => readPropertySettings({ [name]: value }), { message: new RegExp(`^${name} must be a decimal integer`) });
});

test('a failed property reports the replay settings, one-based index and generated input', () => {
  let checked = 0;
  assert.throws(
    () => forEachCase(() => ({ value: 'fixture' }), () => {
      if (++checked === 2) throw new Error('fixture mismatch');
    }, { seed: 17, runs: 3 }),
    error => {
      assert.equal(error.message, 'PROPERTY_TEST_SEED=17 PROPERTY_TEST_RUNS=3 case 2 input {"value":"fixture"}\nfixture mismatch');
      assert.equal(error.cause?.message, 'fixture mismatch');
      return true;
    },
  );
  assert.equal(checked, 2);
});
