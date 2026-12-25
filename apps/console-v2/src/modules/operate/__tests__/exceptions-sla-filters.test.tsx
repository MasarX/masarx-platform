import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  RouterContextProvider,
  createBrowserHistory,
  createRootRoute,
  createRouter,
} from '@tanstack/react-router';
import { renderWithProviders } from '@/test/render';
import { findUntranslated } from '@/test/helpers/untranslated';
import * as api from '@/lib/api';
import { resolveIntlLocale } from '@/lib/i18n';
import enOperateQueues from '@/lib/seed-raw/i18n/areas/en/operate-queues';
import arOperateQueues from '@/lib/seed-raw/i18n/areas/ar/operate-queues';
import {
  ExceptionsModule,
  classifySlaTone,
  parseExceptionSlaFilter,
  sortTasksBySlaDueAsc,
} from '@/modules/operate/exceptions';
import { Statusbar } from '@/shell/Statusbar';
import { ownViewKey } from '@/test/helpers/saved-view';

const COPY = {
  en: enOperateQueues.exceptions.slaFilter,
  ar: arOperateQueues.exceptions.slaFilter,
} as const;

const makeRouter = () => createRouter({ routeTree: createRootRoute(), history: createBrowserHistory() });

function fmtCount(locale: 'en' | 'ar', n: number): string {
  return new Intl.NumberFormat(resolveIntlLocale(locale)).format(n);
}

function buildMixedTasks(now: number): Array<Record<string, unknown>> {
  return [
    {
      id: 'tsk_later',
      task_id: 'TSK-LATER',
      task_type: 'dispatch_exception_review',
      subject: 'Alpha · Later due task',
      shipment_id: 'shp_later',
      sla_due_at: new Date(now + 120 * 60_000).toISOString(),
      status: 'open',
      allowed_actions: ['reschedule'],
      attempt_count: 1,
      metadata: { dispatch_exception_reason: 'recipient_unavailable' },
    },
    {
      id: 'tsk_missing_sla',
      task_id: 'TSK-NO-SLA',
      task_type: 'dispatch_exception_review',
      subject: 'Zulu · Missing SLA task',
      shipment_id: 'shp_no_sla',
      sla_due_at: '',
      status: 'open',
      allowed_actions: ['reschedule'],
      attempt_count: 1,
      metadata: { dispatch_exception_reason: 'recipient_unavailable' },
    },
    {
      id: 'tsk_due_soon',
      task_id: 'TSK-SOON',
      task_type: 'dispatch_exception_review',
      subject: 'Charlie · Due soon task',
      shipment_id: 'shp_soon',
      sla_due_at: new Date(now + 15 * 60_000).toISOString(),
      status: 'open',
      allowed_actions: ['reschedule'],
      attempt_count: 2,
      metadata: { dispatch_exception_reason: 'cod_discrepancy' },
    },
    {
      id: 'tsk_overdue_recent',
      task_id: 'TSK-OVER-10',
      task_type: 'dispatch_exception_review',
      subject: 'Bravo · Overdue 10m task',
      shipment_id: 'shp_over_10',
      sla_due_at: new Date(now - 10 * 60_000).toISOString(),
      status: 'open',
      allowed_actions: ['reschedule'],
      attempt_count: 2,
      metadata: { dispatch_exception_reason: 'address_or_zone_issue' },
    },
    {
      id: 'tsk_overdue_oldest',
      task_id: 'TSK-OVER-60',
      task_type: 'dispatch_exception_review',
      subject: 'Delta · Overdue 60m task',
      shipment_id: 'shp_over_60',
      sla_due_at: new Date(now - 60 * 60_000).toISOString(),
      status: 'escalated',
      allowed_actions: ['hold_at_branch'],
      attempt_count: 4,
      metadata: { dispatch_exception_reason: 'recipient_unavailable' },
    },
  ];
}

function visibleRowIds(): string[] {
  return Array.from(document.querySelectorAll('.dt__table tbody tr')).map(
    (row) => row.querySelector('td:nth-child(2)')?.textContent?.trim() ?? '',
  );
}

