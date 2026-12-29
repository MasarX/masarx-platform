function measuredBoxes(report, label, requested) {
  const measured = report?.config?.boxes_per_shipment;
  if (measured == null || measured !== requested) {
    const actual = measured == null ? "missing" : JSON.stringify(measured);
    throw new Error(
      `${label}: expected config.boxes_per_shipment=${requested}, received ${actual}`,
    );
  }
  return measured;
}

function validateBenchmarkSummary(
  report,
  { label, boxes, iterations, targetDownloadMs = 100 },
) {
  measuredBoxes(report, label, boxes);

  const configuredIterations = report?.config?.iterations;
  if (configuredIterations !== iterations) {
    throw new Error(
      `${label}: expected config.iterations=${iterations}, received ${configuredIterations == null ? "missing" : JSON.stringify(configuredIterations)}`,
    );
  }

  const configuredTarget = report?.config?.target_download_ms;
  if (configuredTarget !== targetDownloadMs) {
    throw new Error(
      `${label}: expected config.target_download_ms=${targetDownloadMs}, received ${configuredTarget == null ? "missing" : JSON.stringify(configuredTarget)}`,
    );
  }

  const samples = report?.samples;
  if (!Array.isArray(samples) || samples.length !== iterations) {
    throw new Error(
      `${label}: expected ${iterations} complete samples, received ${Array.isArray(samples) ? samples.length : "missing"}`,
    );
  }

  for (const request of ["first_request", "second_request"]) {
    const metrics = report?.metrics?.[request];
    if (!metrics || metrics.sample_count !== iterations) {
      throw new Error(
        `${label}: expected ${iterations} ${request} measurements, received ${metrics?.sample_count ?? "missing"}`,
      );
    }
    if (
      ![metrics.p50_ms, metrics.p95_ms, metrics.hit_rate].every(Number.isFinite)
    ) {
      throw new Error(`${label}: ${request} metrics are incomplete`);
    }

    for (const [index, sample] of samples.entries()) {
      const measurement = sample?.[request];
      if (
        !measurement ||
        !Number.isFinite(measurement.api_ms) ||
        !["hit", "miss"].includes(measurement.classification)
      ) {
        throw new Error(
          `${label}: ${request} sample ${index + 1} is incomplete`,
        );
      }
    }
  }

  return {
    boxes,
    iterations,
    target_download_ms: targetDownloadMs,
    first_request: report.metrics.first_request,
    second_request: report.metrics.second_request,
    retry_count: Array.isArray(report.retries) ? report.retries.length : 0,
  };
}

module.exports = { measuredBoxes, validateBenchmarkSummary };
