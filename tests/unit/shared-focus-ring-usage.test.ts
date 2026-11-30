// #1199: every keyboard focus ring in shared UI and the web apps is the one shared ring, with no opacity suffix, and reaches 3:1 (WCAG 2.2 1.4.11, 2.4.7) in both themes.
import * as fs from "fs";
import * as path from "path";
import { focusRingClasses } from "../../packages/ui/src/form-classes";

const ROOT = path.join(__dirname, "..", "..");
const SCOPE = ["packages/ui/src", "apps/console", "apps/portal", "apps/shared", "apps/console-v2/src"];
const SKIP_DIRS = new Set(["node_modules", ".next", "dist", "build", "out", "coverage"]);
const SOURCE = /\.(tsx?|jsx?|mjs|cjs|css)$/;

const sourceFiles = (dir: string): string[] =>
  fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return SKIP_DIRS.has(entry.name) ? [] : sourceFiles(rel);
    return SOURCE.test(entry.name) ? [rel] : [];
  });
const read = (file: string) => fs.readFileSync(path.join(ROOT, file), "utf8");

// A focus ring colour is a ring-* or outline-* colour class under a variant that names focus (focus, focus-visible, focus-within, peer-focus-visible...).
const NON_COLOUR = /^(?:ring-(?:\d+|inset|offset-.*)|outline-(?:none|\d+|offset-\d+|dashed|dotted|double|solid|hidden))$/;
type Declaration = { file: string; line: number; token: string; colour: string; alpha?: string };
const declarations: Declaration[] = SCOPE.flatMap((dir) => sourceFiles(dir)).flatMap((file) =>
  read(file)
    .split("\n")
    .flatMap((text, index) =>
      text.split(/[\s"'`;,(){}]+/).flatMap((token): Declaration[] => {
        const parts = token.split(":");
        const utility = parts.pop() ?? "";
        if (!parts.some((variant) => variant.includes("focus"))) return [];
        const m = utility.match(/^(?:ring|outline)-(.+)$/);
        if (!m || NON_COLOUR.test(utility)) return [];
        const [colour, alpha] = m[1]!.split("/");
        return [{ file, line: index + 1, token, colour: colour!, alpha }];
      })
    )
);
const where = (d: Declaration) => `${d.file}:${d.line} ${d.token}`;

describe("one accessible focus ring across shared UI and apps (#1199)", () => {
  test("the scan finds the shared ring itself", () => {
    expect(declarations.some((d) => d.file === "packages/ui/src/form-classes.ts" && d.colour === "ui-accent")).toBe(true);
  });

  test("every focus ring uses the shared accent token at full opacity", () => {
    expect(declarations.filter((d) => d.colour !== "ui-accent" || d.alpha !== undefined).map(where)).toEqual([]);
  });

  test("shared UI sets its focus-visible ring colour only through focusRingClasses", () => {
    const literal = sourceFiles("packages/ui/src").filter(
      (file) => !["packages/ui/src/form-classes.ts", "packages/ui/src/styles.css"].includes(file) && /focus-visible:ring-ui-/.test(read(file))
    );
    expect(literal).toEqual([]);
    // Tailwind @apply needs literal classes, so the base input, select and textarea rule repeats the shared list exactly.
    const apply = read("packages/ui/src/styles.css").match(/@apply (focus-visible:[^;]+);/);
    expect(apply?.[1]).toBe(focusRingClasses);
  });

  // Pure check: each declared ring colour and opacity, composited over paper and surface, against the token values in tokens.css.
  test.each([
    ["light", [":root"]],
    ["dark", [":root", ':root[data-theme="dark"]']],
  ])("every focus ring reaches 3:1 on paper and surface in %s", (_theme, selectors) => {
    const css = read("packages/ui/src/tokens.css");
    const vars = new Map<string, number[]>();
    for (const selector of selectors) {
      const start = css.indexOf(`${selector} {`);
      expect(start).toBeGreaterThanOrEqual(0);
      const body = css.slice(start, css.indexOf("}", start));
      for (const m of body.matchAll(/(--ui-[\w-]+):\s*(\d+) (\d+) (\d+);/g)) vars.set(String(m[1]), [+m[2]!, +m[3]!, +m[4]!]);
    }
    const lin = (v: number) => ((v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
    const lum = (rgb: number[]) => 0.2126 * lin(rgb[0]!) + 0.7152 * lin(rgb[1]!) + 0.0722 * lin(rgb[2]!);
    const contrast = (a: number[], b: number[]) => {
      const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x) as [number, number];
      return (hi + 0.05) / (lo + 0.05);
    };
    expect(contrast([0, 0, 0], [255, 255, 255])).toBeCloseTo(21, 5);

    const backgrounds = [vars.get("--ui-paper"), vars.get("--ui-surface")];
    const failures = declarations.flatMap((d) => {
      const colour = vars.get(`--${d.colour}`);
      if (!colour) return [`${where(d)}: not a shared colour token`];
      const alpha = d.alpha === undefined ? 1 : Number(d.alpha) / 100;
      return backgrounds.flatMap((bg) => {
        const ring = colour.map((v, i) => v * alpha + bg![i]! * (1 - alpha));
        const ratio = contrast(ring, bg!);
        return ratio >= 3 ? [] : [`${where(d)}: ${ratio.toFixed(2)}:1`];
      });
    });
    expect(failures).toEqual([]);
  });
});
