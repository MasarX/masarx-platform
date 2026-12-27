const {
  benchmarkBulkSelectionImport,
  benchmarkListRendering,
  buildTrackingMapRequestPlan,
  makeSyntheticRows,
  runBenchmark,
} = require('../../../scripts/frontend/performance-benchmark.cjs');

describe('frontend performance benchmark harness', () => {
  test('uses a stable 10k synthetic dataset and bounded list rendering sample', () => {
    const rows = makeSyntheticRows();
    const result = benchmarkListRendering(rows);

    expect(rows).toHaveLength(10_000);
    expect(result.rows).toBe(10_000);
    expect(result.renderedRows).toBe(40);
    expect(result.renderedRows).toBeLessThan(result.rows);
  });

  test('processes every selected row through deterministic import batches', () => {
    const result = benchmarkBulkSelectionImport(makeSyntheticRows());

    expect(result.selectedRows).toBe(10_000);
    expect(result.importedRows).toBe(10_000);
    expect(result.batchSize).toBe(250);
    expect(result.batches).toBe(40);
    expect(result.checksum).toBe(49_995_000);
  });

  test('reports the tracking map mock contract request plan', () => {
    expect(buildTrackingMapRequestPlan(10_000)).toEqual({
      mode: 'mock-contract-plan',
      resources: {
        shipments: 50,
        shipment_directory: 50,
        geocodes: 1,
        hubs: 1,
        canonical_districts: 1,
      },
      requestCount: 103,
      waterfallDepth: 2,
      pageSize: 200,
    });
  });

  test('keeps unavailable local evidence explicit', () => {
    const result = runBenchmark();
    expect(result.deterministic).toBe(true);
    expect(result.markerUpdates.status).toBe('unavailable');
    expect(result.bundles).toEqual(expect.any(Object));
  });
});
