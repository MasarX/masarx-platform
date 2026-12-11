// #2242: every FieldOps tap-target size reads MIN_TOUCH_TARGET_PX
// (apps/fieldops/src/mobile-a11y-audit.ts), the floor the
// mobile-a11y.touch-target-too-small rule checks. A literal 44 copy of that
// floor would not follow it if it changed.

import * as fs from "node:fs";
import * as path from "node:path";

const repoRoot = path.resolve(__dirname, "../../..");
const srcRoot = path.join(repoRoot, "apps/fieldops/src");

type Form = {
  readonly form: string;
  readonly pattern: RegExp;
  readonly sample: string;
};

// Each way a literal 44 can size a tap target, with one sample it must catch.
const FORMS: readonly Form[] = [
  {
    form: "style size key",
    pattern: /\b(?:min)?(?:[Ww]idth|[Hh]eight)\s*:\s*44\b/g,
    sample: "style={{ minHeight: 44, minWidth: 44 }}",
  },
  {
    form: "tap slot prop",
    pattern: /\b(?:slot|hitSlop)=\{\s*44\s*\}/g,
    sample: "<FxIconButton slot={44} />",
  },
  {
    form: "floor clamp",
    pattern: /Math\.max\([^)]*\b44\b[^)]*\)/g,
    sample: "const box = Math.max(size, 44);",
  },
  {
    form: "hitSlop sum",
    pattern: /(?<![\w.])44\s*-\s*[A-Za-z_(]/g,
    sample: "const slop = (44 - size) / 2;",
  },
];

// A 44 that is not a tap-target size, so it stays a literal.
const NOT_TAP_TARGETS: readonly string[] = [
  "fontSize: 44",
  "transform: [{ translateY: -44 }]",
  "new ArrayBuffer(44 + numSamples * 2)",
  "sheetDragHandleWidth: 44",
  "<Rect x={78} y={74} width={44} height={6} />",
  "heightPx: 44",
];

// Literal 44s caught above that size a box which is not the tap target.
const EXEMPT: Readonly<Record<string, { count: number; reason: string }>> = {
  "mobile-v2-more-screen.tsx": {
    count: 2,
    reason: "initials avatar in the identity card; it is not pressable",
  },
  "mobile-v2-role-select-screen.tsx": {
    count: 2,
    reason: "icon tile inside the role card, which is the tap target",
  },
  "mobile-v2-sheet-task-filters.tsx": {
    count: 1,
    reason: "track width of the 44x26 design switch, not a floor",
  },
};

function findMatches(text: string): string[] {
  const found: string[] = [];
  for (const { pattern } of FORMS) {
    for (const match of text.matchAll(pattern)) found.push(match[0]);
  }
  return found;
}

function sourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "node_modules") files.push(...sourceFiles(full));
    } else if (/\.(?:ts|tsx|js|jsx)$/.test(entry.name)) {
      files.push(full);
    }
  }
  return files;
}

function literalTapTargets(): Map<string, string[]> {
  const byFile = new Map<string, string[]>();
  for (const file of sourceFiles(srcRoot)) {
    const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
    const hits: string[] = [];
    lines.forEach((line, index) => {
      for (const match of findMatches(line)) {
        hits.push(`${index + 1}: ${match}`);
      }
    });
    if (hits.length) {
      byFile.set(path.relative(srcRoot, file).split(path.sep).join("/"), hits);
    }
  }
  return byFile;
}

describe("FieldOps tap-target sizes read MIN_TOUCH_TARGET_PX", () => {
  test.each(FORMS.map((f) => [f.form, f.sample] as const))(
    "the scan catches a literal 44 as a %s",
    (_form, sample) => {
      expect(findMatches(sample)).not.toHaveLength(0);
    },
  );

  test.each(NOT_TAP_TARGETS.map((sample) => [sample] as const))(
    "the scan ignores %s",
    (sample) => {
      expect(findMatches(sample)).toEqual([]);
    },
  );

  test("no FieldOps source sizes a tap target with a literal 44", () => {
    const found = literalTapTargets();
    const unexpected: string[] = [];
    for (const [file, hits] of found) {
      if (!(file in EXEMPT)) {
        unexpected.push(...hits.map((hit) => `${file}:${hit}`));
      }
    }
    expect(unexpected).toEqual([]);
  });

  test("each exemption still matches its file, so none goes stale", () => {
    const found = literalTapTargets();
    for (const [file, { count }] of Object.entries(EXEMPT)) {
      expect({ file, count: found.get(file)?.length ?? 0 }).toEqual({
        file,
        count,
      });
    }
  });

  test("the shared floor is exported where the a11y rule reads it", () => {
    const audit = fs.readFileSync(
      path.join(srcRoot, "mobile-a11y-audit.ts"),
      "utf8",
    );
    expect(audit).toMatch(/export const MIN_TOUCH_TARGET_PX = \d+;/);
  });
});
