import { useEffect, useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { useLatestCallback } from '@/hooks/useLatestCallback';

const here = path.dirname(fileURLToPath(import.meta.url));
const consoleV2SrcRoot = path.resolve(here, '..', '..');
const repoRoot = path.resolve(consoleV2SrcRoot, '..', '..', '..');
const uiPkgSrcRoot = path.resolve(repoRoot, 'packages', 'ui', 'src');

function collectSourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) return collectSourceFiles(fullPath);
    if (!/\.(ts|tsx)$/.test(entry.name)) return [];
    if (entry.name.includes('.test.')) return [];
    if (entry.name === 'routeTree.gen.ts') return [];
    return [fullPath];
  });
}

const EXHAUSTIVE_DEPS_DISABLE_RE = /eslint-disable(?:-next-line|-line)?[^\r\n]*react-hooks\/exhaustive-deps/;

describe('react-hooks/exhaustive-deps suppression guard', () => {
  it('forbids react-hooks/exhaustive-deps eslint-disable directives in Console V2 and packages/ui', () => {
    const roots = [consoleV2SrcRoot, uiPkgSrcRoot];
    const violations = roots.flatMap((root) =>
      collectSourceFiles(root).flatMap((file) => {
        const lines = readFileSync(file, 'utf8').split(/\r?\n/);
        return lines.flatMap((line, index) =>
          EXHAUSTIVE_DEPS_DISABLE_RE.test(line)
            ? [`${path.relative(repoRoot, file)}:${index + 1}:${line.trim()}`]
            : [],
        );
      }),
    );

    expect(violations).toEqual([]);
  }, 20000);
});

describe('useLatestCallback', () => {
  it('keeps callback identity stable across renders while reading fresh state without re-running effects', async () => {
    const user = userEvent.setup();
    const effectRuns = vi.fn();
    const observedValues: number[] = [];
    const seenCallbacks = new Set<() => void>();

    function Harness() {
      const [count, setCount] = useState(0);
      const readLatest = useLatestCallback(() => {
        observedValues.push(count);
      });
      seenCallbacks.add(readLatest);

      useEffect(() => {
        effectRuns();
        const onKey = (event: KeyboardEvent) => {
          if (event.key === 'x') readLatest();
        };
        document.addEventListener('keydown', onKey);
        return () => document.removeEventListener('keydown', onKey);
      }, [effectRuns, readLatest]);

      return (
        <button type="button" onClick={() => setCount((c) => c + 1)}>
          Increment {count}
        </button>
      );
    }

    render(<Harness />);

    await user.click(screen.getByRole('button', { name: 'Increment 0' }));
    await user.click(screen.getByRole('button', { name: 'Increment 1' }));

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'x' }));

    expect(seenCallbacks.size).toBe(1);
    expect(effectRuns).toHaveBeenCalledTimes(1);
    expect(observedValues).toEqual([2]);
  });
});
