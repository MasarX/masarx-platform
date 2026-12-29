const { measuredBoxes, validateBenchmarkSummary } = require('../integration/label/shipment-print-summary');

describe('shipment print benchmark summary', () => {
  test.each([1, 5])('reads %i boxes per shipment from the report', (boxes) => {
    expect(measuredBoxes({ config: { boxes_per_shipment: boxes } }, 'sample', boxes)).toBe(boxes);
  });

  test.each([
    [{}, 'missing'],
    [{ config: { boxes: 5 } }, 'missing'],
    [{ config: { boxes_per_shipment: null } }, 'missing'],
    [{ config: { boxes_per_shipment: 1 } }, '1'],
    [{ config: { boxes_per_shipment: '5' } }, '"5"'],
  ])('rejects an invalid scenario report %j', (report, actual) => {
    expect(() => measuredBoxes(report, 'multi-optimize', 5)).toThrow(
      `multi-optimize: expected config.boxes_per_shipment=5, received ${actual}`,
    );
  });
});

describe('shipment print benchmark completeness', () => {
  const report = {
    config: { boxes_per_shipment: 1, iterations: 2, target_download_ms: 100 },
    metrics: {
      first_request: { sample_count: 2, p50_ms: 10, p95_ms: 12, hit_rate: 1 },
      second_request: { sample_count: 2, p50_ms: 8, p95_ms: 9, hit_rate: 1 },
    },
    samples: [
      { first_request: { api_ms: 10, classification: 'hit' }, second_request: { api_ms: 8, classification: 'hit' } },
      { first_request: { api_ms: 12, classification: 'hit' }, second_request: { api_ms: 9, classification: 'hit' } },
    ],
    retries: [],
  };

  test('accepts complete first and second request measurements', () => {
    expect(validateBenchmarkSummary(report, { label: 'single-optimize', boxes: 1, iterations: 2 })).toMatchObject({
      boxes: 1,
      iterations: 2,
      retry_count: 0,
    });
  });

  test.each([
    ['missing sample', { samples: report.samples.slice(0, 1) }, 'expected 2 complete samples'],
    ['missing second request metric', { metrics: { ...report.metrics, second_request: { ...report.metrics.second_request, sample_count: 1 } } }, 'expected 2 second_request measurements'],
    ['missing request payload', { samples: [{ first_request: report.samples[0].first_request, second_request: null }, report.samples[1]] }, 'second_request sample 1 is incomplete'],
    ['missing timing metric', { metrics: { ...report.metrics, first_request: { ...report.metrics.first_request, p95_ms: null } } }, 'first_request metrics are incomplete'],
  ])('rejects %s', (_name, change, message) => {
    expect(() => validateBenchmarkSummary({ ...report, ...change }, { label: 'single-optimize', boxes: 1, iterations: 2 })).toThrow(message);
  });
});
