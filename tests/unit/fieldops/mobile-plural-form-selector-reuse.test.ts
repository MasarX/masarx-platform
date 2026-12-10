// FieldOps picks a plural catalog form in one place (#2223): `selectFieldOpsPluralForm` in
// src/i18n/plural.ts. A caller that reads the CLDR category and chooses a form itself, by a
// category comparison, a switch case or its own map, repeats that rule and drifts from it.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const APP = resolve(__dirname, "../../../apps/fieldops");
const SELECTOR = "src/i18n/plural.ts";

function sources(): string[] {
  const files = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) return files(path);
      return /\.tsx?$/.test(name) ? [path] : [];
    });
  return [join(APP, "App.tsx"), ...files(join(APP, "src"))];
}

// Only Arabic has the zero, few and many categories, so code that names one picks a form.
// Alternatives: compared after the operator, compared before it, a switch case, and any
// caller that reads the category, which then has to choose the form itself.
const HAND_PICKED = new RegExp(
  String.raw`[=!]==?\s*(["'\x60])(?:zero|few|many)\1` +
    String.raw`|(["'\x60])(?:zero|few|many)\2\s*[=!]==?` +
    String.raw`|\bcase\s+(["'\x60])(?:zero|few|many)\3\s*:` +
    String.raw`|\bselectFieldOpsPluralCategory\s*\(`,
  "g",
);

// One typed sample per form the guard must catch.
const SAMPLES = [
  'category === "zero" ? copy.slotsZero : copy.slotsOther',
  "category == 'few' ? copy.slotsFew : copy.slotsOther",
  'if (category !== "many") return copy.slotsOther;',
  '"zero" === category ? copy.slotsZero : copy.slotsOther',
  'case "few":',
  "case `many` :",
  "const category = selectFieldOpsPluralCategory(locale, count);",
  "switch (selectFieldOpsPluralCategory (locale, count)) {",
];

function handPickedSites(): Record<string, number> {
  return Object.fromEntries(
    sources()
      .filter((path) => relative(APP, path) !== SELECTOR)
      .map(
        (path) =>
          [
            relative(APP, path),
            readFileSync(path, "utf8").match(HAND_PICKED)?.length ?? 0,
          ] as const,
      )
      .filter(([, count]) => count > 0),
  );
}

describe("FieldOps plural forms come from selectFieldOpsPluralForm (#2223)", () => {
  test("the guard catches each hand-written form choice", () => {
    expect(SAMPLES.map((text) => text.match(HAND_PICKED)?.length ?? 0)).toEqual(
      SAMPLES.map(() => 1),
    );
    expect('copy.slotsZero; // "zero" is a word'.match(HAND_PICKED)).toBeNull();
  });

  test("no FieldOps source outside the selector picks a plural form itself", () => {
    expect(handPickedSites()).toEqual({});
  });
});
