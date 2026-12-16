// ar-polish-status-dashboard-kpi.test.tsx: Console V2 Arabic polish for the status bar decision
// evidence (#2465), the dashboard decision feed (#2466), and KPI hints and tracking map subtitles
// (#2468), in English and Arabic. Sample decisions are synthetic.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ComponentProps } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { waitFor } from '@testing-library/react';
import { renderWithProviders } from '@/test/render';
import { findUntranslated } from '@/test/helpers/untranslated';
import { fill } from '@/lib/i18n';
import { getConsoleCatalog, translateCatalog, type Locale, type Translate } from '@/lib/i18n-catalog';
import { DecisionEvidenceText, formatDecisionCategory } from '@/shell/Statusbar';
import { FeedTime, decisionResourceName, decisionScopeLabel } from '@/modules/dashboard';
import { KPICard } from '@/components/KPICard';
import { TrackingMapModule } from '@/modules/operate/tracking-map';
import enLabels from '@/lib/seed-raw/i18n/areas/en/decision-labels';
import arLabels from '@/lib/seed-raw/i18n/areas/ar/decision-labels';
import enScope from '@/lib/seed-raw/i18n/areas/en/scope';
import arScope from '@/lib/seed-raw/i18n/areas/ar/scope';
import enDashboard from '@/lib/seed-raw/i18n/areas/en/dashboard';
import arDashboard from '@/lib/seed-raw/i18n/areas/ar/dashboard';
import arShell from '@/lib/seed-raw/i18n/areas/ar/shell';

const SRC_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const source = (file: string) => readFileSync(resolve(SRC_DIR, file), 'utf8');

type Entry = ComponentProps<typeof DecisionEvidenceText>['entry'];
const AT = '2026-04-25T13:30:00Z';
const entry = (overrides: Partial<Entry> = {}): Entry => ({
  id: 'dlog_test_1',
  timestamp: AT,
  decision_category: 'route_assignment',
  resource_type: 'route_run',
  resolved_from: 'tenant',
  settings_resolution_id: 'srlv_test_1',
  ...overrides,
});

// A live row can carry a scope type this build does not know yet.
const UNKNOWN_SCOPE = 'galaxy' as unknown as Entry['resolved_from'];

const translator =
  (locale: Locale): Translate =>
  (path, fallback) =>
    translateCatalog(getConsoleCatalog(locale), path, fallback);

// Latin words a raw decision_log value or a humanized key would leak into Arabic text.
const RAW_TOKENS = /\b(?:tenant|client|global|sender|route_assignment|route_run|Route|Run|Record|Resolved)\b/;

afterEach(() => {
  vi.restoreAllMocks();
});

