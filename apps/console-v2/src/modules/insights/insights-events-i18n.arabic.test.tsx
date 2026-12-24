// EN/AR localization coverage for insights domain-events, ui-events, and _hooks (#302).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import * as api from '@/lib/api';
import enEvents from '@/lib/seed-raw/i18n/areas/en/insights-events';
import arEvents from '@/lib/seed-raw/i18n/areas/ar/insights-events';
import { findUntranslated } from '@/test/helpers/untranslated';
import { renderWithProviders } from '@/test/render';
import { DomainEventsModule } from './domain-events';
import { UiEventsModule } from './ui-events';
import { useScopeOptions } from './_hooks';

type Tree = { [key: string]: string | Tree };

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

function listResult(rows: Array<Record<string, unknown>>) {
  return {
    rows: rows.map((row) => ({ ...row })),
    total: rows.length,
    page: 0,
    page_size: 50,
  } as never;
}

function ScopeOptionsProbe() {
  const options = useScopeOptions();
  return (
    <ul data-testid="scope-options-probe">
      {options.map((opt) => (
        <li key={opt.key} data-scope={opt.key}>
          {opt.label}
        </li>
      ))}
    </ul>
  );
}

const recentIso = () => new Date(Date.now() - 5 * 60 * 1000).toISOString();

const DOMAIN_ROW = {
  id: 'de-1',
  created_at: recentIso(),
  event_type: 'shipment.created',
  resource_type: 'shipment',
  resource_id: 'shp-401',
  correlation_id: 'cor-901',
  workflow_run_id: 'wfr-301',
};

const UI_ROW = {
  id: 'ue-1',
  created_at: recentIso(),
  event_type: 'button.click',
  app: 'console-v2',
  event_context: '/operate/shipments',
  event_name: 'shipments.export',
  user_id: 'usr-77',
};

const UI_DIRECTORY_ROWS = [
  {
    id: 'ue-1',
    path_label: '/operate/shipments',
    command_label: 'shipments.export',
    age_seconds: 12,
    is_action: true,
    has_resolution: true,
    has_scope: true,
  },
  {
    id: 'ue-2',
    path_label: '/operate/dispatch',
    command_label: 'dispatch.assign',
    age_seconds: 30,
    is_action: true,
    has_resolution: true,
    has_scope: false,
  },
  {
    id: 'ue-3',
    path_label: '/operate/pickups',
    command_label: 'pickups.refresh',
    age_seconds: 45,
    is_action: true,
    has_resolution: false,
    has_scope: false,
  },
];

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

describe('Insights events i18n catalog parity (#302)', () => {
  it('matches EN/AR keys, sorted placeholders, Arabic script, and zero Latin leakage', () => {
    const en = flatten(enEvents.insightsEvents as Tree, 'insightsEvents');
    const ar = flatten(arEvents.insightsEvents as Tree, 'insightsEvents');

    expect([...ar.keys()].sort()).toEqual([...en.keys()].sort());
    for (const [key, enText] of en) {
      const arText = ar.get(key) ?? '';
      expect(placeholders(arText), key).toEqual(placeholders(enText));
      expect(arText, key).toMatch(/[\u0600-\u06FF]/);
      const withoutPlaceholders = arText.replace(/\{(\w+)\}/g, '');
      expect(withoutPlaceholders, key).not.toMatch(/[A-Za-z]{2,}/);
    }
  });
});

const SCOPE_ROWS = [
  { id: 'sc-1', scope_type: 'global', ladder_rank: 0, is_enabled: true },
  { id: 'sc-2', scope_type: 'tenant', ladder_rank: 1, is_enabled: true },
];

const SCOPE_CASES = [
  ['en', 'All', 'Global', 'Tenant'],
  ['ar', 'الكل', 'عام', 'مؤسسة'],
] as const;

const DOMAIN_DENIED_CASES = [
  ['en', 'Domain', 'events', 'You do not have permission to view domain events (observability.read).'],
  ['ar', 'أحداث', 'النطاق', 'ليس لديك إذن لعرض أحداث النطاق (observability.read).'],
] as const;

const DOMAIN_CASES = [
  [
    'en',
    {
      streamPill: 'Domain event stream',
      windowPill: 'window · all',
      headers: ['When', 'Event', 'Resource type', 'Resource', 'Activity reference', 'Workflow run'],
      drawerTitle: 'Activity details',
      eventLine: 'Event: shipment.created',
      resourceLine: 'Resource: Shipment',
      eventLabel: 'Shipment created',
      resourceLabel: 'Shipment',
      workflowLine: 'Workflow: wfr-301',
    },
  ],
  [
    'ar',
    {
      streamPill: 'تدفق أحداث النطاق',
      windowPill: 'النافذة · الكل',
      headers: ['الوقت', 'الحدث', 'نوع المورد', 'المورد', 'مرجع النشاط', 'تشغيل سير العمل'],
      drawerTitle: 'تفاصيل النشاط',
      eventLine: 'الحدث: shipment.created',
      resourceLine: 'المورد: الشحنة',
      eventLabel: 'حدث الشحنة: إنشاء',
      resourceLabel: 'الشحنة',
      workflowLine: 'سير العمل: wfr-301',
    },
  ],
] as const;

