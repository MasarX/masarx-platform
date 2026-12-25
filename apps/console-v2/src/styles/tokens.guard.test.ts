// tokens.guard.test.ts — guards Console V2 CSS custom properties and disabled button tokens (#508).
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const SRC_DIR = resolve(TEST_DIR, '..');
const SHARED_UI_TOKENS_PATH = resolve(TEST_DIR, '../../../../packages/ui/src/tokens.css');
const TOKENS_CSS = readFileSync(resolve(TEST_DIR, 'tokens.css'), 'utf8');
const COMPONENTS_CSS = readFileSync(resolve(TEST_DIR, 'components.css'), 'utf8');

function walkFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(fullPath));
    } else {
      results.push(fullPath);
    }
  }
  return results;
}

function stripCssComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, ' '));
}

function stripTsComments(source: string): string {
  let out = '';
  let i = 0;
  const len = source.length;
  while (i < len) {
    const ch = source[i];
    const next = source[i + 1];
    // Preserve quoted strings on a single line so `//` or `/*` inside strings stay intact.
    if (ch === '"' || ch === "'") {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < len && source[i] !== '\n') {
        const c = source[i];
        out += c;
        if (c === '\\' && i + 1 < len && source[i + 1] !== '\n') {
          out += source[i + 1];
          i += 2;
          continue;
        }
        i += 1;
        if (c === quote) break;
      }
      continue;
    }
    if (ch === '`') {
      out += ch;
      i += 1;
      while (i < len) {
        const c = source[i];
        out += c;
        if (c === '\\' && i + 1 < len) {
          out += source[i + 1];
          i += 2;
          continue;
        }
        i += 1;
        if (c === '`') break;
      }
      continue;
    }
    if (ch === '/' && next === '*') {
      out += '  ';
      i += 2;
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) {
        out += source[i] === '\n' ? '\n' : ' ';
        i += 1;
      }
      if (i < len) {
        out += '  ';
        i += 2;
      }
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < len && source[i] !== '\n') {
        out += ' ';
        i += 1;
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function extractCssDeclarations(css: string): Map<string, string> {
  const clean = stripCssComments(css);
  const declarations = new Map<string, string>();
  const declRe = /(?:^|[;{\n])\s*(--[a-zA-Z0-9_-]+)\s*:\s*([^;{}]+);/g;
  for (const match of clean.matchAll(declRe)) {
    declarations.set(match[1], match[2].trim());
  }
  return declarations;
}

function extractRuleBlock(css: string, selector: string): string {
  const clean = stripCssComments(css).replace(/\r\n/g, '\n');
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = clean.match(new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`));
  expect(match, `missing CSS rule for ${selector}`).not.toBeNull();
  return match![1];
}

function collectDefinedTokens(): Set<string> {
  const defined = new Set<string>();
  const styleFiles = walkFiles(TEST_DIR).filter((file) => file.endsWith('.css'));
  for (const cssFile of [...styleFiles, SHARED_UI_TOKENS_PATH]) {
    for (const token of extractCssDeclarations(readFileSync(cssFile, 'utf8')).keys()) {
      defined.add(token);
    }
  }

  const codeFiles = walkFiles(SRC_DIR).filter(
    (file) => /\.(ts|tsx)$/.test(file) && !/\.(?:test|spec|stories)\.[jt]sx?$/.test(file),
  );
  for (const codeFile of codeFiles) {
    const clean = stripTsComments(readFileSync(codeFile, 'utf8'));
    for (const match of clean.matchAll(/setProperty\(\s*['"](--[a-zA-Z0-9_-]+)['"]/g)) {
      defined.add(match[1]);
    }
  }
  return defined;
}

function findUndefinedVarUsages(
  source: string,
  defined: ReadonlySet<string>,
  fileLabel: string,
  isCss: boolean,
): string[] {
  const clean = isCss ? stripCssComments(source) : stripTsComments(source);
  const lines = clean.split(/\r?\n/);
  const violations: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    for (const match of lines[i].matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)/g)) {
      const token = match[1];
      if (!defined.has(token)) {
        violations.push(`${fileLabel}:${i + 1} ${token}`);
      }
    }
  }
  return violations;
}

// Console V2 colour tokens with each shared --ui-* alias replaced by its value in the given theme cascade.
function resolveThemeColors(...sharedSelectors: string[]): Map<string, string> {
  const sharedCss = readFileSync(SHARED_UI_TOKENS_PATH, 'utf8');
  const shared = new Map(
    sharedSelectors.flatMap((selector) => [...extractCssDeclarations(extractRuleBlock(sharedCss, selector))]),
  );
  const resolved = new Map<string, string>();
  for (const [name, value] of extractCssDeclarations(TOKENS_CSS)) {
    const alias = value.match(/^rgb\(var\((--ui-[a-z-]+)\)\)$/)?.[1];
    if (!alias) continue;
    const channels = shared.get(alias);
    expect(channels, `${name} aliases a missing shared token ${alias}`).toBeTruthy();
    resolved.set(name, channels!);
  }
  return resolved;
}

function assertDisabledThemeTokens(themeName: string, tokens: Map<string, string>): void {
  for (const required of ['--ink-3', '--paper-2', '--line-2', '--ink', '--accent']) {
    expect(tokens.get(required), `missing ${required} in ${themeName} theme`).toBeTruthy();
  }
  const mutedInk = tokens.get('--ink-3');
  expect(mutedInk, `${themeName} --ink-3 must differ from --ink`).not.toBe(tokens.get('--ink'));
  expect(mutedInk, `${themeName} --ink-3 must differ from --accent`).not.toBe(tokens.get('--accent'));
}

describe('Console V2 CSS custom property guard (#508)', () => {
  it('defines every var(--...) referenced across apps/console-v2/src', () => {
    const defined = collectDefinedTokens();
    const sourceFiles = walkFiles(SRC_DIR)
      .filter((file) => /\.(css|ts|tsx)$/.test(file))
      .filter((file) => !/\.(?:test|spec|stories)\.[jt]sx?$/.test(file))
      .sort();

    const violations: string[] = [];
    for (const file of sourceFiles) {
      const rel = relative(SRC_DIR, file).split('\\').join('/');
      const source = readFileSync(file, 'utf8');
      violations.push(...findUndefinedVarUsages(source, defined, `src/${rel}`, file.endsWith('.css')));
    }

    const message = `Undefined Console V2 CSS custom properties found:\n${violations.join('\n')}`;
    expect(violations, message).toEqual([]);
  });

  it('catches undefined properties like --muted and ignores comments and BEM selectors', () => {
    const defined = new Set(['--ink-3', '--paper-2']);
    const bemDeclarations = extractCssDeclarations('.btn--primary:hover { color: var(--ink-3); }');
    expect(bemDeclarations.has('--primary')).toBe(false);

    const tsSample = [
      '// var(--muted) in a line comment is ignored',
      '/* var(--muted) in a block comment is ignored */',
      "const ok = { color: 'var(--ink-3)' };",
      "const bad = { color: 'var(--muted)', border: '1px solid var(--unknown-line, var(--also-missing))' };",
    ].join('\n');
    expect(findUndefinedVarUsages(tsSample, defined, 'sample.tsx', false)).toEqual([
      'sample.tsx:4 --muted',
      'sample.tsx:4 --unknown-line',
      'sample.tsx:4 --also-missing',
    ]);
  });

  it('styles disabled buttons with --ink-3, --paper-2, and --line-2 in light and dark themes', () => {
    const disabledBtn = extractRuleBlock(COMPONENTS_CSS, '.btn:disabled, .btn[aria-disabled="true"]');
    expect(disabledBtn).toMatch(/color:\s*var\(--ink-3\);/);
    expect(disabledBtn).toMatch(/background:\s*var\(--paper-2\);/);
    expect(disabledBtn).toMatch(/border-color:\s*var\(--line-2\);/);
    expect(disabledBtn).not.toContain('var(--muted)');

    const disabledPrimarySelector = [
      '.btn--primary:disabled,',
      '.btn--primary[aria-disabled="true"],',
      '.btn--primary:disabled:hover,',
      '.btn--primary[aria-disabled="true"]:hover',
    ].join('\n');
    const disabledPrimary = extractRuleBlock(COMPONENTS_CSS, disabledPrimarySelector);
    expect(disabledPrimary).toMatch(/color:\s*var\(--ink-3\);/);
    expect(disabledPrimary).toMatch(/background:\s*var\(--paper-2\);/);
    expect(disabledPrimary).toMatch(/border-color:\s*var\(--line-2\);/);
    expect(disabledPrimary).not.toContain('var(--muted)');

    const lightTokens = resolveThemeColors(':root');
    const darkTokens = resolveThemeColors(':root', ':root[data-theme="dark"]');

    expect([...lightTokens.keys()].sort()).toEqual([...darkTokens.keys()].sort());
    assertDisabledThemeTokens('light', lightTokens);
    assertDisabledThemeTokens('dark', darkTokens);
  });

  it('takes every colour from the shared tokens, so one file changes the look (#1692)', () => {
    const colours = [...extractCssDeclarations(TOKENS_CSS)].filter(([, value]) =>
      /^(?:oklch|rgb|hsl|#)/.test(value),
    );
    expect(colours.length).toBeGreaterThan(30);
    expect(colours.filter(([, value]) => !/^rgb\(var\(--ui-[a-z-]+\)\)$/.test(value))).toEqual([]);
  });
});