describe('status bar decision evidence (#2465)', () => {
  it('shows the category and winning scope from the English catalog', async () => {
    const view = renderWithProviders(<DecisionEvidenceText entry={entry()} />, { locale: 'en' });
    const scope = fill(enScope.scopePill.title, { scope: enScope.scopePill.type.tenant });
    await waitFor(() => expect(view.container.querySelector('.ev-scope')).toHaveTextContent(scope));
    expect(view.container.querySelector('.ev-cat')).toHaveTextContent(
      enLabels.decisionLabel.category.route_assignment,
    );
  });

  it('shows the category and winning scope in Arabic with no raw scope or English label', async () => {
    const view = renderWithProviders(<DecisionEvidenceText entry={entry()} />, { locale: 'ar' });
    const scope = fill(arScope.scopePill.title, { scope: arScope.scopePill.type.tenant });
    await waitFor(() => expect(view.container.querySelector('.ev-scope')).toHaveTextContent(scope));
    expect(view.container.querySelector('.ev-cat')).toHaveTextContent(
      arLabels.decisionLabel.category.route_assignment,
    );
    expect(view.container.textContent).not.toMatch(RAW_TOKENS);
    expect(findUntranslated(view.container)).toEqual([]);

    // The clock time is isolated in <bdi>, not forced LTR in the Latin monospace font.
    const time = view.container.querySelector('time');
    expect(time).toHaveAttribute('datetime', AT);
    expect(time).not.toHaveClass('mono');
    expect(time?.querySelector('bdi')?.textContent).toMatch(/[0-9٠-٩]/);
  });

  it('falls back to the Arabic "Decision" and omits an unknown scope instead of printing raw values', async () => {
    const view = renderWithProviders(
      <DecisionEvidenceText
        entry={entry({ decision_category: 'workflow_run.failed', resolved_from: UNKNOWN_SCOPE })}
      />,
      { locale: 'ar' },
    );
    await waitFor(() =>
      expect(view.container.querySelector('.ev-cat')).toHaveTextContent(arShell.shell.status.decision),
    );
    expect(view.container.querySelector('.ev-scope')).toBeNull();
    expect(view.container.textContent).not.toMatch(/galaxy|workflow|Workflow/);
    expect(findUntranslated(view.container)).toEqual([]);
  });

  it('keeps the English command label and humanized fallback for an uncatalogued category', () => {
    const t = translator('en');
    const registry = { commands: [{ key: 'service_offerings.create', label: 'New offering' }] };
    expect(formatDecisionCategory('service_offerings.create', registry, t, 'en')).toBe('New offering');
    expect(formatDecisionCategory('workflow_run.failed', { commands: [] }, t, 'en')).toBe(
      'Workflow Run Failed',
    );
    expect(formatDecisionCategory('integration_plugin.set_binding', { commands: [] }, t, 'en')).toBe(
      enLabels.decisionLabel.category.integration_plugin_set_binding,
    );
    expect(formatDecisionCategory('service_offerings.create', registry, translator('ar'), 'ar')).toBe(
      arShell.shell.status.decision,
    );
  });
});

describe('dashboard decision feed (#2466)', () => {
  it.each<Locale>(['en', 'ar'])(
    'shows only the clock time, isolated and not monospace (%s)',
    async (locale) => {
      const view = renderWithProviders(<FeedTime at={AT} />, { locale });
      const cell = view.container.querySelector('.activity-row__time');
      await waitFor(() =>
        expect(cell?.querySelector('bdi')?.textContent).toMatch(/[0-9٠-٩]{1,2}:[0-9٠-٩]{2}/),
      );
      const text = cell?.textContent ?? '';
      // No year, month or date separator: the old split on "," left the full Arabic date in place.
      expect(text).not.toMatch(/2026|٢٠٢٦|Apr|أبريل|،|,/);
      expect(cell).not.toHaveClass('mono');
    },
  );

  it('never splits a formatted date string to get the time', () => {
    expect(source('modules/dashboard.tsx')).not.toMatch(/\.split\(','\)/);
  });

  it('labels resource types and scopes from the catalog in English and Arabic', () => {
    const en = translator('en');
    const ar = translator('ar');
    expect(decisionResourceName('route_run', en, 'en')).toBe(enLabels.decisionLabel.resource.route_run);
    expect(decisionResourceName('route_run', ar, 'ar')).toBe(arLabels.decisionLabel.resource.route_run);
    expect(decisionResourceName('sender', ar, 'ar')).toBe(arLabels.decisionLabel.resource.sender);
    expect(decisionScopeLabel('tenant', en, 'en')).toBe(enDashboard.dashboard.scope.tenant);
    expect(decisionScopeLabel('tenant', ar, 'ar')).toBe(arDashboard.dashboard.scope.tenant);
    expect(decisionScopeLabel('sender', ar, 'ar')).toBe(arDashboard.dashboard.scope.sender);
    expect(decisionScopeLabel('', ar, 'ar')).toBe(arDashboard.dashboard.scope.default);
  });

  it('humanizes an unknown value in English but never prints it raw in Arabic', () => {
    const en = translator('en');
    const ar = translator('ar');
    expect(decisionResourceName('galaxy_thing', en, 'en')).toBe('Galaxy Thing');
    expect(decisionResourceName('galaxy_thing', ar, 'ar')).toBe(arLabels.decisionLabel.resource.other);
    expect(decisionResourceName(undefined, ar, 'ar')).toBe(arLabels.decisionLabel.resource.other);
    expect(decisionScopeLabel('galaxy', en, 'en')).toBe('Galaxy');
    expect(decisionScopeLabel('galaxy', ar, 'ar')).toBe(arDashboard.dashboard.scope.other);
    for (const label of [
      ...Object.values(arLabels.decisionLabel.category),
      ...Object.values(arLabels.decisionLabel.resource),
      ...Object.values(arDashboard.dashboard.scope),
    ]) {
      expect(label).toMatch(/[؀-ۿ]/);
      expect(label).not.toMatch(/[A-Za-z]/);
    }
  });
});

