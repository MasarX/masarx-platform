// #1761: a number shown on a FieldOps screen goes through the numeral policy
// (formatMobileV2Number, formatMobileV2Amount or the currency helper with the
// display locale), never String(), toFixed(), toLocaleString() or a bare count.
// On main this fails: the Today screen alone shows seven String() values.
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const SRC = resolve(__dirname, "../../../apps/fieldops/src");
const LITERAL_BASELINE = resolve(__dirname, "../../../scripts/tooling/i18n-literal-baseline/apps/fieldops/src");

// shortcut: a text scan cannot see types, so a bare `{count}` of a number is not caught; move to a typed lint rule if one slips through.
const RAW_NUMBER: ReadonlyArray<readonly [string, RegExp]> = [
  ["String() of a shown value", /(?:\.replace\(\s*"[^"]*"\s*,\s*|\(\)\s*=>\s*|\{\s*)String\(/g],
  ["toFixed()", /\.toFixed\(/g],
  ["toLocaleString() without the policy", /\.toLocaleString\(\s*\)/g],
  ["a count inserted as is", /\{\s*[\w.?!]+\.length\s*\}/g],
];
const DISPLAY_LOCALE = /\b(?:props|ctx)\.locale\b/;
const REACT_KEY = /\bkey=\{/;

// Sites whose text is still English or a clock; each moves to the policy with its strings.
const PENDING: Readonly<Record<string, { readonly max: number; readonly item: string }>> = {
  // Header chain (#1760), English toasts (#1191) and the arrival clock (#1653).
  "mobile-v2-preview-screen.tsx": { max: 14, item: "#1760" },
  // The action readback count; a trunk test pins it in Latin (#1758).
  "mobile-v2-stop-screen.tsx": { max: 1, item: "#1758" },
};

// Comments keep their line breaks so reported line numbers stay right.
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, ""))
    .replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
}

function rawNumbers(source: string): string[] {
  const code = stripComments(source);
  const lines = code.split("\n");
  const hits: string[] = [];
  for (const [why, pattern] of RAW_NUMBER) {
    for (const match of code.matchAll(pattern)) {
      const line = code.slice(0, match.index).split("\n").length;
      if (!REACT_KEY.test(lines[line - 1] ?? "")) hits.push(`${line}: ${why}`);
    }
  }
  return hits;
}

const screens = readdirSync(SRC).filter((name) => /screen[^/]*\.tsx$/.test(name));
const baseline = new Set(readdirSync(LITERAL_BASELINE));

describe("FieldOps screens show numbers through the numeral policy (#1761)", () => {
  test("the scan finds each kind of raw number", () => {
    const sample = [
      'a.replace("{n}", String(n))',
      'a.replace("{n}", () => String(n))',
      "<Text>{String(n)}</Text>",
      "x.toFixed(1)",
      "x.toLocaleString()",
      "<Text>{rows.length}</Text>",
      "`${rows.length} rows`",
      "// x.toFixed(1)",
      "<View key={`${i}-${rows.length}`} />",
      'String(props.email ?? "").trim()',
    ].join("\n");
    expect(rawNumbers(sample).map((hit) => hit.split(":")[0])).toEqual(["1", "2", "3", "4", "5", "6", "7"]);
  });

  test.each(screens)("%s shows no raw number", (name) => {
    const source = readFileSync(resolve(SRC, name), "utf8").replace(/\r\n/g, "\n");
    const hits = rawNumbers(source);
    const pending = PENDING[name];
    if (pending) {
      expect(hits.length).toBeLessThanOrEqual(pending.max);
      return;
    }
    if (!DISPLAY_LOCALE.test(stripComments(source))) {
      // A screen with no display locale is English-only (#1191); its literals are on the baseline.
      if (hits.length > 0) expect(baseline.has(`literal-${name}.txt`)).toBe(true);
      return;
    }
    expect(hits).toEqual([]);
  });
});