const UI_DENIED_CASES = [
  ['en', 'UI', 'events', 'You do not have permission to view UI events (observability.read).'],
  ['ar', 'أحداث', 'الواجهة', 'ليس لديك إذن لعرض أحداث الواجهة (observability.read).'],
] as const;

const UI_CASES = [
  [
    'en',
    {
      streamPill: 'UI event stream',
      windowPill: 'window · 24h',
      directoryPill: '3 actions · 2 resolved',
      directoryTitle: '3 action events, 2 with setting resolution, 1 with explicit scope.',
      headers: ['When', 'Person', 'What they did', 'App', 'Screen', 'Command'],
      app: 'Console',
      action: 'Pressed a button',
      drawerTitle: 'UI event · ue-1',
      refLine: 'Activity reference: ue-1',
      activityLine: 'Command: shipments.export',
      areaLine: 'Screen: /operate/shipments',
    },
  ],
  [
    'ar',
    {
      streamPill: 'تدفق أحداث الواجهة',
      windowPill: 'النافذة · 24 س',
      directoryPill: '3 إجراءات · محسومان',
      directoryTitle: '3 أحداث إجراءات، 2 مع حسم إعدادات، 1 بنطاق صريح.',
      headers: ['الوقت', 'الشخص', 'ما الذي فعله', 'التطبيق', 'الشاشة', 'الأمر'],
      app: 'لوحة التحكم',
      action: 'الضغط على زر',
      drawerTitle: 'حدث واجهة · ue-1',
      refLine: 'مرجع النشاط: ue-1',
      activityLine: 'الأمر: shipments.export',
      areaLine: 'الشاشة: /operate/shipments',
    },
  ],
] as const;

describe('useScopeOptions EN/AR localization (#302)', () => {
  it.each(SCOPE_CASES)('%s localizes scope options', async (locale, allLabel, globalLabel, tenantLabel) => {
    vi.spyOn(api, 'ui_list_resource_v1').mockResolvedValue(listResult(SCOPE_ROWS));

    const { container } = renderWithProviders(<ScopeOptionsProbe />, { locale });
    const list = await screen.findByTestId('scope-options-probe');
    await waitFor(() => {
      expect(within(list).getAllByRole('listitem')).toHaveLength(3);
    });
    expect(within(list).getByText(allLabel)).toBeInTheDocument();
    expect(within(list).getByText(globalLabel)).toBeInTheDocument();
    expect(within(list).getByText(tenantLabel)).toBeInTheDocument();
    if (locale === 'ar') expect(findUntranslated(container)).toEqual([]);
  });
});

describe('DomainEventsModule EN/AR localization (#302)', () => {
  it.each(DOMAIN_DENIED_CASES)('%s renders denied state', (locale, accent, plain, expectedHint) => {
    const opts = { locale, capabilities: ['shipments.read'] };
    const { container } = renderWithProviders(<DomainEventsModule />, opts);

    expect(screen.getByText(accent)).toBeInTheDocument();
    expect(screen.getByText(plain)).toBeInTheDocument();
    const capEl = screen.getByText('observability.read');
    expect(capEl.tagName.toLowerCase()).toBe('bdi');
    expect(capEl.parentElement).toHaveTextContent(expectedHint);
    if (locale === 'ar') expect(findUntranslated(container)).toEqual([]);
  });

  it.each(DOMAIN_CASES)('%s renders table and drawer with bdi isolation', async (locale, expected) => {
    const user = userEvent.setup();
    vi.spyOn(api, 'ui_list_resource_v1').mockResolvedValue(listResult([DOMAIN_ROW]));

    const opts = { locale, capabilities: ['observability.read'] };
    const { container } = renderWithProviders(<DomainEventsModule />, opts);

    // Wait for DataTable to mount before querying remaining headers.
    expect(await screen.findByText(expected.headers[0])).toBeInTheDocument();
    for (const header of expected.headers.slice(1)) {
      expect(screen.getByText(header)).toBeInTheDocument();
    }
    expect(screen.getByText(expected.streamPill)).toBeInTheDocument();
    expect(screen.getByText(expected.windowPill)).toBeInTheDocument();

    const eventCell = screen.getByText('shipment.created');
    expect(eventCell.tagName.toLowerCase()).toBe('bdi');
    expect(screen.getByText(expected.eventLabel)).toBeInTheDocument();
    expect(screen.getByText('shp-401').tagName.toLowerCase()).toBe('bdi');
    expect(screen.getByText('cor-901').tagName.toLowerCase()).toBe('bdi');
    expect(screen.getByText('wfr-301').tagName.toLowerCase()).toBe('bdi');

    if (locale === 'ar') {
      const headerEl = container.querySelector('.page-header');
      expect(headerEl).not.toBeNull();
      expect(findUntranslated(headerEl!)).toEqual([]);
      // RangeChips 'All' chip is owned by _components.tsx; entityKind/row key appear in tr aria-label.
      expect(findUntranslated(container, ['All', 'domain_event', 'de-1'])).toEqual([]);
    }

    await user.click(eventCell);
    const titleHeading = await screen.findByRole('heading', { level: 2, name: expected.drawerTitle });
    expect(titleHeading).toBeInTheDocument();

    const dialog = screen.getByRole('dialog');
    const drawerEventToken = within(dialog).getByText('shipment.created');
    expect(drawerEventToken.tagName.toLowerCase()).toBe('bdi');
    expect(drawerEventToken.parentElement).toHaveTextContent(expected.eventLine);
    const drawerResourceToken = within(dialog).getByText(expected.resourceLabel);
    expect(drawerResourceToken.tagName.toLowerCase()).toBe('bdi');
    expect(drawerResourceToken.parentElement).toHaveTextContent(expected.resourceLine);
    expect(within(dialog).getByText('wfr-301').parentElement).toHaveTextContent(expected.workflowLine);

    if (locale === 'ar') expect(findUntranslated(dialog)).toEqual([]);
  });
});

