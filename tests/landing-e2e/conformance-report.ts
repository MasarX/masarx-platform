type ObservedStatus = "pass" | "fail";
type BaselineStatus = ObservedStatus | "na";
export type ConformanceFailures = string[] | Record<string, string[]>;

function observedStatus(failures: readonly string[]): ObservedStatus {
  return failures.length ? "fail" : "pass";
}

export function buildConformanceReport(
  conformance: string,
  baseline: BaselineStatus,
  findings: ConformanceFailures,
  evidence: unknown,
) {
  const hasCases = !Array.isArray(findings);
  const cases = hasCases
    ? Object.entries(findings).map(([caseKey, failures]) => ({ caseKey, observed: observedStatus(failures) }))
    : undefined;
  const failures = [...new Set(hasCases ? Object.values(findings).flat() : findings)];
  const observed = observedStatus(failures);

  return {
    report: { conformance, baseline, observed, cases, failures, evidence },
    matchesBaseline: observed === baseline,
    actual: { status: observed, failures },
    expected: { status: baseline, failures: baseline === "fail" ? failures : [] },
  };
}
