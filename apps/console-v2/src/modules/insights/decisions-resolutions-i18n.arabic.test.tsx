// EN/AR localization coverage for DecisionsModule and ResolutionsModule (#302).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, within } from '@testing-library/react';
import * as api from '@/lib/api';
import enCatalog from '@/lib/seed-raw/i18n/areas/en/insights-decisions-resolutions';
import arCatalog from '@/lib/seed-raw/i18n/areas/ar/insights-decisions-resolutions';
import { fill } from '@/lib/i18n';
import { findUntranslated } from '@/test/helpers/untranslated';
import { renderWithProviders } from '@/test/render';
import { DecisionsModule } from './decisions';
import { ResolutionsModule } from './resolutions';

type Tree = { [key: string]: string | Tree };

const PLURAL_CATEGORIES = ['zero', 'one', 'two', 'few', 'many', 'other'] as const;

// Shared chip labels owned by sibling PR #2090 (_components.tsx / _shared.ts).
const SIBLING_CHIP_TOKENS = ['All', 'Global', 'Tenant', 'Client', 'Sender', 'Source', 'Resource'];

const MOCK_DECISION_ROW = {
  id: 'dlog_test_1',
  timestamp: '2026-04-26T10:00:00Z',
  decision_category: 'route_assignment',
  decision_point: 'route.assign',
  decision_outcome: 'assigned',
  decision_reason: 'capacity_match',
  resource_type: 'route_run',
  resource_id: 'run_2843',
  resolved_from: 'tenant',
  settings_resolution_id: 'srlv_8331',
  correlation_id: 'cor_9911',
};

const MOCK_DECISION_DIRECTORY_ROW = {
  id: 'dlog_test_1',
  resolved_from: 'tenant',
  scope_path: [],
  scope_category: 'routing_policy',
  winning_settings_id: 'set_101',
  winning_version: 2,
  age_seconds: 120,
  has_correlation: true,
  has_resolution: true,
};

const MOCK_RESOLUTION_ROW = {
  id: 'srlv_test_1',
  category: 'route_assignment_policy',
  scope_path: [
    { rank: 1, scope_type: 'global', scope_id: null, has_value: true, value: { max_stops: 20 } },
    { rank: 2, scope_type: 'tenant', scope_id: 'org_1', has_value: true, value: { max_stops: 25 } },
  ],
  winning_scope_type: 'tenant' as const,
  winning_scope_id: 'org_1',
  winning_settings_id: 'set_101',
  winning_version: 2,
  resolved_at: '2026-04-26T10:05:00Z',
};

const MOCK_RESOLUTION_DIRECTORY_ROW = {
  id: 'srlv_test_1',
  ladder_levels_visited: 4,
  override_count: 2,
  age_seconds: 60,
  winning_scope_type: 'tenant',
};

function flatten(tree: Tree, prefix = ''): Map<string, string> {
  const out = new Map<string, string>();
  for (const [key, value] of Object.entries(tree)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (typeof value === 'string') out.set(path, value);
    else for (const [inner, text] of flatten(value, path)) out.set(inner, text);
  }
  return out;
}

