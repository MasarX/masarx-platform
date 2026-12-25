// WCAG 2.2 AA 1.4.11 focus contrast guard for Landing and public tracking (#1959, #301).
// Parses docs/marketing/landing-v2/app.css with the prepended shared --ui-* tokens,
// verifies form inputs (including /track/ reference) and all custom :focus-visible rules
// keep a visible outline and reach >= 3:1 against adjacent surfaces in light and dark themes.

const fs = require('node:fs');
const path = require('node:path');
const { readSharedUiTokenCss } = require('../../scripts/frontend/landing-shared-tokens');

const ROOT = path.resolve(__dirname, '..', '..');
const APP_CSS_PATH = path.join(ROOT, 'docs', 'marketing', 'landing-v2', 'app.css');
const MIN_FOCUS_CONTRAST = 3;

const THEME_SELECTORS = {
  light: [':root', 'html', 'html[data-variant="ai"]', 'html[data-theme="light"]'],
  dark: [':root', ':root[data-theme="dark"]', 'html', 'html[data-variant="ai"]', 'html[data-theme="dark"]'],
};

// Delegated focus wrappers that intentionally move the outline onto their visible container.
const DELEGATED_OUTLINE_WRAPPERS = new Map([
  ['.pod-thumb:focus-visible', '.pod-thumb:focus-visible .pod-tile'],
  ['.choice:has(input:focus-visible) input', '.choice:has(input:focus-visible)'],
]);

const REQUIRED_FOCUS_VISIBLE_RULES = [
  '.btn:focus-visible',
  'input:focus-visible, textarea:focus-visible, select:focus-visible',
  '.track-map-picker:focus-visible',
  '.track-map-confirm:focus-visible',
  '.track-map-toggle:focus-visible',
  '.pod-thumb:focus-visible .pod-tile',
  '.choice:has(input:focus-visible)',
  '[data-track-stage] h2[tabindex="-1"]:focus-visible',
];

function stripComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

function normalizeSelector(selector) {
  return selector.trim().replace(/\s+/g, ' ');
}

// Extracts innermost `selector { declarations }` blocks; @media wrappers fall away because their body holds braces.
function parseRules(css) {
  const clean = stripComments(css);
  return [...clean.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, rawSelector, rawBody]) => {
    const declarations = {};
    for (const part of rawBody.split(';')) {
      const colon = part.indexOf(':');
      if (colon <= 0) continue;
      const prop = part.slice(0, colon).trim().toLowerCase();
      const val = part.slice(colon + 1).trim();
      if (prop && val) declarations[prop] = val;
    }
    return {
      selector: normalizeSelector(rawSelector),
      declarations,
    };
  });
}

function loadThemeVars(rules, theme) {
  const vars = {};
  for (const target of THEME_SELECTORS[theme]) {
    const matching = rules.filter((rule) => rule.selector === target);
    if (!matching.length) throw new Error(`selector not found for ${theme}: ${target}`);
    for (const rule of matching) {
      for (const [prop, val] of Object.entries(rule.declarations)) {
        if (prop.startsWith('--')) vars[prop] = val;
      }
    }
  }
  return vars;
}

function splitTopLevelArgs(input) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (ch === '(') depth += 1;
    else if (ch === ')') depth -= 1;
    else if (ch === ',' && depth === 0) {
      parts.push(input.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(input.slice(start).trim());
  return parts;
}

function lookupToken(name, vars) {
  if (vars[name] === undefined) throw new Error(`unknown token: ${name}`);
  return vars[name];
}

function resolvePercent(raw, vars) {
  const tokenRef = raw.match(/^var\((--[\w-]+)\)$/);
  const text = tokenRef ? lookupToken(tokenRef[1], vars).trim() : raw.trim();
  const pct = text.match(/^([\d.]+)%$/);
  if (!pct) throw new Error(`expected percentage in color-mix: ${raw}`);
  return Number(pct[1]);
}

function parseMixArg(arg, vars) {
  const trimmed = arg.trim();
  // Match trailing percentage or var(--pct) token separated by top-level whitespace.
  let depth = 0;
  let lastSpace = -1;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch === '(') depth += 1;
    else if (ch === ')') depth -= 1;
    else if (/\s/.test(ch) && depth === 0) lastSpace = i;
  }
  if (lastSpace > 0) {
    const head = trimmed.slice(0, lastSpace).trim();
    const tail = trimmed.slice(lastSpace + 1).trim();
    if (/^([\d.]+%|var\(--[\w-]+\))$/.test(tail)) {
      return { color: parseColor(head, vars), pct: resolvePercent(tail, vars) };
    }
  }
  return { color: parseColor(trimmed, vars), pct: null };
}

