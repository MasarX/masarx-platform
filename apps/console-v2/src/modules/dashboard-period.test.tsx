// dashboard-period.test.tsx — the Home time range changes the figures, the cash totals and the feeds,
// in English and Arabic. Data is synthetic.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import * as api from '@/lib/api';
import { DashboardModule } from '@/modules/dashboard';
import { renderWithProviders } from '@/test/render';
import { en as enBase } from '@/lib/seed-raw/i18n/en';
import { ar as arBase } from '@/lib/seed-raw/i18n/ar';
import en from '@/lib/seed-raw/i18n/areas/en/dashboard';
import ar from '@/lib/seed-raw/i18n/areas/ar/dashboard';

const COPY = { en: en.dashboard, ar: ar.dashboard } as const;
const BASE = { en: enBase, ar: arBase } as const;

/** Rows end at the newest one in sample mode, so ages are relative to the first. */
const NEWEST = Date.parse('2026-04-12T09:30:00.000Z');
const decision = (id: string, hoursOld: number) => ({
  id,
  timestamp: new Date(NEWEST - hoursOld * 3_600_000).toISOString(),
  decision_category: 'route_assignment',
  resource_type: 'route_run',
  resolved_from: 'tenant',
});

function showView(id: string) {
  localStorage.setItem('console-v2.dashboard.active', id);
}

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

describe.each(['en', 'ar'] as const)('Home time range (%s)', (locale) => {
  const copy = COPY[locale];

  async function pickRange(range: '1h' | '7d') {
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: copy.range['24h'] }));
    await user.click(await screen.findByText(copy.range[range]));
  }

  it('reads the figures again for the picked period', async () => {
    const read = vi.spyOn(api, 'dashboardPeriodFigures').mockImplementation(async (minutes) => ({
      figures: [
        { key: 'shipments_delivered', value: minutes === 10_080 ? 70 : 10, previous: 4 },
        { key: 'out_for_delivery_now', value: 3 },
      ],
      route_runs: null,
    }));
    renderWithProviders(<DashboardModule />, { capabilities: ['all'], locale });

    const strip = within(screen.getByRole('region', { name: copy.widget.kpi }));
    const card = async () => (await strip.findByText(copy.figure.shipments_delivered)).closest('.kpi')!;
    expect((await card()).querySelector('.kpi__value')).toHaveTextContent(/^(10|١٠)$/);
    expect((await card()).querySelector('.kpi__delta')!.textContent).toContain(
      copy.figure.before.replace('{count} ', ''),
    );
    expect(strip.getByText(copy.figure.now)).toBeInTheDocument();

    await pickRange('7d');
    expect((await card()).querySelector('.kpi__value')).toHaveTextContent(/^(70|٧٠)$/);
    expect(read.mock.calls.map(([minutes]) => minutes)).toEqual([1_440, 10_080]);
  });

  it('lists only the decisions of the picked period', async () => {
    vi.spyOn(api, 'listDecisionLog').mockResolvedValue([
      decision('a', 0),
      decision('b', 5),
      decision('c', 50),
    ]);
    renderWithProviders(<DashboardModule />, { capabilities: ['all'], locale });

    const feed = within(screen.getByRole('region', { name: copy.activity.decision_log }));
    expect(await feed.findAllByRole('button')).toHaveLength(2);
    await pickRange('7d');
    expect(await feed.findAllByRole('button')).toHaveLength(3);
  });

  it('asks for the cash totals of the period', async () => {
    showView('finance_focus');
    const read = vi
      .spyOn(api, 'compute_cod_payment_collection_summary_v1')
      .mockResolvedValue({ scope: null, expected: 1, collected: 1, remitted: 0, variance: 0 });
    renderWithProviders(<DashboardModule />, { capabilities: ['all'], locale });
    await screen.findByText(copy.cod.expected);
    await pickRange('1h');
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));

    const [day, hour] = read.mock.calls.map(
      ([scope]) => Date.now() - Date.parse(String((scope as { window_start_at: string }).window_start_at)),
    );
    expect(day! / 3_600_000).toBeCloseTo(24, 1);
    expect(hour! / 3_600_000).toBeCloseTo(1, 1);
  });

  it('says when runs cannot be seen', async () => {
    showView('ops_focus');
    vi.spyOn(api, 'dashboardPeriodFigures').mockResolvedValue({
      figures: [{ key: 'shipments_created', value: 1, previous: 0 }],
      route_runs: null,
    });
    renderWithProviders(<DashboardModule />, { capabilities: ['all'], locale });
    const name = copy.widget.counters.replace('{name}', copy.counter.route_runs);
    const counts = within(screen.getByRole('region', { name }));
    expect(await counts.findByText(BASE[locale].states.denied.title)).toBeInTheDocument();
    expect(counts.queryByText(copy.widget.noRouteRuns)).not.toBeInTheDocument();
  });
});