describe('Exceptions SLA filter helpers', () => {
  it('parses valid sla query values and ignores invalid ones cleanly', () => {
    expect(parseExceptionSlaFilter('overdue')).toBe('overdue');
    expect(parseExceptionSlaFilter('DUE_SOON')).toBe('due_soon');
    expect(parseExceptionSlaFilter(' all ')).toBe('all');
    expect(parseExceptionSlaFilter('bogus')).toBe('all');
    expect(parseExceptionSlaFilter('')).toBe('all');
    expect(parseExceptionSlaFilter(null)).toBe('all');
    expect(parseExceptionSlaFilter(undefined)).toBe('all');
  });

  it('classifies overdue, due soon, good, and missing SLA tones consistently', () => {
    const now = Date.parse('2026-12-17T10:00:00.000Z');
    expect(classifySlaTone('2026-12-17T09:50:00.000Z', 30, now)).toBe('danger');
    expect(classifySlaTone('2026-12-17T09:50:00.000Z', undefined, now)).toBe('danger');
    expect(classifySlaTone('2026-12-17T10:15:00.000Z', 30, now)).toBe('warn');
    expect(classifySlaTone('2026-12-17T10:45:00.000Z', 30, now)).toBe('good');
    expect(classifySlaTone('2026-12-17T10:15:00.000Z', undefined, now)).toBeNull();
    expect(classifySlaTone('', 30, now)).toBeNull();
    expect(classifySlaTone(null, 30, now)).toBeNull();
    expect(classifySlaTone('not-a-date', 30, now)).toBeNull();
  });

  it('default-sorts tasks by sla_due_at ascending with missing due dates last', () => {
    const sorted = sortTasksBySlaDueAsc([
      { id: 'missing', sla_due_at: null },
      { id: 'later', sla_due_at: '2026-12-17T12:00:00.000Z' },
      { id: 'invalid', sla_due_at: 'invalid' },
      { id: 'oldest', sla_due_at: '2026-12-17T08:00:00.000Z' },
      { id: 'empty', sla_due_at: '' },
      { id: 'middle', sla_due_at: '2026-12-17T09:30:00.000Z' },
    ]);
    expect(sorted.map((r) => r.id)).toEqual(['oldest', 'middle', 'later', 'missing', 'invalid', 'empty']);
  });
});