function evalColorMix(rawArgs, vars) {
  const args = splitTopLevelArgs(rawArgs);
  if (args.length !== 3 || !/^in\s+srgb$/i.test(args[0])) {
    throw new Error(`unsupported color-mix expression: color-mix(${rawArgs})`);
  }
  const first = parseMixArg(args[1], vars);
  const second = parseMixArg(args[2], vars);
  let p1 = first.pct;
  let p2 = second.pct;
  if (p1 === null && p2 === null) {
    p1 = 50;
    p2 = 50;
  } else if (p1 === null) {
    p1 = 100 - p2;
  } else if (p2 === null) {
    p2 = 100 - p1;
  }
  const sum = p1 + p2;
  if (sum <= 0) return [0, 0, 0, 0];
  const w1 = p1 / sum;
  const w2 = p2 / sum;
  const alphaMultiplier = sum < 100 ? sum / 100 : 1;

  const [r1, g1, b1, a1] = first.color;
  const [r2, g2, b2, a2] = second.color;
  const premulA = a1 * w1 + a2 * w2;
  if (premulA <= 0) return [0, 0, 0, 0];
  return [
    (r1 * a1 * w1 + r2 * a2 * w2) / premulA,
    (g1 * a1 * w1 + g2 * a2 * w2) / premulA,
    (b1 * a1 * w1 + b2 * a2 * w2) / premulA,
    premulA * alphaMultiplier,
  ];
}

// Returns [r, g, b, alpha] in 0-255 / 0-1.
function parseColor(raw, vars) {
  const value = raw.trim();
  if (value === 'transparent') return [0, 0, 0, 0];

  const varRef = value.match(/^var\((--[\w-]+)\)$/);
  if (varRef) return parseColor(lookupToken(varRef[1], vars), vars);

  const uiAlias = value.match(/^rgb\(\s*var\((--[\w-]+)\)\s*\)$/);
  if (uiAlias) {
    const triplet = lookupToken(uiAlias[1], vars).trim();
    if (!/^[\d.]+\s+[\d.]+\s+[\d.]+$/.test(triplet)) {
      throw new Error(`not an RGB channel triplet: ${uiAlias[1]}`);
    }
    return parseColor(triplet, vars);
  }

  const mix = value.match(/^color-mix\(([\s\S]+)\)$/);
  if (mix) return evalColorMix(mix[1], vars);

  let m = value.match(/^#([0-9a-f]{6})$/i);
  if (m) return [0, 2, 4].map((i) => parseInt(m[1].slice(i, i + 2), 16)).concat(1);

  m = value.match(/^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+))?\s*\)$/);
  if (m) return [+m[1], +m[2], +m[3], m[4] === undefined ? 1 : +m[4]];

  m = value.match(/^([\d.]+)\s+([\d.]+)\s+([\d.]+)$/);
  if (m) return [+m[1], +m[2], +m[3], 1];

  throw new Error(`unsupported CSS color expression: ${raw}`);
}

const srgbToLinear = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);

function compositeOver(fgRgba, bgRgb) {
  const alpha = fgRgba[3];
  return [0, 1, 2].map((i) => fgRgba[i] * alpha + bgRgb[i] * (1 - alpha));
}

