// icon-btn-contrast.test.ts — guards WCAG 2.2 AA contrast for .icon-btn surfaces (#2461).
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const TOKENS_CSS = readFileSync(resolve(TEST_DIR, '../tokens.css'), 'utf8');
const SHARED_TOKENS_CSS = readFileSync(
  resolve(TEST_DIR, '../../../../../packages/ui/src/tokens.css'),
  'utf8',
);
const SHELL_CSS = readFileSync(resolve(TEST_DIR, '../shell.css'), 'utf8');

type LinearRgb = readonly [number, number, number];
type ThemeName = 'light' | 'dark';

const THEMES: readonly ThemeName[] = ['light', 'dark'];
const PAPER_SURFACES = ['--paper', '--paper-2', '--paper-3', '--paper-raise'] as const;

function stripCssComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\r\n/g, '\n');
}

function extractRuleBlock(css: string, selector: string): string {
  const clean = stripCssComments(css);
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = clean.match(new RegExp(`(?:^|\\n)\\s*${escaped}\\s*\\{([^}]*)\\}`));
  expect(match, `missing CSS rule for ${selector}`).not.toBeNull();
  return match![1];
}

function extractDeclaration(body: string, property: string): string | undefined {
  return body.match(new RegExp(`(?:^|;|\\n)\\s*${property}\\s*:\\s*([^;]+);`))?.[1].trim();
}

function ruleToken(body: string, property: string, label: string): string {
  const value = extractDeclaration(body, property);
  expect(value, `expected ${label} declaration`).toBeTruthy();
  const match = value!.match(/^var\(\s*(--[a-zA-Z0-9_-]+)\s*\)$/);
  expect(match, `expected ${label} to reference a CSS token, got "${value}"`).not.toBeNull();
  return match![1];
}

// Console V2 colours alias the shared --ui-* tokens, so the map holds both files for one theme (#1692).
function extractTokenMap(theme: ThemeName): Map<string, string> {
  const blocks = [extractRuleBlock(SHARED_TOKENS_CSS, ':root')];
  if (theme === 'dark') blocks.push(extractRuleBlock(SHARED_TOKENS_CSS, ':root[data-theme="dark"]'));
  const tokens = new Map<string, string>();
  for (const block of [...blocks, stripCssComments(TOKENS_CSS)]) {
    for (const match of block.matchAll(/(--[a-zA-Z0-9_-]+)\s*:\s*([^;]+);/g)) {
      tokens.set(match[1], match[2].trim());
    }
  }
  return tokens;
}

function resolveLinearRgb(tokens: Map<string, string>, tokenName: string): LinearRgb {
  const alias = tokens.get(tokenName)?.match(/^rgb\(var\((--ui-[a-z-]+)\)\)$/)?.[1];
  expect(alias, `expected ${tokenName} to alias a shared token`).toBeTruthy();
  const channels = tokens.get(alias!)?.match(/^(\d+) (\d+) (\d+)$/);
  expect(channels, `expected RGB channels for ${alias}`).toBeTruthy();
  return [
    srgbToLinear(+channels![1] / 255),
    srgbToLinear(+channels![2] / 255),
    srgbToLinear(+channels![3] / 255),
  ];
}

function linearToSrgb(channel: number): number {
  return channel <= 0.0031308 ? 12.92 * channel : 1.055 * channel ** (1 / 2.4) - 0.055;
}

function srgbToLinear(channel: number): number {
  return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
}

function compositeOver(fg: LinearRgb, bg: LinearRgb, opacity: number): LinearRgb {
  if (opacity >= 1) return fg;
  return [
    srgbToLinear(linearToSrgb(fg[0]) * opacity + linearToSrgb(bg[0]) * (1 - opacity)),
    srgbToLinear(linearToSrgb(fg[1]) * opacity + linearToSrgb(bg[1]) * (1 - opacity)),
    srgbToLinear(linearToSrgb(fg[2]) * opacity + linearToSrgb(bg[2]) * (1 - opacity)),
  ];
}

