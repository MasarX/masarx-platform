import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/render';
import { findUntranslated } from '@/test/helpers/untranslated';
import { DispatchModule } from '@/modules/operate/dispatch';
import enDispatch from '@/lib/seed-raw/i18n/areas/en/dispatch';
import arDispatch from '@/lib/seed-raw/i18n/areas/ar/dispatch';
import * as api from '@/lib/api';
import * as ds from '@/lib/data-source';

const PHONE_QUERY = '(max-width: 720px)';

function stubViewport(phone: boolean) {
  vi.stubGlobal(
    'matchMedia',
    (query: string) =>
      ({
        matches: phone && query === PHONE_QUERY,
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        onchange: null,
        dispatchEvent: () => false,
      }) as MediaQueryList,
  );
}

function mockDispatchRunsAndStops(opts: { runs: Array<Record<string, unknown>>; stopCount?: number }) {
  const realComplete = ds.ui_list_resource_complete;
  const directoryRows = opts.runs.map((run) => ({
    id: run.id,
    run_display_id: 'RUN-EMPTY',
    stop_count: opts.stopCount ?? 0,
  }));
  return vi.spyOn(ds, 'ui_list_resource_complete').mockImplementation(async (resource, args) => {
    if (resource === 'route_runs') {
      return { rows: opts.runs, total: opts.runs.length } as Awaited<
        ReturnType<typeof ds.ui_list_resource_complete>
      >;
    }
    if (resource === 'route_stops') {
      return { rows: [], total: 0 } as Awaited<ReturnType<typeof ds.ui_list_resource_complete>>;
    }
    if (resource === 'route_run_directory') {
      return { rows: directoryRows, total: directoryRows.length } as Awaited<
        ReturnType<typeof ds.ui_list_resource_complete>
      >;
    }
    return realComplete(resource, args);
  });
}

