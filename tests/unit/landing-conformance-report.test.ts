import { buildConformanceReport } from "../landing-e2e/conformance-report";

const conformance = "public-tracking/focus-not-obscured";
const hiddenFocus = "track-ar/results@390: focused #zoom is entirely hidden";
const hiddenEnglishFocus = "track-en/results@390: focused #zoom is entirely hidden";
const hiddenExpand = "track-en/results@390: focused #expand is entirely hidden";

test("reports each case's observed focus conformance when the screen matches a failing baseline", () => {
  const evidence = { "track-en/results@390": 9, "track-ar/results@390": 9 };
  const baseline = { status: "fail", failures: [hiddenFocus] } as const;
  const { report, matchesBaseline, actual, expected } = buildConformanceReport(conformance, baseline, {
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

test("matches a passing baseline with no observed failures", () => {
  const { matchesBaseline, actual, expected } = buildConformanceReport(conformance, { status: "pass" }, [], {});
  expect(matchesBaseline).toBe(true);
  expect(actual).toEqual({ status: "pass", failures: [] });
  expect(actual).toEqual(expected);
});

test("rejects a regression against a passing baseline and a fix against a failing baseline", () => {
  const regression = buildConformanceReport(conformance, { status: "pass" }, { "track-ar/results@390": [hiddenFocus] }, {});
  expect(regression.matchesBaseline).toBe(false);
  expect(regression.actual).toEqual({ status: "fail", failures: [hiddenFocus] });
  expect(regression.expected).toEqual({ status: "pass", failures: [] });

  const fix = buildConformanceReport(
    conformance, { status: "fail", failures: [hiddenFocus] }, { "track-ar/results@390": [] }, {},
  );
  expect(fix.matchesBaseline).toBe(false);
  expect(fix.actual).toEqual({ status: "pass", failures: [] });
  expect(fix.expected).toEqual({ status: "fail", failures: [hiddenFocus] });
});

test("matches a failing baseline regardless of failure ID order and duplicate observations", () => {
  const { matchesBaseline, actual, expected } = buildConformanceReport(
    conformance,
    { status: "fail", failures: [hiddenEnglishFocus, hiddenFocus] },
    [hiddenFocus, hiddenEnglishFocus, hiddenFocus],
    {},
  );
  expect(matchesBaseline).toBe(true);
  expect(actual).toEqual({ status: "fail", failures: [hiddenFocus, hiddenEnglishFocus] });
  expect(actual).toEqual(expected);
});

test.each<[string, string[], string[]]>([
  ["a missing failure", [hiddenFocus, hiddenEnglishFocus], [hiddenFocus]],
  ["an additional failure", [hiddenFocus], [hiddenFocus, hiddenEnglishFocus]],
  ["a substituted failure", [hiddenFocus, hiddenEnglishFocus], [hiddenFocus, hiddenExpand]],
])("rejects %s against a failing baseline", (_scenario, recorded, observed) => {
  const { matchesBaseline, actual, expected } = buildConformanceReport(
    conformance, { status: "fail", failures: recorded }, observed, {},
  );
  expect(matchesBaseline).toBe(false);
  expect(actual).toEqual({ status: "fail", failures: observed });
  expect(expected).toEqual({ status: "fail", failures: recorded });
});

test.each<[string, { failures?: unknown }]>([
  ["missing", {}],
  ["empty", { failures: [] }],
  ["blank", { failures: [" "] }],
  ["non-string", { failures: [1] }],
  ["non-array", { failures: hiddenFocus }],
])("rejects a failing baseline with %s failure IDs", (_scenario, record) => {
  expect(() => buildConformanceReport(conformance, { ...record, status: "fail" }, [hiddenFocus], {}))
    .toThrow(`${conformance}: a fail record needs a non-empty "failures" array of failure IDs`);
});

test.each<["pass" | "na"]>([["pass"], ["na"]])("rejects a %s baseline carrying failure IDs", (status) => {
  expect(() => buildConformanceReport(conformance, { status, failures: [hiddenFocus] }, [], {}))
    .toThrow(`${conformance}: only a fail record carries "failures"`);
});