function placeholders(text: string): string[] {
  return [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort();
}

function bdiTexts(root: ParentNode): string[] {
  return [...root.querySelectorAll('bdi')].map((node) => node.textContent ?? '');
}

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

describe('Insights decisions & resolutions catalog parity (#302)', () => {
  it('matches EN/AR keys, sorted placeholders, Arabic script, and zero Latin leakage', () => {
    const en = flatten(enCatalog as unknown as Tree);
    const ar = flatten(arCatalog as unknown as Tree);

    expect([...ar.keys()].sort()).toEqual([...en.keys()].sort());
    for (const [key, enText] of en) {
      const arText = ar.get(key) ?? '';
      expect(placeholders(arText), key).toEqual(placeholders(enText));
      expect(arText, key).toMatch(/[\u0600-\u06FF]/);
      const withoutPlaceholders = arText.replace(/\{(\w+)\}/g, '');
      expect(withoutPlaceholders, key).not.toMatch(/[A-Za-z]{2,}/);
    }

    for (const category of PLURAL_CATEGORIES) {
      expect(enCatalog.insightsDecisions.pills.liveNew[category]).toBeTruthy();
      expect(arCatalog.insightsDecisions.pills.liveNew[category]).toBeTruthy();
      expect(enCatalog.insightsResolutions.pills.directorySummary[category]).toBeTruthy();
      expect(arCatalog.insightsResolutions.pills.directorySummary[category]).toBeTruthy();
    }
  });
});

describe('DecisionsModule EN/AR localization (#302)', () => {
  it.each([
    ['en', 'Decision', 'log', 'You do not have permission to view the decision log'],
    ['ar', 'سجل', 'القرارات', 'ليست لديك صلاحية عرض سجل القرارات'],
  ] as const)(
    'renders capability-denied state in %s with <bdi> isolation',
    (locale, accent, plain, hintPrefix) => {
      const { container } = renderWithProviders(<DecisionsModule />, {
        locale,
        capabilities: ['shipments.read'],
      });

      expect(screen.getByText(accent)).toBeInTheDocument();
      expect(screen.getByText(plain)).toBeInTheDocument();
      expect(screen.getByText((text) => text.includes(hintPrefix))).toBeInTheDocument();
      expect(bdiTexts(container)).toContain('observability.read');
      if (locale === 'ar') expect(findUntranslated(container)).toEqual([]);
    },
  );

  it.each(['en', 'ar'] as const)(
    'renders populated table, pills, and drawer in %s with <bdi> isolation',
    async (locale) => {
      vi.spyOn(api, 'listDecisionLog').mockResolvedValue([MOCK_DECISION_ROW]);
      vi.spyOn(api, 'ui_list_resource_v1').mockImplementation(async (resource) => {
        if (resource === 'decision_log_directory') {
          return { rows: [MOCK_DECISION_DIRECTORY_ROW], total: 1 } as never;
        }
        return { rows: [], total: 0 } as never;
      });
      if (locale === 'ar') {
        const origGetLookups = api.getLookups;
        vi.spyOn(api, 'getLookups').mockImplementation((category) => {
          if (category === 'decision_category') {
            return [{ value: 'route_assignment', label: 'تعيين المسار', tone: 'info' }];
          }
          return origGetLookups(category);
        });
      }

      const { container } = renderWithProviders(<DecisionsModule />, {
        locale,
        capabilities: ['observability.read'],
      });

      const cat = locale === 'ar' ? arCatalog.insightsDecisions : enCatalog.insightsDecisions;
      // Wait for DataTable to mount before synchronous header assertions.
      const rowIdCell = await screen.findByText('run_2843');
      expect(rowIdCell.tagName).toBe('BDI');
      const directoryPill = await screen.findByTestId('decision-directory-pill');
      expect(directoryPill).toHaveAttribute('title', cat.pills.directorySummaryTitle);

      const thead = container.querySelector('thead');
      expect(thead).not.toBeNull();
      const head = within(thead as HTMLElement);
      expect(head.getByText(cat.columns.when)).toBeInTheDocument();
      expect(head.getByText(cat.columns.category)).toBeInTheDocument();
      expect(head.getByText(cat.columns.resource)).toBeInTheDocument();
      expect(head.getByText(cat.columns.id)).toBeInTheDocument();
      expect(head.getByText(cat.columns.scope)).toBeInTheDocument();
      expect(head.getByText(cat.columns.resolution)).toBeInTheDocument();

      expect(screen.getByText(cat.pills.source)).toBeInTheDocument();
      expect(screen.getByText(cat.pills.liveOff)).toBeInTheDocument();
      expect(screen.getByTestId('decisions-live-toggle')).toHaveTextContent(cat.liveToggle.start);
      expect(bdiTexts(container)).toEqual(expect.arrayContaining(['run_2843', 'srlv_8331']));
      // The table names the record; the raw code stays out of sight.
      expect(screen.getByText(locale === 'ar' ? 'تشغيل المسار' : 'Route run')).toBeInTheDocument();
      expect(head.getByText(cat.columns.outcome)).toBeInTheDocument();

      if (locale === 'ar') {
        const pageHeader = container.querySelector('.page-header');
        expect(pageHeader).not.toBeNull();
        expect(findUntranslated(pageHeader as HTMLElement)).toEqual([]);
        expect(findUntranslated(thead as HTMLElement)).toEqual([]);
        const allow = [...SIBLING_CHIP_TOKENS, 'decision', 'dlog_test_1'];
        expect(findUntranslated(container, allow)).toEqual([]);
      }

      fireEvent.click(rowIdCell);
      const drawerBody = await screen.findByTestId('decisions-drawer-body');
      expect(within(drawerBody).getByText(cat.drawer.decisionSummary)).toBeInTheDocument();
      expect(within(drawerBody).getByText(cat.drawer.relatedActivity)).toBeInTheDocument();
      const drawerBdi = ['route.assign', 'assigned', 'capacity_match', 'routing_policy'];
      expect(bdiTexts(drawerBody)).toEqual(expect.arrayContaining(drawerBdi));
      if (locale === 'ar') {
        expect(findUntranslated(drawerBody)).toEqual([]);
      }
    },
  );
});

describe('ResolutionsModule EN/AR localization (#302)', () => {
  it.each([
    ['en', 'Settings', 'resolution log', 'You do not have permission to view the settings resolution log'],
    ['ar', 'سجل', 'حسم الإعدادات', 'ليست لديك صلاحية عرض سجل حسم الإعدادات'],
  ] as const)(
    'renders capability-denied state in %s with <bdi> isolation',
    (locale, accent, plain, hintPrefix) => {
      const { container } = renderWithProviders(<ResolutionsModule />, {
        locale,
        capabilities: ['shipments.read'],
      });

      expect(screen.getByText(accent)).toBeInTheDocument();
      expect(screen.getByText(plain)).toBeInTheDocument();
      expect(screen.getByText((text) => text.includes(hintPrefix))).toBeInTheDocument();
      expect(bdiTexts(container)).toContain('observability.read');
      if (locale === 'ar') expect(findUntranslated(container)).toEqual([]);
    },
  );

  it.each(['en', 'ar'] as const)(
    'renders populated table, pills, and drawer in %s with <bdi> isolation',
    async (locale) => {
      vi.spyOn(api, 'listResolutionLog').mockResolvedValue([MOCK_RESOLUTION_ROW]);
      vi.spyOn(api, 'ui_list_resource_v1').mockImplementation(async (resource) => {
        if (resource === 'settings_resolution_directory') {
          return { rows: [MOCK_RESOLUTION_DIRECTORY_ROW], total: 1 } as never;
        }
        return { rows: [], total: 0 } as never;
      });

      const { container } = renderWithProviders(<ResolutionsModule />, {
        locale,
        capabilities: ['observability.read'],
      });

      const cat = locale === 'ar' ? arCatalog.insightsResolutions : enCatalog.insightsResolutions;
      // Wait for DataTable to mount before synchronous header assertions.
      const rowIdCell = await screen.findByText('srlv_test_1');
      expect(rowIdCell.tagName).toBe('BDI');
      const directoryPill = await screen.findByTestId('resolutions-directory-pill');
      expect(directoryPill).toHaveAttribute('title', cat.pills.directorySummaryTitle);
      expect(directoryPill).toHaveTextContent(locale === 'ar' ? 'المستأجر 1' : 'tenant 1');

      const thead = container.querySelector('thead');
      expect(thead).not.toBeNull();
      const head = within(thead as HTMLElement);
      expect(head.getByText(cat.columns.when)).toBeInTheDocument();
      expect(head.getByText(cat.columns.category)).toBeInTheDocument();
      expect(head.getByText(cat.columns.winner)).toBeInTheDocument();
      // The value that won comes first; the counts are off until someone adds the columns.
      expect(head.getByText(cat.columns.value)).toBeInTheDocument();
      expect(head.getByText(cat.columns.replaced)).toBeInTheDocument();
      expect(head.queryByText(cat.columns.levels)).toBeNull();
      expect(head.getByText(cat.columns.resolution)).toBeInTheDocument();

      expect(screen.getByText(cat.pills.source)).toBeInTheDocument();
      expect(bdiTexts(container)).toEqual(expect.arrayContaining(['route_assignment_policy', 'srlv_test_1']));

      if (locale === 'ar') {
        const pageHeader = container.querySelector('.page-header');
        expect(pageHeader).not.toBeNull();
        expect(findUntranslated(pageHeader as HTMLElement)).toEqual([]);
        expect(findUntranslated(thead as HTMLElement)).toEqual([]);
        const allow = [...SIBLING_CHIP_TOKENS, 'settings_resolution', 'srlv_test_1'];
        expect(findUntranslated(container, allow)).toEqual([]);
      }

      fireEvent.click(rowIdCell);
      const drawerBody = await screen.findByTestId('resolutions-drawer-body');
      expect(drawerBody).toHaveTextContent(
        fill(cat.drawer.levels, { levels: '4', overrides: '2' }),
      );
      if (locale === 'ar') expect(findUntranslated(drawerBody)).toEqual([]);
      const drawerHint = await screen.findByText(cat.drawer.hint);
      expect(drawerHint).toBeInTheDocument();
      if (locale === 'ar') {
        expect(findUntranslated(drawerHint)).toEqual([]);
      }
    },
  );
});
