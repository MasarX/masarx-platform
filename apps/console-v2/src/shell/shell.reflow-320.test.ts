import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// #1329 (WCAG 2.2 AA 1.4.10 Reflow): shell, shared components and multi-pane module layouts
// shrink cleanly to 320px without page-level horizontal scroll or viewport text clipping.
// Rendered browser conformance is verified in tests/a11y/core-screens.conformance.a11y.spec.ts.
const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const shellCss = readFileSync(resolve(TEST_DIR, '../styles/shell.css'), 'utf8');
const componentsCss = readFileSync(resolve(TEST_DIR, '../styles/components.css'), 'utf8');
const modulesCss = readFileSync(resolve(TEST_DIR, '../styles/modules.css'), 'utf8');
const trackingMapTsx = readFileSync(resolve(TEST_DIR, '../modules/operate/tracking-map.tsx'), 'utf8');

const phoneShell = shellCss.slice(shellCss.indexOf('@media (max-width: 720px)'));
const lastPhoneComponents = componentsCss.slice(componentsCss.lastIndexOf('@media (max-width: 720px)'));
const compactComponents = componentsCss.slice(componentsCss.lastIndexOf('@media (max-width: 480px)'));
const stackedModules = modulesCss.slice(modulesCss.indexOf('@media (max-width: 980px)'));
const dashboardPhoneModules = modulesCss.slice(modulesCss.indexOf('.activity-row:hover'));

