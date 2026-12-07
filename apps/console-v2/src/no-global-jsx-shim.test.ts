// Console V2 must not rely on a global JSX namespace shim (#656).
// Callers use explicit React types (ReactNode, ReactElement, or React.JSX.*) instead of bare JSX.*.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SELF = resolve(fileURLToPath(import.meta.url));
const SRC = dirname(SELF);
const BARE_JSX_OR_NAMESPACE = /(?<![.\w$])JSX\s*\.\s*[A-Za-z_$]|\bnamespace\s+JSX\b/g;

function stripComments(source: string): string {
  const withoutBlock = source.replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, ' '));
  return withoutBlock.replace(/(^|[^:\\])\/\/[^\n]*/gm, '$1');
}

function findBareJsxViolations(raw: string): number[] {
  const stripped = stripComments(raw);
  const lines = new Set<number>();
  for (const match of stripped.matchAll(BARE_JSX_OR_NAMESPACE)) {
    const index = match.index ?? 0;
    lines.add(stripped.slice(0, index).split('\n').length);
  }
  return [...lines];
}

describe('Console V2 JSX typing contract (#656)', () => {
  it('detects bare JSX references and global namespaces', () => {
    const globalShim = 'declare global {\n  namespace JSX {\n    type Element = unknown;\n  }\n}';
    const comments = '// prose mentioning JSX.Element\n{/* no branching in the JSX. */}';
    const urlThenBare = 'const url = "https://example.com";\nconst x: JSX.Element = null;';

    expect(findBareJsxViolations('type Row = () => JSX.Element;')).toEqual([1]);
    expect(findBareJsxViolations('const items: Array<JSX.Element> = [];')).toEqual([1]);
    expect(findBareJsxViolations(globalShim)).toEqual([2]);
    expect(findBareJsxViolations('type Ok = () => React.JSX.Element;')).toEqual([]);
    expect(findBareJsxViolations(comments)).toEqual([]);
    expect(findBareJsxViolations(urlThenBare)).toEqual([2]);
  });

  it('removes the global react-jsx.d.ts shim', () => {
    expect(existsSync(join(SRC, 'react-jsx.d.ts'))).toBe(false);
  });

  it('has no bare JSX references or global JSX namespace in src', () => {
    const entries = readdirSync(SRC, { recursive: true, encoding: 'utf8' });
    const files = entries.filter((file) => /\.(ts|tsx)$/.test(file));
    const offenders = files.flatMap((file) => {
      const fullPath = resolve(SRC, file);
      if (fullPath === SELF) return [];
      const rel = file.replace(/\\/g, '/');
      return findBareJsxViolations(readFileSync(fullPath, 'utf8')).map((line) => `${rel}:${line}`);
    });
    expect(offenders).toEqual([]);
  });
});