describe('KPI hints and tracking map subtitles (#2468)', () => {
  const arabicHint = fill(arDashboard.dashboard.kpiHint.activeRuns, { n: '+12' });

  it.each<Locale>(['en', 'ar'])('renders the KPI hint without the forced-LTR .mono class (%s)', (locale) => {
    const hint = locale === 'ar' ? arabicHint : fill(enDashboard.dashboard.kpiHint.activeRuns, { n: '+12' });
    const view = renderWithProviders(<KPICard label="—" value={12} delta={hint} />, { locale });
    const delta = view.container.querySelector('.kpi__delta');
    expect(delta).toHaveTextContent(hint);
    expect(delta).not.toHaveClass('mono');
    expect(view.container.querySelector('[dir="ltr"]')).toBeNull();
  });

  it('sets Arabic KPI hints in the Arabic UI font and leaves them out of the LTR monospace rule', () => {
    const rtl = source('styles/rtl.css').replace(/\/\*[\s\S]*?\*\//g, '');
    const rules = [...rtl.matchAll(/([^{}]+)\{([^}]*)\}/g)].map(([, selectors, body]) => ({
      selectors: selectors.split(',').map((selector) => selector.trim()),
      body,
    }));
    const forcedLtr = rules.filter((rule) => /direction:\s*ltr/.test(rule.body));
    expect(forcedLtr.length).toBeGreaterThan(0);
    for (const rule of forcedLtr) expect(rule.selectors).not.toContain('[dir="rtl"] .kpi__delta');
    const arabicFont = rules.find((rule) => rule.selectors.includes('[dir="rtl"] .kpi__delta'));
    expect(arabicFont?.body).toMatch(/font-family:\s*'IBM Plex Sans Arabic'/);
    expect(source('components/KPICard.tsx')).not.toMatch(/kpi__delta mono/);
  });

  it('keeps Arabic tracking subtitles out of monospace and isolates only the city', async () => {
    renderWithProviders(<TrackingMapModule />, { locale: 'ar', capabilities: ['all'] });
    await waitFor(() =>
      expect(document.querySelectorAll('.tracking-map-sidebar__detail').length).toBeGreaterThan(0),
    );
    const details = [...document.querySelectorAll('.tracking-map-sidebar__detail')];
    for (const detail of details) {
      expect(detail).not.toHaveClass('mono');
      expect(detail.closest('.mono')).toBeNull();
      const city = detail.querySelector('bdi');
      expect(city).not.toBeNull();
      expect(city?.textContent).not.toContain(' - ');
    }
    // The return service label is Arabic prose outside the isolated city.
    const arabicService = details.filter((detail) =>
      [...detail.childNodes].some(
        (node) => node.nodeType === Node.TEXT_NODE && /[؀-ۿ]/.test(node.textContent ?? ''),
      ),
    );
    expect(arabicService.length).toBeGreaterThan(0);
  });
});
