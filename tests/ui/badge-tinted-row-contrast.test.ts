import * as fs from "fs";
import * as path from "path";
import { THEMES, contrast, over, rgb } from "./ui-token-contrast";

// #1825: shared semantic Badge tones must clear WCAG 2.2 AA 4.5:1 normal-text contrast
// over both plain and tinted rows/containers on --ui-paper and --ui-surface in light and dark themes.
const ROOT = path.join(__dirname, "..", "..");
const MIN_TEXT_CONTRAST = 4.5;
const SEMANTIC_TONES = ["success", "warning", "danger", "info"] as const;
type SemanticTone = (typeof SEMANTIC_TONES)[number];
const BASE_SURFACES = ["--ui-paper", "--ui-surface"] as const;

type BadgeToneSpec = {
  tone: SemanticTone;
  bgToken: string;
  bgAlpha: number;
  textToken: string;
};

type ContainerTint = {
  source: string;
  token: string;
  alpha: number;
};

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(ROOT, relPath), "utf8");
}

function readSemanticBadgeSpecs(): BadgeToneSpec[] {
  const src = readRepoFile("packages/ui/src/badge.tsx");
  return SEMANTIC_TONES.map((tone) => {
    const pattern = new RegExp(
      `if\\s*\\(tone\\s*===\\s*"${tone}"\\)\\s*return\\s*"([^"]+)"`,
    );
    const match = src.match(pattern);
    if (!match?.[1]) {
      throw new Error(`Unable to read Badge tone classes for "${tone}" in packages/ui/src/badge.tsx`);
    }
    const classes = match[1];
    const bgMatch = classes.match(/bg-\[rgb\(var\((--ui-[\w-]+)\)\/([\d.]+)\)\]/);
    const textMatch = classes.match(/text-\[rgb\(var\((--ui-[\w-]+)\)\)\]/);
    if (!bgMatch?.[1] || !bgMatch[2] || !textMatch?.[1]) {
      throw new Error(`Unable to parse semantic badge tokens for "${tone}" from "${classes}"`);
    }
    return {
      tone,
      bgToken: bgMatch[1],
      bgAlpha: Number(bgMatch[2]),
      textToken: textMatch[1],
    };
  });
}

function readContainerTints(relPath: string): ContainerTint[] {
  const src = readRepoFile(relPath);
  const seen = new Set<string>();
  const tints: ContainerTint[] = [];
  for (const match of src.matchAll(/bg-\[rgb\(var\((--ui-(?:success|warning|danger|info))\)\/([\d.]+)\)\]/g)) {
    const token = match[1];
    const alphaRaw = match[2];
    if (!token || !alphaRaw) continue;
    const alpha = Number(alphaRaw);
    const key = `${token}@${alpha}`;
    if (seen.has(key)) continue;
    seen.add(key);
    tints.push({ source: relPath, token, alpha });
  }
  if (tints.length === 0) {
    throw new Error(`Expected semantic container tints in ${relPath}`);
  }
  return tints;
}

const BADGE_SPECS = readSemanticBadgeSpecs();
const COD_ROW_TINTS = readContainerTints("packages/ui/src/cod-reconciliation-page.tsx");
const SIBLING_CONTAINER_TINTS = [
  ...readContainerTints("packages/ui/src/dashboard-page.tsx"),
  ...readContainerTints("packages/ui/src/resource-import-page.tsx"),
  ...readContainerTints("packages/ui/src/onboarding-readiness-page.tsx"),
];

