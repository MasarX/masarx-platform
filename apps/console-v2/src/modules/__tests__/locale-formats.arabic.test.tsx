// locale-formats.arabic.test.tsx: dispatch, exceptions and /finance/cod format times, percentages and ages
// in the app language, and English output keeps its shape (#302). Sample data is synthetic.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import { renderWithProviders } from '@/test/render';
import { findUntranslated } from '@/test/helpers/untranslated';
import * as api from '@/lib/api';
import * as ds from '@/lib/data-source';
import { fill, resolveIntlLocale } from '@/lib/i18n';
import arDispatch from '@/lib/seed-raw/i18n/areas/ar/dispatch';
import enDispatch from '@/lib/seed-raw/i18n/areas/en/dispatch';
import { DispatchModule } from '@/modules/operate/dispatch';
import { ExceptionsModule } from '@/modules/operate/exceptions';
import { CodModule } from '@/modules/finance/cod';
import {
  exceptionReturnCompleteResource,
  exceptionReturnOperatorIdentity,
  exceptionTaskRows,
} from '@/modules/operate/__tests__/exceptions-return.fixtures';
import { ownViewKey } from '@/test/helpers/saved-view';

type Locale = 'en' | 'ar';
const LOCALES: Locale[] = ['ar', 'en'];
const RUN_START = { ar: arDispatch.dispatch.runs.start, en: enDispatch.dispatch.runs.start };

// Expected values come from Intl in the same locale the app resolves, so the test does not pin ICU data.
const hourMinute = (locale: Locale, iso: string) =>
  new Intl.DateTimeFormat(resolveIntlLocale(locale), { hour: '2-digit', minute: '2-digit' }).format(new Date(iso));
const percent = (locale: Locale, value: number) =>
  new Intl.NumberFormat(resolveIntlLocale(locale), { style: 'percent' }).format(value);
const days = (locale: Locale, value: number) =>
  new Intl.NumberFormat(resolveIntlLocale(locale), { style: 'unit', unit: 'day', unitDisplay: 'narrow' }).format(value);

afterEach(() => {
  vi.restoreAllMocks();
});

describe.each(LOCALES)('Dispatch run start times (%s)', (locale) => {
  beforeEach(() => {
    window.history.pushState(null, '', '/operate/dispatch');
  });

  it('formats each run start in the app language', async () => {
    const { rows } = await api.ui_list_resource_complete<{ planned_start_at?: string | null }>('route_runs');
    const expected = rows
      .map((row) => row.planned_start_at)
      .filter((iso): iso is string => Boolean(iso))
      .map((iso) => fill(RUN_START[locale], { time: hourMinute(locale, iso) }));

    renderWithProviders(<DispatchModule />, { locale, capabilities: ['all'] });
    await waitFor(() => expect(document.querySelector('.run-row.is-active')).not.toBeNull());

    const starts = [...document.querySelectorAll('.run-row__start')];
    expect(starts.length).toBeGreaterThan(0);
    for (const start of starts) expect(expected).toContain(start.textContent);
    if (locale === 'ar') expect(starts.flatMap((start) => findUntranslated(start))).toEqual([]);
    expect(document.documentElement.dir).toBe(locale === 'ar' ? 'rtl' : 'ltr');
  });
});

describe.each(LOCALES)('Exceptions SLA due time (%s)', (locale) => {
  const SLA_DUE = '2030-03-04T09:05:00.000Z';
  const COMPLETE_RESOURCE = ds.ui_list_resource_complete;

  beforeEach(() => {
    window.history.pushState(null, '', '/operate/exceptions');
    vi.spyOn(ds, 'resolve_ndr_branch_next_action_v1').mockResolvedValue('reschedule');
    vi.spyOn(ds, 'listTasks').mockResolvedValue([{ ...exceptionTaskRows[0], sla_due_at: SLA_DUE }]);
    vi.spyOn(ds, 'ui_list_resource_complete').mockImplementation((resource, opts) =>
      exceptionReturnCompleteResource(resource, opts, COMPLETE_RESOURCE),
    );
    vi.spyOn(api, 'resolveSettings').mockResolvedValue({
      category: 'task_sla_thresholds',
      value: { sla_warn_minutes_before_breach: 45 },
      resolved_from: 'global',
      scope_path: [{ scope_type: 'global', has_value: true }],
    } as never);
  });

  it('formats the SLA due time in the app language', async () => {
    renderWithProviders(<ExceptionsModule />, { identity: exceptionReturnOperatorIdentity, locale });
    const due = await screen.findByText(hourMinute(locale, SLA_DUE), undefined, { timeout: 5000 });
    expect(due).toHaveClass('mono');
    expect(document.documentElement.dir).toBe(locale === 'ar' ? 'rtl' : 'ltr');
  }, 10000);
});

describe.each(LOCALES)('COD KPI percentages and row age (%s)', (locale) => {
  beforeEach(() => {
    localStorage.removeItem(ownViewKey('cod'));
    const realCompleteList = api.ui_list_resource_complete;
    vi.spyOn(api, 'ui_list_resource_complete').mockImplementation(async (resource, opts) => {
      if (resource === 'settlement_batches' || resource === 'workflow_run_directory') return { rows: [], total: 0 };
      if (resource !== 'cod_entries') return realCompleteList(resource, opts);
      return {
        rows: [
          {
            id: 'cod_fmt_1',
            organization_id: 'org_rashed',
            subject_id: 'shipment_fmt_1',
            currency: 'SAR',
            collected_at: '2026-05-15T05:00:00.000Z',
            created_at: '2026-05-15T05:00:00.000Z',
            metadata: { tracking: 'COD-FMT-SAMPLE', expected: 240, collected: 0, remitted: 0, discrepancy: 0, status: 'pending' },
          },
        ],
        total: 1,
      };
    });
    vi.spyOn(api, 'compute_cod_payment_collection_summary_v1').mockResolvedValue({
      scope: { organization_id: 'org_rashed' },
      expected: 450,
      collected: 430,
      remitted: 190,
      variance: -20,
    });
  });

  it('formats the KPI percentages and the row age in the app language', async () => {
    renderWithProviders(<CodModule />, {
      locale,
      capabilities: ['all'],
      identity: { capabilities: ['all'], user: { organization_id: 'org_rashed' } },
    });
    expect(await screen.findByText('COD-FMT-SAMPLE')).toBeInTheDocument();

    // 430 / 450 and 190 / 450, rounded to whole percents.
    const kpis = document.querySelector('.kpi-strip')!.textContent;
    expect(kpis).toContain(percent(locale, 0.96));
    expect(kpis).toContain(percent(locale, 0.42));

    const age = [...document.querySelectorAll('.dt__table tbody .chip[title]')].find((chip) => /\d/.test(chip.textContent ?? ''))!;
    expect(age).toBeDefined();
    expect(age.textContent).toBe(days(locale, Number(/\d+/.exec(age.textContent!)![0])));
    if (locale === 'ar') expect(findUntranslated(age)).toEqual([]);
    expect(document.documentElement.dir).toBe(locale === 'ar' ? 'rtl' : 'ltr');
  });
});
