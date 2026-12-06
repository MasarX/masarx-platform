// #910: Portal standalone /delivery-signing HTML derives all colours from packages/ui/src/tokens.css,
// supports prefers-color-scheme: dark, preserves WCAG 2.2 AA contrast (4.5:1 text, 3:1 focus/boundaries),
// and contains zero raw colour literals outside the shared token source.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { signingDocument } from "../../apps/portal/app/delivery-signing/signing-document";

const ROOT = join(__dirname, "..", "..");
const TOKENS_PATH = join(ROOT, "packages", "ui", "src", "tokens.css");
const DOCUMENT_SOURCE_PATH = join(ROOT, "apps", "portal", "app", "delivery-signing", "signing-document.ts");
const CLIENT_SCRIPT_PATH = join(ROOT, "apps", "portal", "public", "delivery-signing.js");

const RAW_COLOR_LITERAL =
  /#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?|oklch|oklab)\((?!\s*var\(--ui-[\w-]+\)(?:\s*\/\s*[\d.]+)?\s*\))|(?<![\w-])(?:white|black)(?![\w-])/gi;

type Rgb = [number, number, number];

function parseBlockTokens(css: string, selector: string): Record<string, string> {
  const normalized = `\n${css.replace(/\r\n/g, "\n")}`;
  const start = normalized.indexOf(`\n${selector} {`);
  if (start < 0) throw new Error(`Selector not found: ${selector}`);
  const open = normalized.indexOf("{", start);
  const close = normalized.indexOf("}", open);
  const body = normalized.slice(open + 1, close);
  const tokens: Record<string, string> = {};
  for (const match of body.matchAll(/(--ui-[\w-]+)\s*:\s*([^;]+);/g)) {
    const name = match[1];
    const value = match[2];
    if (name && value) tokens[name] = value.trim();
  }
  return tokens;
}

function extractStyleBlock(html: string): string {
  const match = html.match(/<style>([\s\S]*?)<\/style>/);
  if (!match?.[1]) throw new Error("Missing <style> block in signing document");
  return match[1];
}

function extractDarkMediaBlock(style: string): string {
  const start = style.indexOf("@media (prefers-color-scheme: dark)");
  if (start < 0) throw new Error("Missing @media (prefers-color-scheme: dark) block");
  const open = style.indexOf("{", start);
  let depth = 0;
  for (let i = open; i < style.length; i += 1) {
    if (style[i] === "{") depth += 1;
    else if (style[i] === "}") {
      depth -= 1;
      if (depth === 0) return style.slice(open + 1, i);
    }
  }
  throw new Error("Unterminated @media (prefers-color-scheme: dark) block");
}

function parseRootTokensFromFragment(fragment: string): Record<string, string> {
  const match = fragment.match(/:root\s*\{([^}]*)\}/);
  if (!match?.[1]) throw new Error("Missing :root block");
  const tokens: Record<string, string> = {};
  for (const decl of match[1].matchAll(/(--ui-[\w-]+)\s*:\s*([^;]+);/g)) {
    const name = decl[1];
    const value = decl[2];
    if (name && value) tokens[name] = value.trim();
  }
  return tokens;
}

function stripTokenDeclarationBlocks(style: string): string {
  const darkBlockStart = style.indexOf("@media (prefers-color-scheme: dark)");
  const withoutDark = darkBlockStart >= 0
    ? (() => {
        const open = style.indexOf("{", darkBlockStart);
        let depth = 0;
        for (let i = open; i < style.length; i += 1) {
          if (style[i] === "{") depth += 1;
          else if (style[i] === "}") {
            depth -= 1;
            if (depth === 0) return style.slice(0, darkBlockStart) + style.slice(i + 1);
          }
        }
        return style;
      })()
    : style;
  return withoutDark.replace(/:root\s*\{[^}]*\}/g, "");
}