function relativeLuminance(rgb) {
  const [r, g, b] = rgb.map((v) => srgbToLinear(v / 255));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(rgbA, rgbB) {
  const [hi, lo] = [relativeLuminance(rgbA), relativeLuminance(rgbB)].sort((a, b) => b - a);
  return (hi + 0.05) / (lo + 0.05);
}

// Resolves a stack of layers [top, ..., opaqueBase] into an opaque [r, g, b].
function resolveSurface(stack, vars) {
  let acc = [255, 255, 255];
  for (let i = stack.length - 1; i >= 0; i -= 1) {
    const rgba = parseColor(stack[i], vars);
    acc = rgba[3] >= 1 ? rgba.slice(0, 3) : compositeOver(rgba, acc);
  }
  return acc;
}

function parseOutlineShorthand(value) {
  const trimmed = value.trim();
  if (/^(?:none|0(?:px)?)$/i.test(trimmed)) {
    return { stripped: true, widthPx: 0, style: 'none', colorExpr: null };
  }
  const match = trimmed.match(/^([\d.]+)px\s+(solid|dashed|dotted|double)\s+([\s\S]+)$/i);
  if (!match) throw new Error(`unsupported outline declaration: ${value}`);
  return {
    stripped: false,
    widthPx: Number(match[1]),
    style: match[2].toLowerCase(),
    colorExpr: match[3].trim(),
  };
}

function findRules(rules, selector) {
  const normalized = normalizeSelector(selector);
  return rules.filter((rule) => rule.selector === normalized);
}

function resolveOutlineForTheme(rules, selector, theme) {
  const baseRules = findRules(rules, selector);
  if (!baseRules.length) throw new Error(`focus rule not found: ${selector}`);
  const merged = Object.assign({}, ...baseRules.map((r) => r.declarations));
  for (const themed of [
    `[data-theme="${theme}"] ${selector}`,
    `html[data-theme="${theme}"] ${selector}`,
  ]) {
    for (const rule of findRules(rules, themed)) {
      Object.assign(merged, rule.declarations);
    }
  }
  if (!merged.outline) throw new Error(`missing outline declaration on ${selector}`);
  const parsed = parseOutlineShorthand(merged.outline);
  const colorExpr = merged['outline-color'] || parsed.colorExpr;
  return {
    ...parsed,
    colorExpr,
    offset: merged['outline-offset'] || null,
    borderColor: merged['border-color'] || null,
  };
}

const fullCss = readSharedUiTokenCss(ROOT) + fs.readFileSync(APP_CSS_PATH, 'utf8');
const allRules = parseRules(fullCss);
const appRules = parseRules(fs.readFileSync(APP_CSS_PATH, 'utf8'));
const themes = {
  light: loadThemeVars(allRules, 'light'),
  dark: loadThemeVars(allRules, 'dark'),
};

function adjacentSurfaces(vars) {
  return [
    ['page background (--bg)', ['var(--bg)']],
    ['card surface (--surface over --bg)', ['var(--surface)', 'var(--bg)']],
    ['solid card surface (--surface-strong)', ['var(--surface-strong)']],
    ['input surface (--tint-2 over --surface over --bg)', ['var(--tint-2)', 'var(--surface)', 'var(--bg)']],
    ['input surface (--tint-2 over --surface-strong)', ['var(--tint-2)', 'var(--surface-strong)']],
    ['disclosure surface (--tint-1 over --surface over --bg)', ['var(--tint-1)', 'var(--surface)', 'var(--bg)']],
  ].map(([name, stack]) => [name, resolveSurface(stack, vars)]);
}

// The map surfaces set their own ring: yellow on the green map, dark on the yellow section.
const MAP_FOCUS = [
  ['var(--route)', 'var(--land)'],
  ['var(--route)', 'var(--night)'],
  ['var(--route-ink)', 'var(--route)'],
];

describe('landing and public tracking focus contrast (WCAG 2.2 1.4.11, #1959)', () => {
  test('contrast and color-mix evaluator reproduces the #1959 low-contrast regression (< 3:1)', () => {
    expect(contrastRatio([0, 0, 0], [255, 255, 255])).toBeCloseTo(21, 5);

    // The indigo palette the regression shipped with; the live tokens have moved on (#1692).
    const shippedThen = {
      light: { '--bg': '#FAFBFE', '--surface': 'rgba(255, 255, 255, 0.92)', '--brand': '#4F46E5', '--border': 'rgba(79, 70, 229, 0.10)' },
      dark: { '--bg': '#0B1121', '--surface': 'rgba(15, 23, 42, 0.80)', '--brand': '#4F46E5', '--border': 'rgba(79, 70, 229, 0.18)' },
    };
    for (const theme of ['light', 'dark']) {
      const vars = shippedThen[theme];
      const card = resolveSurface(['var(--surface)', 'var(--bg)'], vars);
      const oldBorder = compositeOver(parseColor('color-mix(in srgb, var(--brand) 55%, var(--border))', vars), card);
      const oldGlow = compositeOver(parseColor('color-mix(in srgb, var(--brand) 12%, transparent)', vars), card);
      const oldButtonOutline = compositeOver(parseColor('color-mix(in srgb, var(--brand) 55%, transparent)', vars), card);

      expect(contrastRatio(oldBorder, card)).toBeLessThan(MIN_FOCUS_CONTRAST);
      expect(contrastRatio(oldGlow, card)).toBeLessThan(MIN_FOCUS_CONTRAST);
      expect(contrastRatio(oldButtonOutline, card)).toBeLessThan(MIN_FOCUS_CONTRAST);
    }
  });

  test('--focus-ring aliases the shared --ui-accent token in both themes', () => {
    const htmlRule = findRules(appRules, 'html').find((r) => r.declarations['--focus-ring']);
    expect(htmlRule).toBeDefined();
    expect(htmlRule.declarations['--focus-ring']).toBe('rgb(var(--ui-accent))');
    expect(parseColor('var(--focus-ring)', themes.light)).toEqual([11, 100, 66, 1]);
    expect(parseColor('var(--focus-ring)', themes.dark)).toEqual([111, 220, 166, 1]);
  });

  test.each(['light', 'dark'])(
    'form and tracking input focus indicators reach >= 3:1 against card and input surfaces in %s',
    (theme) => {
      const vars = themes[theme];
      const focusRule = findRules(appRules, 'input:focus, textarea:focus, select:focus');
      expect(focusRule.length).toBeGreaterThan(0);
      const focusDecls = Object.assign({}, ...focusRule.map((r) => r.declarations));
      expect(focusDecls.outline).toBeUndefined();
      expect(focusDecls['border-color']).toBeDefined();

      const visible = resolveOutlineForTheme(appRules, 'input:focus-visible, textarea:focus-visible, select:focus-visible', theme);
      expect(visible.stripped).toBe(false);
      expect(visible.widthPx).toBeGreaterThanOrEqual(2);
      expect(visible.offset).toMatch(/^[1-9]\d*px$/);
      expect(visible.borderColor).toBeDefined();

      const outlineRgba = parseColor(visible.colorExpr, vars);
      const focusBorderRgba = parseColor(focusDecls['border-color'], vars);
      const visibleBorderRgba = parseColor(visible.borderColor, vars);

      const failures = [];
      for (const [surfaceName, surfaceRgb] of adjacentSurfaces(vars)) {
        for (const [indicator, rgba] of [
          ['outline', outlineRgba],
          [':focus border', focusBorderRgba],
          [':focus-visible border', visibleBorderRgba],
        ]) {
          const ratio = contrastRatio(compositeOver(rgba, surfaceRgb), surfaceRgb);
          if (ratio < MIN_FOCUS_CONTRAST) {
            failures.push(`${theme} form ${indicator} vs ${surfaceName}: ${ratio.toFixed(2)}:1 < ${MIN_FOCUS_CONTRAST}:1`);
          }
        }
      }
      expect(failures).toEqual([]);
    },
  );

  test.each(
    ['light', 'dark'].flatMap((theme) =>
      REQUIRED_FOCUS_VISIBLE_RULES.map((selector) => [theme, selector]),
    ),
  )('custom focus ring %s (%s) is visible and >= 3:1 against adjacent surfaces', (theme, selector) => {
    const vars = themes[theme];
    const resolved = resolveOutlineForTheme(appRules, selector, theme);
    expect(resolved.stripped).toBe(false);
    expect(resolved.widthPx).toBeGreaterThanOrEqual(2);
    expect(resolved.offset).toMatch(/^[1-9]\d*px$/);

    const outlineRgba = parseColor(resolved.colorExpr, vars);
    const failures = [];
    for (const [surfaceName, surfaceRgb] of adjacentSurfaces(vars)) {
      const ratio = contrastRatio(compositeOver(outlineRgba, surfaceRgb), surfaceRgb);
      if (ratio < MIN_FOCUS_CONTRAST) {
        failures.push(`${theme} ${selector} vs ${surfaceName}: ${ratio.toFixed(2)}:1 < ${MIN_FOCUS_CONTRAST}:1`);
      }
    }
    expect(failures).toEqual([]);
  });

  test.each(MAP_FOCUS)('the %s ring reaches >= 3:1 on %s', (ring, surface) => {
    expect(contrastRatio(parseColor(ring, themes.light), parseColor(surface, themes.light))).toBeGreaterThanOrEqual(MIN_FOCUS_CONTRAST);
  });

  test('no :focus or :focus-visible rule strips outline unless delegated to a >= 3:1 target', () => {
    const stripped = appRules.filter(
      (rule) =>
        /:focus(?:-visible)?\b/.test(rule.selector) &&
        rule.declarations.outline !== undefined &&
        parseOutlineShorthand(rule.declarations.outline).stripped,
    );

    expect(stripped.map((rule) => rule.selector).sort()).toEqual([...DELEGATED_OUTLINE_WRAPPERS.keys()].sort());

    for (const targetSelector of DELEGATED_OUTLINE_WRAPPERS.values()) {
      for (const theme of ['light', 'dark']) {
        const resolved = resolveOutlineForTheme(appRules, targetSelector, theme);
        expect(resolved.stripped).toBe(false);
        expect(resolved.widthPx).toBeGreaterThanOrEqual(2);
        const outlineRgba = parseColor(resolved.colorExpr, themes[theme]);
        for (const [, surfaceRgb] of adjacentSurfaces(themes[theme])) {
          expect(contrastRatio(compositeOver(outlineRgba, surfaceRgb), surfaceRgb)).toBeGreaterThanOrEqual(
            MIN_FOCUS_CONTRAST,
          );
        }
      }
    }
  });
});