function relativeLuminance([r, g, b]: LinearRgb): number {
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(tokens: Map<string, string>, fg: string, bg: string, opacity = 1): number {
  const fgRgb = resolveLinearRgb(tokens, fg);
  const bgRgb = resolveLinearRgb(tokens, bg);
  const effectiveFg = compositeOver(fgRgb, bgRgb, opacity);
  const l1 = relativeLuminance(effectiveFg);
  const l2 = relativeLuminance(bgRgb);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

describe('Console V2 .icon-btn surface contrast (#2461)', () => {
  const tokenMaps: Record<ThemeName, Map<string, string>> = {
    light: extractTokenMap('light'),
    dark: extractTokenMap('dark'),
  };

  it('uses paper-surface ink and hover tokens on base .icon-btn instead of --chrome-ink', () => {
    const baseRule = extractRuleBlock(SHELL_CSS, '.icon-btn');
    const hoverRule = extractRuleBlock(SHELL_CSS, '.icon-btn:hover');

    const baseColor = ruleToken(baseRule, 'color', '.icon-btn color');
    const baseOpacity = Number(extractDeclaration(baseRule, 'opacity') ?? '1');
    const hoverColor = ruleToken(hoverRule, 'color', '.icon-btn:hover color');
    const hoverBg = ruleToken(hoverRule, 'background', '.icon-btn:hover background');

    expect(baseColor).not.toBe('--chrome-ink');
    expect(hoverBg).not.toBe('--cmd-bg');
    expect(baseOpacity).toBe(1);

    const disabledSelector = '.icon-btn:disabled,\n.icon-btn[aria-disabled="true"]';
    const disabledRule = extractRuleBlock(SHELL_CSS, disabledSelector);
    const disabledColor = ruleToken(disabledRule, 'color', '.icon-btn:disabled color');

    for (const theme of THEMES) {
      const tokens = tokenMaps[theme];
      for (const surface of PAPER_SURFACES) {
        const ratio = contrastRatio(tokens, baseColor, surface, baseOpacity);
        expect(ratio, `${theme} .icon-btn on ${surface}`).toBeGreaterThanOrEqual(4.5);
      }

      const hoverRatio = contrastRatio(tokens, hoverColor, hoverBg);
      expect(hoverRatio, `${theme} .icon-btn:hover on ${hoverBg}`).toBeGreaterThanOrEqual(4.5);

      const disabledRatio = contrastRatio(tokens, disabledColor, '--paper');
      expect(disabledRatio, `${theme} .icon-btn:disabled on --paper`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('scopes --chrome-ink and --cmd-bg to chrome-surface .icon-btn controls', () => {
    const chromeRule = extractRuleBlock(SHELL_CSS, '.topbar .icon-btn,\n.statusbar .icon-btn');
    const chromeHoverSelector = '.topbar .icon-btn:hover,\n.statusbar .icon-btn:hover';
    const chromeHoverRule = extractRuleBlock(SHELL_CSS, chromeHoverSelector);

    const chromeColor = ruleToken(chromeRule, 'color', '.topbar .icon-btn color');
    const chromeOpacity = Number(extractDeclaration(chromeRule, 'opacity') ?? '1');
    const hoverColor = ruleToken(chromeHoverRule, 'color', '.topbar .icon-btn:hover color');
    const hoverBg = ruleToken(chromeHoverRule, 'background', '.topbar .icon-btn:hover background');
    const hoverOpacity = Number(extractDeclaration(chromeHoverRule, 'opacity') ?? '1');

    expect(chromeColor).toBe('--chrome-ink');
    expect(hoverBg).toBe('--cmd-bg');

    for (const theme of THEMES) {
      const tokens = tokenMaps[theme];
      const restRatio = contrastRatio(tokens, chromeColor, '--chrome', chromeOpacity);
      expect(restRatio, `${theme} .topbar .icon-btn on --chrome`).toBeGreaterThanOrEqual(4.5);

      const hoverRatio = contrastRatio(tokens, hoverColor, hoverBg, hoverOpacity);
      expect(hoverRatio, `${theme} .topbar .icon-btn:hover on ${hoverBg}`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('confirms the old --chrome-ink on light --paper pairing fails WCAG 3:1 contrast', () => {
    const brokenRatio = contrastRatio(tokenMaps.light, '--chrome-ink', '--paper', 0.85);
    expect(brokenRatio).toBeLessThan(1.5);
  });
});
