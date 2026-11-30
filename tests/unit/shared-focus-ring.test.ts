// #913: shared buttons and form controls use one keyboard focus ring, and it reaches 3:1 (WCAG 2.2 1.4.11, 2.4.7) in both themes.
import * as fs from "fs";
import * as path from "path";
import * as formClasses from "../../packages/ui/src/form-classes";

const ROOT = path.join(__dirname, "..", "..");
const read = (file: string) => fs.readFileSync(path.join(ROOT, file), "utf8");
const exported = (name: string): string => {
  const value = (formClasses as Record<string, unknown>)[name];
  if (typeof value !== "string") throw new Error(`form-classes does not export ${name}`);
  return value;
};
const classes = (list: string) => list.split(/\s+/).filter(Boolean);
const ringClasses = (list: string) => classes(list).filter((c) => /(^|:)(ring|outline)(-|$)/.test(c));

describe("shared focus ring (#913)", () => {
  test("is defined once, keyboard-only, with a 2px offset", () => {
    const ring = classes(exported("focusRingClasses"));
    expect(ring.every((c) => c.startsWith("focus-visible:"))).toBe(true);
    expect(ring).toEqual(expect.arrayContaining(["focus-visible:ring-2", "focus-visible:ring-offset-2"]));
    // The switch copy differs only by the peer prefix Tailwind needs as a literal.
    expect(exported("peerFocusRingClasses")).toBe(ring.map((c) => `peer-${c}`).join(" "));
  });

  test.each([
    ["formFieldClasses", "focusRingClasses"],
    ["checkboxClasses", "focusRingClasses"],
    ["radioClasses", "focusRingClasses"],
    ["switchTrackClasses", "peerFocusRingClasses"],
  ])("%s draws only the shared %s", (name, ring) => {
    expect(ringClasses(exported(name))).toEqual(classes(exported(ring)));
  });

  test("the button uses focusRingClasses and sets no ring of its own", () => {
    const source = read("packages/ui/src/button.tsx");
    expect(source).toMatch(/import \{ focusRingClasses \} from "\.\/form-classes";/);
    expect(source).toMatch(/^\s+focusRingClasses,\r?$/m);
    expect(source).not.toMatch(/focus-visible:(ring|outline)/);
  });

  // Pure check: the ring colour comes from the shared class list and its token values from tokens.css.
  test.each([
    ["light", [":root"]],
    ["dark", [":root", ':root[data-theme="dark"]']],
  ])("the ring reaches 3:1 on paper and surface in %s", (_theme, selectors) => {
    const css = read("packages/ui/src/tokens.css");
    const vars = new Map<string, number[]>();
    for (const selector of selectors) {
      const start = css.indexOf(`${selector} {`);
      expect(start).toBeGreaterThanOrEqual(0);
      const body = css.slice(start, css.indexOf("}", start));
      for (const m of body.matchAll(/(--ui-[\w-]+):\s*(\d+) (\d+) (\d+);/g)) vars.set(String(m[1]), [+m[2]!, +m[3]!, +m[4]!]);
    }
    const token = (name: string): number[] => {
      const rgb = vars.get(name);
      if (!rgb) throw new Error(`unknown token: ${name}`);
      return rgb;
    };

    const match = classes(exported("focusRingClasses"))
      .map((c) => c.match(/^focus-visible:ring-(ui-[\w-]+?)(?:\/(\d+))?$/))
      .find((m): m is RegExpMatchArray => m !== null);
    if (!match) throw new Error("focusRingClasses sets no ring colour");
    const color = token(`--${match[1]}`);
    const alpha = match[2] === undefined ? 1 : Number(match[2]) / 100;

    const lin = (v: number) => ((v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
    const lum = (rgb: number[]) => 0.2126 * lin(rgb[0]!) + 0.7152 * lin(rgb[1]!) + 0.0722 * lin(rgb[2]!);
    const contrast = (a: number[], b: number[]) => {
      const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x) as [number, number];
      return (hi + 0.05) / (lo + 0.05);
    };
    expect(contrast([0, 0, 0], [255, 255, 255])).toBeCloseTo(21, 5);

    const paper = token("--ui-paper");
    for (const bg of [paper, token("--ui-surface")]) {
      const ring = color.map((v, i) => v * alpha + bg[i]! * (1 - alpha));
      expect(contrast(ring, bg)).toBeGreaterThanOrEqual(3);
      // The 2px offset is paper, so the ring must also clear 3:1 against it.
      expect(contrast(ring, paper)).toBeGreaterThanOrEqual(3);
    }
  });
});