describe("shared Badge contrast over plain and tinted rows (#1825)", () => {
  it("parses all semantic badge tones and COD reconciliation tinted-row classes from source", () => {
    expect(BADGE_SPECS.map((spec) => spec.tone)).toEqual([...SEMANTIC_TONES]);
    expect(COD_ROW_TINTS.map(({ token, alpha }) => `${token}@${alpha}`)).toEqual(
      expect.arrayContaining(["--ui-danger@0.06", "--ui-warning@0.06"]),
    );
  });

  it.each(Object.entries(THEMES))(
    "keeps every semantic Badge tone at >= 4.5:1 on plain paper and surface in %s theme",
    (theme, vars) => {
      const failures: Array<{ theme: string; base: string; tone: string; ratio: number }> = [];
      for (const base of BASE_SURFACES) {
        const baseRgb = rgb(base, vars);
        for (const spec of BADGE_SPECS) {
          const badgeBg = over(rgb(spec.bgToken, vars), spec.bgAlpha, baseRgb);
          const ratio = contrast(rgb(spec.textToken, vars), badgeBg);
          if (ratio < MIN_TEXT_CONTRAST) {
            failures.push({ theme, base, tone: spec.tone, ratio: Number(ratio.toFixed(3)) });
          }
        }
      }
      expect(failures).toEqual([]);
    },
  );

  it.each(Object.entries(THEMES))(
    "keeps every semantic Badge tone at >= 4.5:1 over 6% tinted rows on paper and surface in %s theme",
    (theme, vars) => {
      const failures: Array<{
        theme: string;
        base: string;
        tone: string;
        rowTint: string;
        ratio: number;
      }> = [];
      for (const base of BASE_SURFACES) {
        const baseRgb = rgb(base, vars);
        for (const spec of BADGE_SPECS) {
          const matchingRowBg = over(rgb(spec.bgToken, vars), 0.06, baseRgb);
          const matchingBadgeBg = over(rgb(spec.bgToken, vars), spec.bgAlpha, matchingRowBg);
          const matchingRatio = contrast(rgb(spec.textToken, vars), matchingBadgeBg);
          if (matchingRatio < MIN_TEXT_CONTRAST) {
            failures.push({
              theme,
              base,
              tone: spec.tone,
              rowTint: `${spec.bgToken}@0.06`,
              ratio: Number(matchingRatio.toFixed(3)),
            });
          }

          for (const row of COD_ROW_TINTS) {
            const rowBg = over(rgb(row.token, vars), row.alpha, baseRgb);
            const badgeBg = over(rgb(spec.bgToken, vars), spec.bgAlpha, rowBg);
            const ratio = contrast(rgb(spec.textToken, vars), badgeBg);
            if (ratio < MIN_TEXT_CONTRAST) {
              failures.push({
                theme,
                base,
                tone: spec.tone,
                rowTint: `${row.token}@${row.alpha}`,
                ratio: Number(ratio.toFixed(3)),
              });
            }
          }
        }
      }
      expect(failures).toEqual([]);
    },
  );

  it.each(Object.entries(THEMES))(
    "keeps semantic Badge tones at >= 4.5:1 inside sibling tinted containers (6%-10%) in %s theme",
    (theme, vars) => {
      const failures: Array<{
        theme: string;
        base: string;
        tone: string;
        container: string;
        ratio: number;
      }> = [];
      for (const base of BASE_SURFACES) {
        const baseRgb = rgb(base, vars);
        for (const container of SIBLING_CONTAINER_TINTS) {
          const containerBg = over(rgb(container.token, vars), container.alpha, baseRgb);
          for (const spec of BADGE_SPECS) {
            const badgeBg = over(rgb(spec.bgToken, vars), spec.bgAlpha, containerBg);
            const ratio = contrast(rgb(spec.textToken, vars), badgeBg);
            if (ratio < MIN_TEXT_CONTRAST) {
              failures.push({
                theme,
                base,
                tone: spec.tone,
                container: `${container.source}:${container.token}@${container.alpha}`,
                ratio: Number(ratio.toFixed(3)),
              });
            }
          }
        }
      }
      expect(failures).toEqual([]);
    },
  );

  it.each(Object.entries(THEMES))(
    "keeps opaque accent and neutral Badge variants at >= 4.5:1 in %s theme",
    (_theme, vars) => {
      const src = readRepoFile("packages/ui/src/badge.tsx");
      expect(src).toContain('if (tone === "accent") return "bg-ui-accent-soft text-ui-ink";');
      expect(src).toContain('return "bg-ui-surface text-ui-muted border border-ui-border";');
      expect(contrast(rgb("--ui-ink", vars), rgb("--ui-accent-soft", vars))).toBeGreaterThanOrEqual(MIN_TEXT_CONTRAST);
      expect(contrast(rgb("--ui-muted", vars), rgb("--ui-surface", vars))).toBeGreaterThanOrEqual(MIN_TEXT_CONTRAST);
    },
  );
});
