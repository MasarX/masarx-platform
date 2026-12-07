import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// #1330 (WCAG 2.2 AA 1.4.12 Text Spacing): shell chrome, scope ladders and dashboard activity
// feeds wrap or grow instead of clipping under 1.4.12 spacing overrides.
// Rendered browser conformance is verified in tests/a11y/core-screens.conformance.a11y.spec.ts.
const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const shellCss = readFileSync(resolve(TEST_DIR, '../styles/shell.css'), 'utf8');
const modulesCss = readFileSync(resolve(TEST_DIR, '../styles/modules.css'), 'utf8');
const dashboardTsx = readFileSync(resolve(TEST_DIR, '../modules/dashboard.tsx'), 'utf8');

interface ConformanceRecord {
  status: string;
  issue?: string;
  failures?: string[];
}

interface ConformanceDoc {
  screens: Record<string, { records: Record<string, ConformanceRecord> }>;
}

const conformanceDoc = JSON.parse(
  readFileSync(resolve(TEST_DIR, '../../../../docs/product/ux/wcag22-conformance.json'), 'utf8'),
) as ConformanceDoc;

function ruleBody(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = css.match(new RegExp(`^${escaped}\\s*\\{([^}]*)\\}`, 'm'));
  expect(match, `expected CSS rule for ${selector}`).toBeTruthy();
  return match?.[1] ?? '';
}

const CORE_CONSOLE_SCREENS = [
  'console-dashboard',
  'console-shipments',
  'console-dispatch',
  'console-exceptions',
  'console-pickups',
  'console-tracking-map',
  'console-cod',
];

describe('Console V2 WCAG 1.4.12 text-spacing contracts (#1330)', () => {
  it('lets the shell top bar and status bar grow vertically when wrapped text expands', () => {
    const appShell = ruleBody(shellCss, '.app-shell');
    expect(appShell).toMatch(
      /grid-template-rows:\s*minmax\(var\(--topbar-h\),\s*auto\)\s+1fr\s+minmax\(var\(--evidence-h\),\s*auto\);/,
    );
  });

  it('allows topbar breadcrumbs to flex and wrap without fixed-width ellipsis clipping', () => {
    const crumbs = ruleBody(shellCss, '.topbar__crumbs');
    expect(crumbs).toMatch(/flex-wrap:\s*wrap;/);
    expect(crumbs).toMatch(/flex:\s*0\s+1\s+auto;/);
    expect(crumbs).not.toMatch(/max-width:\s*260px;/);
    expect(crumbs).not.toMatch(/overflow:\s*hidden;/);
    expect(crumbs).not.toMatch(/white-space:\s*nowrap;/);
    expect(crumbs).not.toMatch(/text-overflow:\s*ellipsis;/);

    const crumb = ruleBody(shellCss, '.topbar__crumbs .crumb');
    expect(crumb).toMatch(/overflow-wrap:\s*anywhere;/);
    expect(crumb).not.toMatch(/max-width:\s*128px;/);
    expect(crumb).not.toMatch(/overflow:\s*hidden;/);
    expect(crumb).not.toMatch(/white-space:\s*nowrap;/);
    expect(crumb).not.toMatch(/text-overflow:\s*ellipsis;/);
  });

  it('keeps statusbar evidence text wrapping without hidden ellipsis clipping', () => {
    const statusbar = ruleBody(shellCss, '.statusbar');
    expect(statusbar).toMatch(/overflow-x:\s*auto;/);

    const evidence = ruleBody(shellCss, '.status-evidence');
    expect(evidence).not.toMatch(/overflow:\s*hidden;/);
    expect(evidence).not.toMatch(/white-space:\s*nowrap;/);
    expect(evidence).not.toMatch(/text-overflow:\s*ellipsis;/);

    const evidenceText = ruleBody(shellCss, '.status-evidence__text');
    expect(evidenceText).not.toMatch(/overflow:\s*hidden;/);
    expect(evidenceText).not.toMatch(/text-overflow:\s*ellipsis;/);
  });

  it('wraps scope ladder ids and levels instead of clipping them with ellipsis', () => {
    const ladderLevel = ruleBody(modulesCss, '.ladder__level');
    expect(ladderLevel).toMatch(/min-width:\s*0;/);
    expect(ladderLevel).toMatch(/overflow-wrap:\s*anywhere;/);

    const ladderId = ruleBody(modulesCss, '.ladder__id');
    expect(ladderId).toMatch(/min-width:\s*0;/);
    expect(ladderId).toMatch(/overflow-wrap:\s*anywhere;/);
    expect(ladderId).not.toMatch(/overflow:\s*hidden;/);
    expect(ladderId).not.toMatch(/text-overflow:\s*ellipsis;/);
  });

  it('wraps dashboard activity feed rows and decision labels without hidden clipping', () => {
    const activityRow = ruleBody(modulesCss, '.activity-row');
    expect(activityRow).toMatch(/flex-wrap:\s*wrap;/);

    const activityRowSpan = ruleBody(modulesCss, '.activity-row > span');
    expect(activityRowSpan).toMatch(/min-width:\s*0;/);
    expect(activityRowSpan).toMatch(/overflow-wrap:\s*anywhere;/);

    const feedStart = dashboardTsx.indexOf('function DecisionLogFeed');
    const feedEnd = dashboardTsx.indexOf('function AuditLogFeed');
    expect(feedStart).toBeGreaterThan(-1);
    expect(feedEnd).toBeGreaterThan(feedStart);
    const decisionFeed = dashboardTsx.slice(feedStart, feedEnd);
    expect(decisionFeed).not.toMatch(/overflow:\s*'hidden'/);
    expect(decisionFeed).not.toMatch(/textOverflow:\s*'ellipsis'/);
    expect(decisionFeed).toMatch(/overflowWrap:\s*'anywhere'/);
  });

  it('records text-spacing as passing across all seven Console V2 core screens', () => {
    for (const screenId of CORE_CONSOLE_SCREENS) {
      const record = conformanceDoc.screens[screenId]?.records['text-spacing'];
      expect(record, `${screenId}/text-spacing`).toBeDefined();
      expect(record?.status, `${screenId}/text-spacing`).toBe('pass');
      expect(record?.issue, `${screenId}/text-spacing`).toBeUndefined();
      expect(record?.failures, `${screenId}/text-spacing`).toBeUndefined();
    }
  });
});
