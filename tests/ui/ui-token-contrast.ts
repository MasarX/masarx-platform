import * as fs from "fs";
import * as path from "path";

// WCAG contrast from the shipped --ui-* token values (packages/ui/src/tokens.css), per theme (#1528).
const TOKENS = fs.readFileSync(path.join(__dirname, "..", "..", "packages/ui/src/tokens.css"), "utf8");
function themeVars(selector: string): Record<string, string> {
  const start = TOKENS.indexOf(`${selector} {`);
  if (start < 0) throw new Error(`selector not found: ${selector}`);
  const body = TOKENS.slice(start, TOKENS.indexOf("}", start));
  return Object.fromEntries([...body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map((m) => [m[1]!, m[2]!.trim()]));
}
const LIGHT = themeVars(":root");
export const THEMES = { light: LIGHT, dark: { ...LIGHT, ...themeVars(':root[data-theme="dark"]') } };
export type Rgb = [number, number, number];

export function rgb(token: string, vars: Record<string, string>): Rgb {
  const value = vars[token];
  if (!value || !/^[\d.]+\s+[\d.]+\s+[\d.]+$/.test(value)) throw new Error(`not an RGB token: ${token}`);
  const [r, g, b] = value.split(/\s+/).map(Number);
  return [r!, g!, b!];
}
function luminance([r, g, b]: Rgb): number {
  const lin = (c: number) => (c / 255 <= 0.04045 ? c / 255 / 12.92 : ((c / 255 + 0.055) / 1.055) ** 2.4);
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}
export function contrast(a: Rgb, b: Rgb): number {
  const [la, lb] = [luminance(a), luminance(b)] as const;
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}
export const over = (fg: Rgb, alpha: number, bg: Rgb): Rgb => [0, 1, 2].map((i) => fg[i]! * alpha + bg[i]! * (1 - alpha)) as Rgb;

// Tailwind ui-* utility on an element, with an optional variant prefix, as its --ui-* token (`bg-ui-highlight` -> `--ui-highlight`).
export function tokenOf(className: string, prefix: "bg" | "text", variant = ""): string {
  const v = variant.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const m = className.match(new RegExp(`(?:^|\\s)${v}${prefix}-ui-([a-z-]+)(?=\\s|$)`));
  if (!m) throw new Error(`no ${variant}${prefix}-ui-* token class in "${className}"`);
  return `--ui-${m[1]}`;
}
