import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// #2320: each top-bar breadcrumb separator has the same spacing token on both inline sides.
// The list's column gap falls before the separator, and the gap inside `.crumb-wrap` falls
// after it. Flex gaps carry no physical side, so the same rule holds in LTR and RTL, and no
// phone (390px) or desktop (1440px) rule may override either gap.
const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const shellCss = readFileSync(resolve(TEST_DIR, '../styles/shell.css'), 'utf8').replace(
  /\/\*[\s\S]*?\*\//g,
  '',
);

function ruleBodies(selector: string): string[] {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return [...shellCss.matchAll(new RegExp(`^\\s*${escaped}\\s*\\{([^}]*)\\}`, 'gm'))].map(
    (match) => match[1],
  );
}

function declaration(body: string, property: string): string | undefined {
  return body.match(new RegExp(`(?:^|;|\\s)${property}:\\s*([^;]+);`))?.[1].trim();
}

describe('Console V2 top-bar breadcrumb separator spacing (#2320)', () => {
  it('puts the same spacing token before and after each separator', () => {
    const [list] = ruleBodies('.topbar__crumbs');
    const [wrap] = ruleBodies('.topbar__crumbs .crumb-wrap');

    const listColumnGap = declaration(list, 'gap')?.split(/\s+/).pop();
    const wrapGap = declaration(wrap, 'gap');

    expect(listColumnGap).toMatch(/^var\(--s-\d+\)$/);
    expect(wrapGap).toBe(listColumnGap);
  });

  it('adds no extra inline spacing on the separator or the label', () => {
    const separatorAndLabel = [
      ...ruleBodies('.topbar__crumbs .crumb-sep'),
      ...ruleBodies('.topbar__crumbs .crumb'),
    ];
    expect(separatorAndLabel.length).toBeGreaterThan(0);
    for (const body of separatorAndLabel) {
      expect(body).not.toMatch(/(?:margin|padding)(?:-inline|-left|-right)?(?:-start|-end)?\s*:/);
    }
  });

  it('keeps both gaps at every width: no other rule overrides them', () => {
    const overrides = [
      ...ruleBodies('.topbar__crumbs').slice(1),
      ...ruleBodies('.topbar__crumbs .crumb-wrap').slice(1),
    ];
    for (const body of overrides) {
      expect(declaration(body, 'gap')).toBeUndefined();
      expect(declaration(body, 'column-gap')).toBeUndefined();
    }
  });
});