describe.each([
  { locale: 'en' as const, dir: 'ltr', copy: enDispatch.dispatch },
  { locale: 'ar' as const, dir: 'rtl', copy: arDispatch.dispatch },
])('Dispatch zero-run and empty-run states ($locale)', ({ locale, dir, copy }) => {
  beforeEach(() => {
    window.history.pushState(null, '', '/operate/dispatch');
    localStorage.removeItem('console-v2.locale');
    vi.spyOn(api, 'resolveMobilePolicy').mockResolvedValue(null);
    vi.spyOn(ds, 'resolveMobilePolicy').mockResolvedValue(null);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    localStorage.removeItem('console-v2.locale');
    document.documentElement.style.removeProperty('--dispatch-tabs-h');
    window.history.pushState(null, '', '/operate/dispatch');
  });

  it('shows the localized Runs empty state with a Route plans link and prompts to select a run in Stops when zero runs exist', async () => {
    stubViewport(false);
    mockDispatchRunsAndStops({ runs: [] });

    renderWithProviders(<DispatchModule />, {
      locale,
      capabilities: ['routes.read', 'route_plans.read'],
    });
    expect(document.documentElement).toHaveAttribute('dir', dir);

    await waitFor(() => {
      expect(document.querySelectorAll('.pane').length).toBe(3);
    });

    const runsPane = document.querySelector('#dispatch-pane-runs-title')!.closest<HTMLElement>('.pane')!;
    const stopsPane = document.querySelector('#dispatch-pane-stops-title')!.closest<HTMLElement>('.pane')!;
    const insightPane = document
      .querySelector('#dispatch-pane-insights-title')!
      .closest<HTMLElement>('.pane')!;

    expect(within(runsPane).getByText(copy.runs.empty)).toBeInTheDocument();
    expect(within(runsPane).getByText(copy.runs.emptyHint)).toBeInTheDocument();
    const routePlansLink = within(runsPane).getByRole('link', { name: copy.runs.openRoutePlans });
    expect(routePlansLink).toHaveAttribute('href', '/operate/route-plans');

    expect(within(stopsPane).getByText(copy.stops.selectRun)).toBeInTheDocument();
    expect(within(stopsPane).queryByText(copy.stops.empty)).not.toBeInTheDocument();

    expect(within(insightPane).getByText(copy.insight.selectRun)).toBeInTheDocument();

    if (locale === 'ar') {
      expect([runsPane, stopsPane, insightPane].flatMap((pane) => findUntranslated(pane))).toEqual([]);
    }
  });

  it('omits the Route plans link in the zero-run Runs empty state when route_plans.read is absent', async () => {
    stubViewport(false);
    mockDispatchRunsAndStops({ runs: [] });

    renderWithProviders(<DispatchModule />, {
      locale,
      capabilities: ['routes.read'],
    });

    await waitFor(() => {
      expect(document.querySelectorAll('.pane').length).toBe(3);
    });

    const runsPane = document.querySelector('#dispatch-pane-runs-title')!.closest<HTMLElement>('.pane')!;
    const stopsPane = document.querySelector('#dispatch-pane-stops-title')!.closest<HTMLElement>('.pane')!;

    expect(within(runsPane).getByText(copy.runs.empty)).toBeInTheDocument();
    expect(within(runsPane).getByText(copy.runs.emptyNoAccessHint)).toBeInTheDocument();
    expect(within(runsPane).queryByRole('link', { name: copy.runs.openRoutePlans })).not.toBeInTheDocument();
    expect(within(stopsPane).getByText(copy.stops.selectRun)).toBeInTheDocument();
    expect(within(stopsPane).queryByText(copy.stops.empty)).not.toBeInTheDocument();
  });

  it('keeps the no-stops message when a run is selected and has zero stops', async () => {
    stubViewport(false);
    mockDispatchRunsAndStops({
      runs: [
        {
          id: 'run_empty_0',
          organization_id: 'org_rashed',
          driver_user_id: 'usr_dr_khalid',
          vehicle_id: 'veh_van_118',
          status: 'planned',
        },
      ],
      stopCount: 0,
    });

    renderWithProviders(<DispatchModule />, {
      locale,
      capabilities: ['routes.read', 'route_plans.read'],
    });

    await waitFor(() => {
      expect(document.querySelector('.run-row.is-active')).not.toBeNull();
    });

    const runsPane = document.querySelector('#dispatch-pane-runs-title')!.closest<HTMLElement>('.pane')!;
    const stopsPane = document.querySelector('#dispatch-pane-stops-title')!.closest<HTMLElement>('.pane')!;

    expect(within(runsPane).queryByText(copy.runs.empty)).not.toBeInTheDocument();
    expect(within(stopsPane).getByText(copy.stops.empty)).toBeInTheDocument();
    expect(within(stopsPane).queryByText(copy.stops.selectRun)).not.toBeInTheDocument();
  });

  it('shows the Runs empty state and Select-a-run Stop prompt on phone viewports when zero runs exist', async () => {
    const user = userEvent.setup();
    stubViewport(true);
    mockDispatchRunsAndStops({ runs: [] });

    renderWithProviders(<DispatchModule />, {
      locale,
      capabilities: ['routes.read', 'route_plans.read'],
    });

    await screen.findByTestId('dispatch-phone-layout');

    const runsPanel = screen.getByTestId('dispatch-phone-panel-runs');
    expect(within(runsPanel).getByText(copy.runs.empty)).toBeInTheDocument();
    expect(within(runsPanel).getByRole('link', { name: copy.runs.openRoutePlans })).toHaveAttribute(
      'href',
      '/operate/route-plans',
    );

    await user.click(screen.getByTestId('dispatch-phone-tab-stop'));
    const stopPanel = screen.getByTestId('dispatch-phone-panel-stop');
    expect(within(stopPanel).getByText(copy.stops.selectRun)).toBeInTheDocument();
    expect(within(stopPanel).queryByText(copy.stops.empty)).not.toBeInTheDocument();

    if (locale === 'ar') {
      expect([runsPanel, stopPanel].flatMap((panel) => findUntranslated(panel))).toEqual([]);
    }
  });

  it('shows the no-stops message on the phone Stop tab when a run is selected and has zero stops', async () => {
    const user = userEvent.setup();
    stubViewport(true);
    mockDispatchRunsAndStops({
      runs: [
        {
          id: 'run_empty_0',
          organization_id: 'org_rashed',
          driver_user_id: 'usr_dr_khalid',
          vehicle_id: 'veh_van_118',
          status: 'planned',
        },
      ],
      stopCount: 0,
    });

    renderWithProviders(<DispatchModule />, {
      locale,
      capabilities: ['routes.read', 'route_plans.read'],
    });

    await screen.findByTestId('dispatch-phone-layout');

    await user.click(screen.getByTestId('dispatch-phone-tab-stop'));
    const stopPanel = screen.getByTestId('dispatch-phone-panel-stop');
    expect(within(stopPanel).getByText(copy.stops.empty)).toBeInTheDocument();
    expect(within(stopPanel).queryByText(copy.stops.selectRun)).not.toBeInTheDocument();
  });
});
