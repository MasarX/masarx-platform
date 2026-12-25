// Console V2 Home widgets (#2573): an empty read says so, a failed read shows an error with Retry
// instead of a blank box, and decision rows open the decision log from the keyboard, in English and Arabic.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import * as api from '@/lib/api';
import { DashboardModule } from '@/modules/dashboard';
import { renderWithProviders } from '@/test/render';
import { en } from '@/lib/seed-raw/i18n/en';
import { ar } from '@/lib/seed-raw/i18n/ar';
import enDashboard from '@/lib/seed-raw/i18n/areas/en/dashboard';
import arDashboard from '@/lib/seed-raw/i18n/areas/ar/dashboard';

const navigate = vi.hoisted(() => vi.fn());
vi.mock('@/lib/useConsoleNavigator', () => ({ useConsoleNavigator: () => navigate }));

const COPY = {
  en: { base: en, dashboard: enDashboard.dashboard, dir: 'ltr' },
  ar: { base: ar, dashboard: arDashboard.dashboard, dir: 'rtl' },
} as const;
type Locale = keyof typeof COPY;

const DECISION = {
  id: 'decision-fixture-1',
  timestamp: '2026-04-12T09:30:00.000Z',
  decision_category: 'route_assignment',
  resource_type: 'route_run',
  resolved_from: 'tenant',
};
const FIGURES = { figures: [{ key: 'runs_completed', value: 7, previous: 5 }], route_runs: null };

function widget(locale: Locale, title: 'kpi' | 'decisions' | 'commands') {
  const copy = COPY[locale].dashboard;
  const name =
    title === 'kpi'
      ? copy.widget.kpi
      : title === 'commands'
        ? copy.widget.commands
        : copy.activity.decision_log;
  return within(screen.getByRole('region', { name }));
}

afterEach(() => {
  vi.restoreAllMocks();
  navigate.mockReset();
  localStorage.clear();
});

describe.each(['en', 'ar'] as const)('Console V2 Home widget states (%s)', (locale) => {
  const { base, dashboard, dir } = COPY[locale];

  it('says when the KPI, decision and command widgets have nothing to show', async () => {
    vi.spyOn(api, 'dashboardPeriodFigures').mockResolvedValue({ figures: [], route_runs: null });
    vi.spyOn(api, 'listDecisionLog').mockResolvedValue([]);
    vi.spyOn(api, 'getCommandRegistry').mockReturnValue([]);

    renderWithProviders(<DashboardModule />, { capabilities: ['all'], locale });

    expect(await widget(locale, 'kpi').findByText(dashboard.widget.noKpis)).toBeInTheDocument();
    expect(await widget(locale, 'decisions').findByText(dashboard.widget.noDecisions)).toBeInTheDocument();
    expect(widget(locale, 'commands').getByText(dashboard.widget.noCommands)).toBeInTheDocument();
    expect(widget(locale, 'kpi').getByRole('heading', { name: base.states.empty.title })).toBeInTheDocument();
    expect(document.documentElement.dir).toBe(dir);
  });

  it('shows a failed KPI or decision read as an error with Retry, and Retry loads it', async () => {
    const user = userEvent.setup();
    const kpis = vi
      .spyOn(api, 'dashboardPeriodFigures')
      .mockRejectedValueOnce(new Error('Synthetic KPI read failure'))
      .mockResolvedValue(FIGURES);
    const decisions = vi
      .spyOn(api, 'listDecisionLog')
      .mockRejectedValueOnce(new Error('Synthetic decision read failure'))
      .mockResolvedValue([DECISION]);

    renderWithProviders(<DashboardModule />, { capabilities: ['all'], locale });

    for (const name of ['kpi', 'decisions'] as const) {
      const alert = await widget(locale, name).findByRole('alert');
      expect(alert).toHaveTextContent(base.states.error.title);
      expect(alert).toHaveTextContent(base.states.deferredLoadErrorHint);
      expect(alert).not.toHaveTextContent(/Synthetic/);
    }
    expect(widget(locale, 'kpi').queryByText(dashboard.figure.runs_completed)).not.toBeInTheDocument();

    await user.click(widget(locale, 'kpi').getByRole('button', { name: base.common.retry }));
    expect(await widget(locale, 'kpi').findByText(dashboard.figure.runs_completed)).toBeInTheDocument();
    expect(kpis).toHaveBeenCalledTimes(2);

    await user.click(widget(locale, 'decisions').getByRole('button', { name: base.common.retry }));
    expect(await widget(locale, 'decisions').findByRole('button')).toHaveClass('activity-row');
    expect(decisions).toHaveBeenCalledTimes(2);
    expect(widget(locale, 'decisions').queryByRole('alert')).not.toBeInTheDocument();
  });

  it('opens the decision log from a decision row with Enter and Space', async () => {
    const user = userEvent.setup();
    vi.spyOn(api, 'listDecisionLog').mockResolvedValue([DECISION]);

    const { container } = renderWithProviders(<DashboardModule />, { capabilities: ['all'], locale });

    const row = await widget(locale, 'decisions').findByRole('button');
    expect(row).toHaveAttribute('type', 'button');
    expect(container.querySelector('div.activity-row')).toBeNull();

    row.focus();
    expect(row).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(navigate).toHaveBeenLastCalledWith('/insights/decisions');
    await user.keyboard(' ');
    expect(navigate).toHaveBeenCalledTimes(2);
  });

  it('shows the permission state, not a blank box, when the role cannot read decisions', async () => {
    const decisions = vi.spyOn(api, 'listDecisionLog');

    renderWithProviders(<DashboardModule />, { capabilities: ['console_metadata.read'], locale });

    expect(
      await widget(locale, 'decisions').findByRole('heading', { name: base.states.denied.title }),
    ).toBeInTheDocument();
    expect(decisions).not.toHaveBeenCalled();
  });
});