describe('ExceptionsModule · SLA quick-filter chips, default ordering, and URL sync (#2581)', () => {
  let router: ReturnType<typeof makeRouter>;

  beforeEach(() => {
    localStorage.removeItem(ownViewKey('tasks_ndr'));
    window.history.pushState(null, '', '/operate/exceptions');
    router = makeRouter();
    vi.spyOn(api, 'listTasks').mockResolvedValue(buildMixedTasks(Date.now()));
    vi.spyOn(api, 'resolveSettings').mockResolvedValue({
      category: 'task_sla_thresholds',
      value: { sla_warn_minutes_before_breach: 30 },
      resolved_from: 'global',
      scope_path: [{ scope_type: 'global', has_value: true }],
    } as never);
    vi.spyOn(api, 'resolve_ndr_branch_next_action_v1').mockResolvedValue('reschedule');
  });

  afterEach(() => {
    router.history.destroy();
    vi.restoreAllMocks();
    window.history.pushState(null, '', '/operate/exceptions');
  });

  it.each(['en', 'ar'] as const)(
    'shows localized SLA chips with live counts, filters rows, and syncs URL (%s)',
    async (locale) => {
      const user = userEvent.setup();
      const copy = COPY[locale];
      renderWithProviders(
        <RouterContextProvider router={router}>
          <ExceptionsModule />
        </RouterContextProvider>,
        { locale, capabilities: ['all'] },
      );

      await waitFor(() => {
        expect(visibleRowIds()).toEqual([
          'TSK-OVER-60',
          'TSK-OVER-10',
          'TSK-SOON',
          'TSK-LATER',
          'TSK-NO-SLA',
        ]);
      });

      const bar = screen.getByTestId('exceptions-sla-filters');
      expect(bar).toHaveAttribute('role', 'group');
      expect(bar).toHaveAttribute('aria-label', copy.groupLabel);
      if (locale === 'ar') {
        expect(findUntranslated(bar)).toEqual([]);
      }

      const overdueBtn = bar.querySelector<HTMLButtonElement>('[data-sla-filter="overdue"]')!;
      const dueSoonBtn = bar.querySelector<HTMLButtonElement>('[data-sla-filter="due_soon"]')!;
      const allBtn = bar.querySelector<HTMLButtonElement>('[data-sla-filter="all"]')!;

      expect(overdueBtn).toHaveTextContent(copy.overdue);
      expect(overdueBtn).toHaveTextContent(fmtCount(locale, 2));
      expect(dueSoonBtn).toHaveTextContent(copy.dueSoon);
      expect(dueSoonBtn).toHaveTextContent(fmtCount(locale, 1));
      expect(allBtn).toHaveTextContent(copy.all);
      expect(allBtn).toHaveTextContent(fmtCount(locale, 5));

      expect(allBtn).toHaveAttribute('aria-pressed', 'true');
      expect(allBtn.querySelector('svg')).not.toBeNull();
      expect(overdueBtn).toHaveAttribute('aria-pressed', 'false');
      expect(dueSoonBtn).toHaveAttribute('aria-pressed', 'false');

      await user.click(overdueBtn);
      await waitFor(() => {
        expect(overdueBtn).toHaveAttribute('aria-pressed', 'true');
        expect(overdueBtn.querySelector('svg')).not.toBeNull();
        expect(allBtn).toHaveAttribute('aria-pressed', 'false');
        expect(router.history.location.search).toBe('?sla=overdue');
        expect(visibleRowIds()).toEqual(['TSK-OVER-60', 'TSK-OVER-10']);
      });

      await user.click(dueSoonBtn);
      await waitFor(() => {
        expect(dueSoonBtn).toHaveAttribute('aria-pressed', 'true');
        expect(router.history.location.search).toBe('?sla=due_soon');
        expect(visibleRowIds()).toEqual(['TSK-SOON']);
      });

      await user.click(allBtn);
      await waitFor(() => {
        expect(allBtn).toHaveAttribute('aria-pressed', 'true');
        expect(router.history.location.search).toBe('');
        expect(visibleRowIds()).toEqual([
          'TSK-OVER-60',
          'TSK-OVER-10',
          'TSK-SOON',
          'TSK-LATER',
          'TSK-NO-SLA',
        ]);
      });
    },
  );

  it('honors initial ?sla=overdue URL query param and ignores invalid values', async () => {
    window.history.pushState(null, '', '/operate/exceptions?sla=overdue');
    const overdueRouter = makeRouter();
    const view = renderWithProviders(
      <RouterContextProvider router={overdueRouter}>
        <ExceptionsModule />
      </RouterContextProvider>,
      { locale: 'en', capabilities: ['all'] },
    );

    await waitFor(() => {
      expect(visibleRowIds()).toEqual(['TSK-OVER-60', 'TSK-OVER-10']);
    });
    expect(
      screen.getByTestId('exceptions-sla-filters').querySelector('[data-sla-filter="overdue"]'),
    ).toHaveAttribute('aria-pressed', 'true');

    act(() => {
      void overdueRouter.navigate({
        to: '/operate/exceptions',
        search: { sla: 'unknown_value' },
      } as never);
    });

    await waitFor(() => {
      expect(visibleRowIds()).toHaveLength(5);
      expect(
        screen.getByTestId('exceptions-sla-filters').querySelector('[data-sla-filter="all"]'),
      ).toHaveAttribute('aria-pressed', 'true');
    });

    view.unmount();
    overdueRouter.history.destroy();
  });

  it('keeps explicit user column sorting working over the default SLA ascending order', async () => {
    const user = userEvent.setup();
    renderWithProviders(
      <RouterContextProvider router={router}>
        <ExceptionsModule />
      </RouterContextProvider>,
      { locale: 'en', capabilities: ['all'] },
    );

    await waitFor(() => {
      expect(visibleRowIds()).toEqual(['TSK-OVER-60', 'TSK-OVER-10', 'TSK-SOON', 'TSK-LATER', 'TSK-NO-SLA']);
    });

    await user.click(screen.getByRole('columnheader', { name: 'Subject' }));
    await waitFor(() => {
      expect(visibleRowIds()).toEqual(['TSK-LATER', 'TSK-OVER-10', 'TSK-SOON', 'TSK-OVER-60', 'TSK-NO-SLA']);
    });
  });

  it('supports keyboard arrow navigation across SLA filter chips', async () => {
    const user = userEvent.setup();
    renderWithProviders(
      <RouterContextProvider router={router}>
        <ExceptionsModule />
      </RouterContextProvider>,
      { locale: 'en', capabilities: ['all'] },
    );

    await waitFor(() => expect(visibleRowIds()).toHaveLength(5));
    const bar = screen.getByTestId('exceptions-sla-filters');
    const overdueBtn = bar.querySelector<HTMLButtonElement>('[data-sla-filter="overdue"]')!;
    const dueSoonBtn = bar.querySelector<HTMLButtonElement>('[data-sla-filter="due_soon"]')!;
    const allBtn = bar.querySelector<HTMLButtonElement>('[data-sla-filter="all"]')!;

    overdueBtn.focus();
    await user.keyboard('{ArrowRight}');
    expect(dueSoonBtn).toHaveFocus();
    await user.keyboard('{End}');
    expect(allBtn).toHaveFocus();
    await user.keyboard('{Home}');
    expect(overdueBtn).toHaveFocus();
    await user.keyboard('{Enter}');

    await waitFor(() => {
      expect(overdueBtn).toHaveAttribute('aria-pressed', 'true');
      expect(router.history.location.search).toBe('?sla=overdue');
    });
  });

  it.each(['en', 'ar'] as const)(
    'shows localized zero-match empty state with one-click Clear filter reset (%s)',
    async (locale) => {
      const user = userEvent.setup();
      const copy = COPY[locale];
      const now = Date.now();
      vi.spyOn(api, 'listTasks').mockResolvedValue([
        {
          id: 'tsk_only_later',
          task_id: 'TSK-ONLY-LATER',
          task_type: 'dispatch_exception_review',
          subject: 'Later only task',
          shipment_id: 'shp_only_later',
          sla_due_at: new Date(now + 120 * 60_000).toISOString(),
          status: 'open',
          allowed_actions: ['reschedule'],
          attempt_count: 1,
          metadata: { dispatch_exception_reason: 'recipient_unavailable' },
        },
      ]);
      window.history.pushState(null, '', '/operate/exceptions?sla=overdue');
      const emptyRouter = makeRouter();

      const view = renderWithProviders(
        <RouterContextProvider router={emptyRouter}>
          <ExceptionsModule />
        </RouterContextProvider>,
        { locale, capabilities: ['all'] },
      );

      expect(await screen.findByText(copy.emptyTitle)).toBeInTheDocument();
      const clearBtn = screen.getByRole('button', { name: copy.clearFilter });
      expect(clearBtn).toBeInTheDocument();
      if (locale === 'ar') {
        const emptyState = clearBtn.closest('.state') as HTMLElement;
        expect(findUntranslated(emptyState)).toEqual([]);
      }

      await user.click(clearBtn);
      await waitFor(() => {
        expect(emptyRouter.history.location.search).toBe('');
        expect(visibleRowIds()).toEqual(['TSK-ONLY-LATER']);
      });

      view.unmount();
      emptyRouter.history.destroy();
    },
  );

  it('links Statusbar NDR count directly to /operate/exceptions?sla=overdue', async () => {
    const user = userEvent.setup();
    window.history.pushState(null, '', '/');
    const navRouter = makeRouter();
    const navigateSpy = vi.spyOn(navRouter, 'navigate');

    const view = renderWithProviders(
      <RouterContextProvider router={navRouter}>
        <Statusbar />
      </RouterContextProvider>,
      { locale: 'en', capabilities: ['all'] },
    );

    const statusbarSummary = screen.getByTestId('statusbar-summary');
    const ndrButton = within(statusbarSummary).getByTestId('statusbar-exceptions');
    await user.click(ndrButton);

    await waitFor(() => {
      expect(navigateSpy).toHaveBeenCalledWith({
        to: '/operate/exceptions',
        search: { sla: 'overdue' },
      });
      expect(navRouter.history.location.pathname).toBe('/operate/exceptions');
      expect(navRouter.history.location.search).toBe('?sla=overdue');
    });

    view.unmount();
    navRouter.history.destroy();
  });

  it('keeps >= 44px phone tap targets for SLA quick-filter chips in modules.css', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/styles/modules.css'), 'utf8');
    const phoneBlock = css.slice(
      css.indexOf('/* ---------- Exceptions SLA quick-filter bar (#2581) ---------- */'),
    );
    expect(phoneBlock).toMatch(
      /@media\s*\(max-width:\s*720px\)[\s\S]*\.exceptions-sla-chip[\s\S]*min-height:\s*44px/,
    );
    expect(phoneBlock).toMatch(
      /@media\s*\(max-width:\s*720px\)[\s\S]*\.exceptions-sla-chip[\s\S]*min-width:\s*44px/,
    );
  });
});
