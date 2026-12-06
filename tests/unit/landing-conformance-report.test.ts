import { buildConformanceReport } from "../landing-e2e/conformance-report";

const conformance = "public-tracking/focus-not-obscured";
const hiddenFocus = "track-ar/results@390: focused #zoom is entirely hidden";

test("reports each case's observed focus conformance when the screen matches a failing baseline", () => {
  const evidence = { "track-en/results@390": 9, "track-ar/results@390": 9 };
  const { report, matchesBaseline, actual, expected } = buildConformanceReport(conformance, "fail", {
    "track-en/results@390": [],
    "track-ar/results@390": [hiddenFocus, hiddenFocus],
  }, evidence);

  expect(actual).toEqual(expected);
  expect(matchesBaseline).toBe(true);
  expect(report).toEqual({
    conformance,
    baseline: "fail",
    observed: "fail",
    cases: [
      { caseKey: "track-en/results@390", observed: "pass" },
      { caseKey: "track-ar/results@390", observed: "fail" },
    ],
    failures: [hiddenFocus],
    evidence,
  });
});

test("rejects a regression against a passing baseline and a fix against a failing baseline", () => {
  const regression = buildConformanceReport(conformance, "pass", { "track-ar/results@390": [hiddenFocus] }, {});
  expect(regression.matchesBaseline).toBe(false);
  expect(regression.actual).toEqual({ status: "fail", failures: [hiddenFocus] });
  expect(regression.expected).toEqual({ status: "pass", failures: [] });

  const fix = buildConformanceReport(conformance, "fail", { "track-ar/results@390": [] }, {});
  expect(fix.matchesBaseline).toBe(false);
  expect(fix.actual).toEqual({ status: "pass", failures: [] });
  expect(fix.expected).toEqual({ status: "fail", failures: [] });
});