function parseRgbTriplet(tokenName: string, vars: Record<string, string>): Rgb {
  const raw = vars[tokenName];
  if (!raw) throw new Error(`Unknown token: ${tokenName}`);
  const match = raw.match(/^(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)$/);
  if (!match) throw new Error(`Token ${tokenName} is not an RGB triplet: ${raw}`);
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function luminance([r, g, b]: Rgb): number {
  const linear = (channel: number) => {
    const s = channel / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
}

function contrast(a: Rgb, b: Rgb): number {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

function ruleBody(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = css.match(new RegExp(`(?:^|\\n)\\s*${escaped}\\s*\\{([^}]*)\\}`));
  if (!match?.[1]) throw new Error(`Missing CSS rule for ${selector}`);
  return match[1];
}

function tokenFromProperty(body: string, property: string): string {
  const escaped = property.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = body.match(new RegExp(`(?:^|;)\\s*${escaped}\\s*:[^;]*var\\((--ui-[\\w-]+)\\)`));
  if (!match?.[1]) throw new Error(`Property "${property}" does not reference a --ui-* token in: ${body}`);
  return match[1];
}

describe("portal delivery signing semantic tokens and dark theme (#910)", () => {
  const nonce = "0".repeat(32);
  const sharedTokensCss = readFileSync(TOKENS_PATH, "utf8");
  const sourceLightTokens = parseBlockTokens(sharedTokensCss, ":root");
  const sourceDarkTokens = parseBlockTokens(sharedTokensCss, ':root[data-theme="dark"]');

  const htmlEn = signingDocument(nonce, "en");
  const htmlAr = signingDocument(nonce, "ar");
  const styleEn = extractStyleBlock(htmlEn);
  const styleAr = extractStyleBlock(htmlAr);
  const darkMediaCss = extractDarkMediaBlock(styleEn);
  const servedLightTokens = parseRootTokensFromFragment(styleEn);
  const servedDarkTokens = { ...servedLightTokens, ...parseRootTokensFromFragment(darkMediaCss) };
  const componentRules = stripTokenDeclarationBlocks(styleEn);

  test("inlines light and prefers-color-scheme: dark tokens directly from packages/ui/src/tokens.css", () => {
    expect(styleEn).toContain("color-scheme: light dark;");
    expect(servedLightTokens).toEqual(sourceLightTokens);
    expect(parseRootTokensFromFragment(darkMediaCss)).toEqual(sourceDarkTokens);
    expect(styleAr).toBe(styleEn);
  });

  test("has zero raw colour literals outside the shared token source", () => {
    const documentSource = readFileSync(DOCUMENT_SOURCE_PATH, "utf8");
    const clientScript = readFileSync(CLIENT_SCRIPT_PATH, "utf8");

    expect(documentSource.match(RAW_COLOR_LITERAL)).toBeNull();
    expect(clientScript.match(RAW_COLOR_LITERAL)).toBeNull();
    expect(componentRules.match(RAW_COLOR_LITERAL)).toBeNull();

    const referencedTokens = [...componentRules.matchAll(/var\((--ui-[\w-]+)\)/g)].flatMap((m) => (m[1] ? [m[1]] : []));
    expect(referencedTokens.length).toBeGreaterThan(0);
    for (const token of referencedTokens) {
      expect(servedLightTokens[token]).toBeDefined();
      expect(servedDarkTokens[token]).toBeDefined();
    }
  });

  test.each([
    ["light", servedLightTokens],
    ["dark", servedDarkTokens],
  ])("meets WCAG 2.2 AA contrast (>= 4.5:1 text, >= 3:1 focus and boundaries) in %s theme", (_theme, vars) => {
    const bodyCss = ruleBody(componentRules, "body");
    const mainCss = ruleBody(componentRules, "main");
    const paragraphCss = ruleBody(componentRules, "p");
    const legendCss = ruleBody(componentRules, "legend");
    const canvasCss = ruleBody(componentRules, "canvas");
    const buttonCss = ruleBody(componentRules, "button");
    const buttonHoverCss = ruleBody(componentRules, "button:not(:disabled):hover");
    const submitCss = ruleBody(componentRules, 'button[type="submit"]');
    const submitHoverCss = ruleBody(componentRules, 'button[type="submit"]:not(:disabled):hover');
    const successCss = ruleBody(componentRules, '#status[data-tone="success"]');
    const errorCss = ruleBody(componentRules, '#status[data-tone="error"]');
    const focusCss = ruleBody(componentRules, ":focus-visible");

    const paper = parseRgbTriplet(tokenFromProperty(bodyCss, "background"), vars);
    const bodyText = parseRgbTriplet(tokenFromProperty(bodyCss, "color"), vars);
    const surface = parseRgbTriplet(tokenFromProperty(mainCss, "background"), vars);
    const mutedText = parseRgbTriplet(tokenFromProperty(paragraphCss, "color"), vars);
    const legendText = parseRgbTriplet(tokenFromProperty(legendCss, "color"), vars);
    const canvasBg = parseRgbTriplet(tokenFromProperty(canvasCss, "background"), vars);
    const canvasInk = parseRgbTriplet(tokenFromProperty(canvasCss, "color"), vars);
    const canvasBorder = parseRgbTriplet(tokenFromProperty(canvasCss, "border"), vars);
    const secondaryBg = parseRgbTriplet(tokenFromProperty(buttonCss, "background"), vars);
    const secondaryText = parseRgbTriplet(tokenFromProperty(buttonCss, "color"), vars);
    const secondaryBorder = parseRgbTriplet(tokenFromProperty(buttonCss, "border"), vars);
    const secondaryHoverBg = parseRgbTriplet(tokenFromProperty(buttonHoverCss, "background"), vars);
    const primaryBg = parseRgbTriplet(tokenFromProperty(submitCss, "background"), vars);
    const primaryText = parseRgbTriplet(tokenFromProperty(submitCss, "color"), vars);
    const primaryHoverBg = parseRgbTriplet(tokenFromProperty(submitHoverCss, "background"), vars);
    const successText = parseRgbTriplet(tokenFromProperty(successCss, "color"), vars);
    const errorText = parseRgbTriplet(tokenFromProperty(errorCss, "color"), vars);
    const focusOutline = parseRgbTriplet(tokenFromProperty(focusCss, "outline"), vars);

    // Text and signature stroke contrast >= 4.5:1 (WCAG 2.2 SC 1.4.3).
    expect(contrast(bodyText, paper)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(bodyText, surface)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(mutedText, surface)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(legendText, surface)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(canvasInk, canvasBg)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(secondaryText, secondaryBg)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(secondaryText, secondaryHoverBg)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(primaryText, primaryBg)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(primaryText, primaryHoverBg)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(successText, surface)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(errorText, surface)).toBeGreaterThanOrEqual(4.5);

    // Non-text focus indicators and interactive control boundaries >= 3:1 (WCAG 2.2 SC 1.4.11 & 2.4.7).
    expect(contrast(focusOutline, surface)).toBeGreaterThanOrEqual(3);
    expect(contrast(focusOutline, paper)).toBeGreaterThanOrEqual(3);
    expect(contrast(canvasBorder, surface)).toBeGreaterThanOrEqual(3);
    expect(contrast(canvasBorder, canvasBg)).toBeGreaterThanOrEqual(3);
    expect(contrast(secondaryBorder, surface)).toBeGreaterThanOrEqual(3);
  });

  test("preserves English LTR and Arabic RTL rendering with logical spacing", () => {
    expect(htmlEn).toContain('<html lang="en" dir="ltr">');
    expect(htmlAr).toContain('<html lang="ar" dir="rtl">');
    expect(htmlEn).toContain(`<script src="/delivery-signing.js" nonce="${nonce}" defer></script>`);
    expect(htmlAr).toContain(`<script src="/delivery-signing.js" nonce="${nonce}" defer></script>`);
    expect(componentRules).toContain('[dir="rtl"] { letter-spacing: 0; }');
    expect(componentRules).toContain("margin-inline-end:");
    expect(componentRules).not.toMatch(/\b(?:margin|padding|border)-(?:left|right)\b/);
  });
});