describe('UiEventsModule EN/AR localization (#302)', () => {
  it.each(UI_DENIED_CASES)('%s renders denied state', (locale, accent, plain, expectedHint) => {
    const opts = { locale, capabilities: ['shipments.read'] };
    const { container } = renderWithProviders(<UiEventsModule />, opts);

    expect(screen.getByText(accent)).toBeInTheDocument();
    expect(screen.getByText(plain)).toBeInTheDocument();
    const capEl = screen.getByText('observability.read');
    expect(capEl.tagName.toLowerCase()).toBe('bdi');
    expect(capEl.parentElement).toHaveTextContent(expectedHint);
    if (locale === 'ar') expect(findUntranslated(container)).toEqual([]);
  });

  it.each(UI_CASES)('%s renders table, pill, and drawer with bdi isolation', async (locale, expected) => {
    const user = userEvent.setup();
    vi.spyOn(api, 'listUiEventLog').mockResolvedValue([UI_ROW]);
    vi.spyOn(api, 'ui_list_resource_v1').mockImplementation(async (resource) => {
      if (resource === 'ui_event_log_directory') return listResult(UI_DIRECTORY_ROWS);
      return listResult([]);
    });

    const opts = { locale, capabilities: ['observability.read'] };
    const { container } = renderWithProviders(<UiEventsModule />, opts);

    // Wait for DataTable to mount before querying remaining headers.
    expect(await screen.findByText(expected.headers[0])).toBeInTheDocument();
    for (const header of expected.headers.slice(1)) {
      expect(screen.getByText(header)).toBeInTheDocument();
    }
    expect(screen.getByText(expected.streamPill)).toBeInTheDocument();
    expect(screen.getByText(expected.windowPill)).toBeInTheDocument();

    const dirPill = await screen.findByTestId('ui-events-directory-pill');
    expect(dirPill).toHaveTextContent(expected.directoryPill);
    expect(dirPill).toHaveAttribute('title', expected.directoryTitle);

    const commandCell = screen.getByText('shipments.export');
    expect(commandCell.tagName.toLowerCase()).toBe('bdi');
    expect(screen.getByText(expected.app).tagName.toLowerCase()).toBe('bdi');
    expect(screen.getByText(expected.action)).toBeInTheDocument();
    expect(screen.getByText('/operate/shipments').tagName.toLowerCase()).toBe('bdi');
    expect(screen.getByText('usr-77').tagName.toLowerCase()).toBe('bdi');

    if (locale === 'ar') {
      const headerEl = container.querySelector('.page-header');
      expect(headerEl).not.toBeNull();
      expect(findUntranslated(headerEl!)).toEqual([]);
      // RangeChips 'All' chip is owned by _components.tsx; entityKind/row key appear in tr aria-label.
      expect(findUntranslated(container, ['All', 'ui_event', 'ue-1'])).toEqual([]);
    }

    await user.click(commandCell);
    const titleHeading = await screen.findByRole('heading', { level: 2, name: expected.drawerTitle });
    expect(titleHeading).toBeInTheDocument();
    expect(within(titleHeading).getByText('ue-1').tagName.toLowerCase()).toBe('bdi');

    const dialog = screen.getByRole('dialog');
    const drawerRef = within(dialog)
      .getAllByText('ue-1')
      .find((el) => el.closest('p'));
    expect(drawerRef).toBeDefined();
    expect(drawerRef!.tagName.toLowerCase()).toBe('bdi');
    expect(drawerRef!.parentElement).toHaveTextContent(expected.refLine);

    const drawerActivity = within(dialog).getByText('shipments.export');
    expect(drawerActivity.tagName.toLowerCase()).toBe('bdi');
    expect(drawerActivity.parentElement).toHaveTextContent(expected.activityLine);

    const drawerArea = within(dialog).getByText('/operate/shipments');
    expect(drawerArea.tagName.toLowerCase()).toBe('bdi');
    expect(drawerArea.parentElement).toHaveTextContent(expected.areaLine);

    if (locale === 'ar') expect(findUntranslated(dialog)).toEqual([]);
  });
});
