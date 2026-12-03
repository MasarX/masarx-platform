import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// #433: at phone width the document scrolls, not `.main__inner`. Layout itself is checked in
// tests/a11y/phone-scroll.a11y.spec.ts; this guards the rule in the PR's unit run.
const css = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../styles/shell.css'), 'utf8');
const phone = css.slice(css.indexOf('@media (max-width: 720px)'));

describe('Console V2 shell at phone width', () => {
  it('lets the document scroll instead of the page area', () => {
    expect(phone).toMatch(/\.app-shell \{[^}]*height: auto;[^}]*overflow: visible;/);
    expect(phone).toMatch(/\.app-shell \.main__inner \{[^}]*overflow: visible;/);
    expect(phone).toMatch(/\.app-shell \.main,/);
  });

  it('keeps the top bar in view and clears it on focus scrolls', () => {
    expect(phone).toMatch(/\.app-shell \.topbar \{ position: sticky; top: 0; \}/);
    expect(phone).toMatch(/html:has\(\.app-shell\) \{ scroll-padding-top: var\(--topbar-h\); \}/);
  });

  it('ends the page with the status bar instead of pinning it over page content', () => {
    expect(phone).not.toMatch(/\.statusbar[^{]*\{[^}]*position: (sticky|fixed)/);
    // Overlays that reserved the status bar's height at the viewport bottom drop it on phones.
    expect(phone).toMatch(/\.drawer-root, \.toast-root, \.notifs-panel, \.app-shell \.sidenav \{ --evidence-h: 0px; \}/);
  });
});