/** Returns the offset in `css` of the last base (non-@media) declaration for a selector. */
function lastBaseRuleIndex(css: string, selectorPattern: RegExp): number {
  const mask = (text: string) => text.replace(/[^\n]/g, ' ');
  const masked = css
    .replace(/\/\*[\s\S]*?\*\//g, mask)
    .replace(/@media[^{]*\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/g, mask);
  let last = -1;
  for (const match of masked.matchAll(selectorPattern)) {
    if (match.index !== undefined) last = match.index;
  }
  return last;
}

describe('Console V2 WCAG 1.4.10 reflow-320 layout contracts (#1329)', () => {
  it('uses minmax(0, 1fr) for the shell main column and avoids 100vw overflow', () => {
    expect(shellCss).toMatch(/grid-template-columns:\s*var\(--sidenav-w-rail\)\s+minmax\(0,\s*1fr\);/);
    expect(shellCss).not.toMatch(/width:\s*100vw;/);
    expect(phoneShell).toMatch(/grid-template-columns:\s*minmax\(0,\s*1fr\);/);
    expect(phoneShell).toMatch(/grid-template-rows:\s*auto\s+1fr\s+minmax\(var\(--evidence-h\),\s*auto\);/);
    expect(phoneShell).toMatch(/\.topbar\s*\{[^}]*min-height:\s*44px;/);
  });

  it('reflows topbar, breadcrumbs, search trigger and statusbar cleanly at phone width', () => {
    expect(phoneShell).toMatch(/\.topbar\s*\{[^}]*flex-wrap:\s*wrap;/);
    expect(phoneShell).toMatch(/\.topbar__crumbs\s*\{[^}]*flex-wrap:\s*wrap;[^}]*overflow:\s*visible;/);
    expect(phoneShell).toMatch(/\.cmd-trigger\s*\{[^}]*min-width:\s*0;/);
    expect(phoneShell).toMatch(/\.statusbar\s*\{[^}]*flex-wrap:\s*wrap;[^}]*overflow:\s*visible;/);
    expect(phoneShell).toMatch(/\.status-evidence\s*\{[^}]*min-width:\s*0;/);
  });

  it('constrains page containers, KPI strips and horizontal table wrappers', () => {
    expect(componentsCss).toMatch(/\.page\s*\{[^}]*min-width:\s*0;[^}]*max-width:\s*100%;/);
    expect(componentsCss).toMatch(/\.dt-wrap\s*\{[^}]*min-width:\s*0;[^}]*max-width:\s*100%;/);
    expect(componentsCss).toMatch(/\.dt\s*\{[^}]*overflow:\s*auto;[^}]*min-width:\s*0;/);
    expect(compactComponents).toMatch(/\.kpi-strip\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\);/);
    expect(compactComponents).toMatch(/\.kvgrid__row\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\);/);
  });

  it('stacks dispatch three-pane, tracking map split and dashboard grid at narrow viewports', () => {
    expect(modulesCss).toMatch(/\.three-pane\s*\{[^}]*460px\s+minmax\(0,\s*1fr\)\s+380px;/);
    expect(modulesCss).toMatch(/\.three-pane\s*\{[^}]*grid-template-rows:\s*minmax\(0,\s*1fr\);/);
    expect(modulesCss).toMatch(/\.pane__body\s*\{[^}]*min-height:\s*0;/);
    expect(modulesCss).not.toMatch(/\.run-row__head\s*\{\s*display:\s*flex;[^}]*flex-wrap:\s*wrap;/);
    expect(stackedModules).toMatch(/\.three-pane\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\);/);
    expect(stackedModules).toMatch(/\.three-pane\s*\{[^}]*grid-template-rows:\s*auto;/);
    expect(stackedModules).toMatch(/\.run-row__head\s*\{[^}]*flex-wrap:\s*wrap;/);

    expect(modulesCss).toMatch(/\.tracking-map-layout\s*\{[^}]*minmax\(0,\s*1fr\)\s+380px;/);
    expect(modulesCss).toMatch(/\.tracking-map-layout\s*\{[^}]*grid-template-rows:\s*minmax\(0,\s*1fr\);/);
    expect(modulesCss).toMatch(/\.map-canvas\s*>\s*\.btn\s*\{[^}]*max-width:\s*calc\(100%\s*-\s*24px\);/);
    expect(modulesCss).toMatch(/\.tracking-map__attribution\s*\{[^}]*max-width:\s*calc\(100%\s*-\s*24px\);/);
    expect(modulesCss).toMatch(/\.tracking-map__attribution\s*\{[^}]*overflow-wrap:\s*anywhere;/);
    expect(stackedModules).toMatch(
      /\.tracking-map-layout\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\);/,
    );
    expect(stackedModules).toMatch(/\.tracking-map-layout\s*\{[^}]*grid-template-rows:\s*auto;/);
    const stackedMap = stackedModules.match(/\.tracking-map-layout\s*>\s*\.map-canvas\s*\{[^}]*\}/)?.[0];
    expect(stackedMap).toBeDefined();
    expect(stackedMap).toMatch(/width:\s*100%;/);
    expect(stackedMap).toMatch(/max-width:\s*100%;/);
    expect(stackedMap).not.toMatch(/aspect-ratio:/);

    expect(modulesCss).toMatch(/\.dash-grid\s*\{[^}]*repeat\(12,\s*minmax\(0,\s*1fr\)\);/);
    expect(dashboardPhoneModules).toMatch(
      /\.dash-grid\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\);/,
    );
    expect(trackingMapTsx).toContain('className="tracking-map-layout"');
    expect(trackingMapTsx).toContain('className="tracking-map-sidebar"');
    expect(trackingMapTsx).not.toMatch(/gridTemplateColumns:\s*'1fr 380px'/);
    expect(trackingMapTsx).toContain('preserveAspectRatio="xMidYMid meet"');
    const svgTextTags = trackingMapTsx.match(/<text\b[^>]*>/g) ?? [];
    expect(svgTextTags.length).toBeGreaterThanOrEqual(4);
    for (const tag of svgTextTags) {
      expect(tag).toContain('textAnchor="middle"');
    }
    expect(trackingMapTsx).toMatch(/showLegend\s*\?\s*\(\s*<text\b[^>]*x=\{W \/ 2\}[^>]*textAnchor="middle"/);
  });

  it('declares responsive @media reflow overrides after base rules to avoid cascade shadowing', () => {
    const componentsMediaPos = componentsCss.lastIndexOf('@media (max-width: 720px)');
    const componentsCompactPos = componentsCss.lastIndexOf('@media (max-width: 480px)');
    expect(componentsMediaPos).toBeGreaterThan(lastBaseRuleIndex(componentsCss, /^\.btn\s*\{/gm));
    expect(componentsMediaPos).toBeGreaterThan(lastBaseRuleIndex(componentsCss, /^\.chip\s*\{/gm));
    expect(componentsMediaPos).toBeGreaterThan(lastBaseRuleIndex(componentsCss, /^\.scope-pill\s*\{/gm));
    expect(componentsMediaPos).toBeGreaterThan(lastBaseRuleIndex(componentsCss, /^\.live-chip\s*\{/gm));
    expect(componentsMediaPos).toBeGreaterThan(lastBaseRuleIndex(componentsCss, /^\.search-input\s*\{/gm));
    expect(componentsMediaPos).toBeGreaterThan(lastBaseRuleIndex(componentsCss, /^\.dt-tb-search\s*\{/gm));
    expect(componentsMediaPos).toBeGreaterThan(lastBaseRuleIndex(componentsCss, /^\.dt-tb-count\s*\{/gm));
    expect(componentsMediaPos).toBeGreaterThan(lastBaseRuleIndex(componentsCss, /^\.dt-tb-view-tab\s*\{/gm));
    expect(componentsCompactPos).toBeGreaterThan(componentsMediaPos);
    expect(componentsCompactPos).toBeGreaterThan(lastBaseRuleIndex(componentsCss, /^\.kpi-strip\s*\{/gm));
    expect(componentsCompactPos).toBeGreaterThan(lastBaseRuleIndex(componentsCss, /^\.kvgrid__row\s*\{/gm));
    expect(lastPhoneComponents).toMatch(/\.btn,\s*\.chip,\s*\.scope-pill\s*\{[^}]*white-space:\s*normal;/);
    expect(lastPhoneComponents).toMatch(/\.dt__table \.btn,[\s\S]*white-space:\s*nowrap;/);

    const runRowMediaPos = modulesCss.indexOf('@media (max-width: 980px)');
    expect(runRowMediaPos).toBeGreaterThan(lastBaseRuleIndex(modulesCss, /^\.run-row__head\s*\{/gm));
    expect(runRowMediaPos).toBeGreaterThan(lastBaseRuleIndex(modulesCss, /^\.run-row__id\s*\{/gm));
    expect(runRowMediaPos).toBeGreaterThan(lastBaseRuleIndex(modulesCss, /^\.run-row__driver\s*\{/gm));

    const mapMediaPos = modulesCss.indexOf(
      '@media (max-width: 980px)',
      lastBaseRuleIndex(modulesCss, /^\.tracking-map__attribution\s*\{/gm),
    );
    expect(mapMediaPos).toBeGreaterThan(lastBaseRuleIndex(modulesCss, /^\.tracking-map-layout\s*\{/gm));
    expect(mapMediaPos).toBeGreaterThan(lastBaseRuleIndex(modulesCss, /^\.map-canvas\s*\{/gm));

    const activityBasePos = lastBaseRuleIndex(modulesCss, /^\.activity-row\s*\{/gm);
    const activityPhonePos = modulesCss.indexOf('@media (max-width: 720px)', activityBasePos);
    expect(activityBasePos).toBeGreaterThan(-1);
    expect(activityPhonePos).toBeGreaterThan(activityBasePos);
    expect(modulesCss.slice(activityPhonePos)).toMatch(/\.activity-row\s*\{[^}]*flex-wrap:\s*wrap;/);

    const shellPhonePos = shellCss.indexOf('@media (max-width: 720px)');
    expect(shellPhonePos).toBeGreaterThan(lastBaseRuleIndex(shellCss, /^\.topbar\s*\{/gm));
    expect(shellPhonePos).toBeGreaterThan(lastBaseRuleIndex(shellCss, /^\.topbar__crumbs\s*\{/gm));
    expect(shellPhonePos).toBeGreaterThan(lastBaseRuleIndex(shellCss, /^\.statusbar\s*\{/gm));
  });
});
