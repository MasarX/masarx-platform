type ObservedStatus = "pass" | "fail";
type BaselineStatus = ObservedStatus | "na";
type ConformanceBaseline = { status: BaselineStatus; failures?: unknown };
export type ConformanceFailures = string[] | Record<string, string[]>;

function observedStatus(failures: readonly string[]): ObservedStatus {
  return failures.length ? "fail" : "pass";
}

function sortedFailureIds(failures: readonly string[]): string[] {
  return [...new Set(failures)].sort();
}

function recordedFailureIds(conformance: string, baseline: ConformanceBaseline): string[] {
  if (baseline.status !== "fail") {
    if (baseline.failures !== undefined) {
      throw new Error(`${conformance}: only a fail record carries "failures"`);
    }
    return [];
  }

  const { failures } = baseline;
  if (!Array.isArray(failures) || failures.length === 0 ||
    failures.some((id) => typeof id !== "string" || !id.trim())) {
    throw new Error(`${conformance}: a fail record needs a non-empty "failures" array of failure IDs`);
  }
  return sortedFailureIds(failures);
}

export function buildConformanceReport(
  conformance: string,
  baseline: ConformanceBaseline,
  findings: ConformanceFailures,
  evidence: unknown,
) {
  const hasCases = !Array.isArray(findings);
  const cases = hasCases
    ? Object.entries(findings).map(([caseKey, failures]) => ({ caseKey, observed: observedStatus(failures) }))
    : undefined;
  const failures = sortedFailureIds(hasCases ? Object.values(findings).flat() : findings);
  const observed = observedStatus(failures);
  const expectedFailures = recordedFailureIds(conformance, baseline);

  return {
    report: { conformance, baseline: baseline.status, observed, cases, failures, evidence },
    matchesBaseline: observed === baseline.status &&
      failures.length === expectedFailures.length &&
      failures.every((id, index) => id === expectedFailures[index]),
    actual: { status: observed, failures },
    expected: { status: baseline.status, failures: expectedFailures },
  };
}
