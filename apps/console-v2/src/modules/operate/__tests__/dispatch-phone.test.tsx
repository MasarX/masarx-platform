import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/render';
import { DispatchModule } from '@/modules/operate/dispatch';
import { Icon } from '@/components/Icon';
import { RouteStopMap } from '@/components/RouteStopMap';
import * as api from '@/lib/api';
import * as ds from '@/lib/data-source';

const PHONE_QUERY = '(max-width: 720px)';

const mediaState = vi.hoisted(() => ({ phone: true }));

function stubPhoneViewport(phone: boolean) {
  mediaState.phone = phone;
  vi.stubGlobal(
    'matchMedia',
    (query: string) =>
      ({
        matches: mediaState.phone && query === PHONE_QUERY,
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

describe('Dispatch phone-width single-pane layout (#466)', () => {
  beforeEach(() => {
    window.history.pushState(null, '', '/operate/dispatch');
    localStorage.removeItem('console-v2.locale');
    stubPhoneViewport(true);
    vi.spyOn(api, 'resolveMobilePolicy').mockResolvedValue(null);
    vi.spyOn(ds, 'resolveMobilePolicy').mockResolvedValue(null);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    localStorage.removeItem('console-v2.locale');
    document.documentElement.style.removeProperty('--dispatch-tabs-h');
  });

  async function openRun(user: ReturnType<typeof userEvent.setup>, index = 0) {
    const runs = await screen.findByTestId('dispatch-phone-panel-runs');
    await user.click(runs.querySelectorAll<HTMLButtonElement>('.run-row__select-btn')[index]!);
    return screen.findByTestId('dispatch-phone-tab-stops');
  }

  it('starts on the run list, then shows one run at a time with its sections as tabs at <= 720px', async () => {
    const user = userEvent.setup();
    renderWithProviders(<DispatchModule />, { capabilities: ['all'], locale: 'en' });

    const phoneLayout = await screen.findByTestId('dispatch-phone-layout');
    expect(phoneLayout).toBeInTheDocument();
    expect(document.querySelector('.three-pane')).toBeNull();

    expect(
      screen.getByRole('region', { name: 'Summary figures' }).querySelectorAll('.kpi').length,
    ).toBeGreaterThan(0);
    expect(screen.getByTestId('dispatch-phone-panel-runs')).toBeInTheDocument();
    expect(screen.getByTestId('live-chip')).toBeInTheDocument();
    expect(screen.getByTestId('new-rows')).toBeInTheDocument();
    expect(screen.queryByRole('tablist')).not.toBeInTheDocument();

    const stopsTab = await openRun(user);
    expect(screen.queryByTestId('dispatch-phone-panel-runs')).not.toBeInTheDocument();
    const tablist = screen.getByRole('tablist', { name: 'Run sections' });
    expect(within(tablist).getAllByRole('tab')).toHaveLength(4);

    expect(stopsTab).toHaveAttribute('aria-selected', 'true');
    expect(stopsTab).toHaveAttribute('tabindex', '0');
    expect(screen.getByTestId('dispatch-phone-panel-stops')).not.toHaveAttribute('hidden');
    for (const key of ['map', 'limits', 'history']) {
      expect(screen.getByTestId(`dispatch-phone-tab-${key}`)).toHaveAttribute('aria-selected', 'false');
      expect(screen.getByTestId(`dispatch-phone-tab-${key}`)).toHaveAttribute('tabindex', '-1');
      expect(screen.getByTestId(`dispatch-phone-panel-${key}`)).toHaveAttribute('hidden');
    }
    expect(screen.getByTestId('live-chip')).toBeInTheDocument();

    // The next step of the run stays reachable in every section.
    await user.click(screen.getByTestId('dispatch-phone-tab-limits'));
    const bar = within(screen.getByTestId('dispatch-phone-bar'));
    expect(bar.getByTestId('departure-gate-hint')).toHaveTextContent('Check the load before departure.');
    expect(bar.getByRole('button', { name: 'Check load' })).toBeEnabled();
    expect(bar.getByRole('button', { name: 'Assign driver' })).toBeEnabled();
  });

  it('moves focus into the opened run and back to its row', async () => {
    const user = userEvent.setup();
    renderWithProviders(<DispatchModule />, { capabilities: ['all'], locale: 'en' });
    await openRun(user, 1);
    expect(screen.getByRole('heading', { level: 1 })).toHaveFocus();

    await user.click(screen.getByRole('button', { name: 'Back to runs' }));
    const rows = screen.getByTestId('dispatch-phone-panel-runs').querySelectorAll('.run-row__select-btn');
    expect(rows[1]).toHaveFocus();
  });

  it('preserves the 3-pane desktop/tablet layout above 720px', async () => {
    stubPhoneViewport(false);
    renderWithProviders(<DispatchModule />, { capabilities: ['all'], locale: 'en' });

    await waitFor(() => {
      expect(document.querySelector('.three-pane')).not.toBeNull();
    });
    expect(screen.queryByTestId('dispatch-phone-layout')).not.toBeInTheDocument();
    expect(screen.queryByRole('tablist')).not.toBeInTheDocument();
  });

  it('supports LTR keyboard navigation (ArrowRight, ArrowLeft, Home, End) with roving tabindex', async () => {
    const user = userEvent.setup();
    renderWithProviders(<DispatchModule />, { capabilities: ['all'], locale: 'en' });

    const stopsTab = await openRun(user);
    const mapTab = screen.getByTestId('dispatch-phone-tab-map');
    const historyTab = screen.getByTestId('dispatch-phone-tab-history');

    stopsTab.focus();
    await user.keyboard('{ArrowRight}');
    expect(mapTab).toHaveAttribute('aria-selected', 'true');
    expect(mapTab).toHaveAttribute('tabindex', '0');
    expect(stopsTab).toHaveAttribute('tabindex', '-1');
    expect(document.activeElement).toBe(mapTab);
    expect(screen.getByTestId('dispatch-phone-panel-map')).not.toHaveAttribute('hidden');
    expect(screen.getByTestId('dispatch-phone-panel-stops')).toHaveAttribute('hidden');

    await user.keyboard('{End}');
    expect(historyTab).toHaveAttribute('aria-selected', 'true');
    expect(document.activeElement).toBe(historyTab);
    expect(screen.getByTestId('dispatch-phone-panel-history')).not.toHaveAttribute('hidden');

    await user.keyboard('{ArrowLeft}');
    expect(screen.getByTestId('dispatch-phone-tab-limits')).toHaveAttribute('aria-selected', 'true');
    expect(document.activeElement).toBe(screen.getByTestId('dispatch-phone-tab-limits'));

    await user.keyboard('{Home}');
    expect(stopsTab).toHaveAttribute('aria-selected', 'true');
    expect(document.activeElement).toBe(stopsTab);
  });

  it('reverses ArrowLeft and ArrowRight in Arabic RTL mode', async () => {
    const user = userEvent.setup();
    renderWithProviders(<DispatchModule />, { capabilities: ['all'], locale: 'ar' });

    const stopsTab = await openRun(user);
    const mapTab = screen.getByTestId('dispatch-phone-tab-map');
    const limitsTab = screen.getByTestId('dispatch-phone-tab-limits');
    const historyTab = screen.getByTestId('dispatch-phone-tab-history');

    expect(document.documentElement.dir).toBe('rtl');

    stopsTab.focus();
    // In RTL, ArrowLeft advances toward the inline-end (Stops -> Map).
    await user.keyboard('{ArrowLeft}');
    expect(mapTab).toHaveAttribute('aria-selected', 'true');
    expect(document.activeElement).toBe(mapTab);

    await user.keyboard('{ArrowLeft}');
    expect(limitsTab).toHaveAttribute('aria-selected', 'true');
    expect(document.activeElement).toBe(limitsTab);

    // ArrowRight moves back toward inline-start (Limits -> Map).
    await user.keyboard('{ArrowRight}');
    expect(mapTab).toHaveAttribute('aria-selected', 'true');
    expect(document.activeElement).toBe(mapTab);

    await user.keyboard('{Home}');
    expect(stopsTab).toHaveAttribute('aria-selected', 'true');
    await user.keyboard('{End}');
    expect(historyTab).toHaveAttribute('aria-selected', 'true');
  });

  it('clears the open stop and the selection on run switch, and always opens on Stops', async () => {
    const user = userEvent.setup();
    renderWithProviders(<DispatchModule />, { capabilities: ['all'], locale: 'en' });

    await openRun(user);
    const rowOf = (index: number) =>
      screen.getByTestId('dispatch-phone-all-stops').querySelectorAll<HTMLElement>('.phone-stop__row')[
        index
      ]!;
    await user.click(rowOf(1));
    expect(rowOf(1)).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByTestId('dispatch-phone-stop-card')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Select stops' }));
    await user.click(screen.getByRole('checkbox', { name: 'Select stop 1' }));
    expect(screen.getByRole('checkbox', { name: 'Select stop 1' })).toBeChecked();
    expect(screen.getByText('1 selected')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Move 1 stop' })).toBeInTheDocument();

    await user.click(screen.getByTestId('dispatch-phone-tab-map'));
    await user.click(screen.getByRole('button', { name: 'Back to runs' }));
    await openRun(user, 1);

    expect(screen.getByTestId('dispatch-phone-tab-stops')).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByTestId('dispatch-phone-stop-card')).not.toBeInTheDocument();
    expect(screen.queryByText('1 selected')).not.toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: 'Select stop 1' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Move 1 stop' })).not.toBeInTheDocument();
  });

  it('opens the tapped stop on the Stops tab when selecting a pin on the Map pane', async () => {
    const user = userEvent.setup();
    const realComplete = ds.ui_list_resource_complete;
    const realGet = ds.ui_get_resource_v1;
    const shipments: Record<string, Record<string, unknown>> = {
      shp_m1: {
        id: 'shp_m1',
        tracking_number: 'MX-MAP-001',
        destination_address_id: 'addr_m1',
        cod_amount: 100,
      },
      shp_m2: {
        id: 'shp_m2',
        tracking_number: 'MX-MAP-002',
        destination_address_id: 'addr_m2',
        cod_amount: 250,
      },
    };
    vi.spyOn(ds, 'ui_get_resource_v1').mockImplementation(async (resource, id) =>
      resource === 'shipments' && shipments[id]
        ? shipments[id]
        : realGet<Record<string, unknown>>(resource, id),
    );
    const listSpy = vi.spyOn(ds, 'ui_list_resource_complete').mockImplementation(async (resource, opts) => {
      if (resource === 'route_runs') {
        return {
          rows: [
            {
              id: 'run_map_1',
              organization_id: 'org_rashed',
              driver_user_id: 'usr_dr_khalid',
              vehicle_id: 'veh_van_118',
              status: 'in_progress',
            },
          ],
          total: 1,
        } as Awaited<ReturnType<typeof ds.ui_list_resource_complete>>;
      }
      if (resource === 'route_stops') {
        return {
          rows: [
            {
              id: 'stop_m1',
              route_run_id: 'run_map_1',
              organization_id: 'org_rashed',
              shipment_id: 'shp_m1',
              sequence_order: 1,
              stop_kind: 'delivery',
            },
            {
              id: 'stop_m2',
              route_run_id: 'run_map_1',
              organization_id: 'org_rashed',
              shipment_id: 'shp_m2',
              sequence_order: 2,
              stop_kind: 'delivery',
            },
          ],
          total: 2,
        } as Awaited<ReturnType<typeof ds.ui_list_resource_complete>>;
      }
      if (resource === 'geocodes') {
        const addressId = (opts?.filter as Record<string, unknown> | undefined)?.address_id;
        if (addressId === 'addr_m1') {
          return {
            rows: [
              {
                id: 'geo_m1',
                address_id: 'addr_m1',
                latitude: 24.7136,
                longitude: 46.6753,
                confidence_score: 0.95,
              },
            ],
            total: 1,
          } as Awaited<ReturnType<typeof ds.ui_list_resource_complete>>;
        }
        if (addressId === 'addr_m2') {
          return {
            rows: [
              {
                id: 'geo_m2',
                address_id: 'addr_m2',
                latitude: 24.745,
                longitude: 46.712,
                confidence_score: 0.92,
              },
            ],
            total: 1,
          } as Awaited<ReturnType<typeof ds.ui_list_resource_complete>>;
        }
        return { rows: [], total: 0 } as Awaited<ReturnType<typeof ds.ui_list_resource_complete>>;
      }
      return realComplete(resource, opts);
    });

    renderWithProviders(<DispatchModule />, { capabilities: ['all'], locale: 'en' });
    expect(await openRun(user)).toHaveTextContent('2');

    await user.click(screen.getByTestId('dispatch-phone-tab-map'));
    const pin2 = await screen.findByRole('button', { name: /#2 MX-MAP-002/ });
    await user.click(pin2);

    // The page reads only the selected run's shipments, never the whole shipment list.
    expect(
      listSpy.mock.calls.filter(([resource, opts]) => resource === 'shipments' && !opts?.filter),
    ).toEqual([]);

    expect(screen.getByTestId('dispatch-phone-tab-stops')).toHaveAttribute('aria-selected', 'true');
    const opened = screen
      .getByTestId('dispatch-phone-all-stops')
      .querySelectorAll('.phone-stop__row[aria-expanded="true"]');
    expect(opened).toHaveLength(1);
    expect(opened[0]!.querySelector('.phone-stop__seq')).toHaveTextContent('2');
    expect(
      within(screen.getByTestId('dispatch-phone-stop-card')).getByText('MX-MAP-002'),
    ).toBeInTheDocument();
  });

  it('moves selected stops, and says so when no run can take them', async () => {
    const user = userEvent.setup();
    const realComplete = ds.ui_list_resource_complete;
    let onlyOneRun = false;

    vi.spyOn(ds, 'ui_list_resource_complete').mockImplementation(async (resource, opts) => {
      if (onlyOneRun && resource === 'route_runs') {
        return {
          rows: [
            {
              id: 'run_solo',
              organization_id: 'org_rashed',
              driver_user_id: 'usr_dr_khalid',
              vehicle_id: 'veh_van_118',
              status: 'in_progress',
            },
          ],
          total: 1,
        } as Awaited<ReturnType<typeof ds.ui_list_resource_complete>>;
      }
      if (onlyOneRun && resource === 'route_stops') {
        return {
          rows: [
            {
              id: 'rs_solo_1',
              route_run_id: 'run_solo',
              organization_id: 'org_rashed',
              shipment_id: 'shp_9381201',
              sequence_order: 1,
              stop_kind: 'delivery',
            },
            {
              id: 'rs_solo_2',
              route_run_id: 'run_solo',
              organization_id: 'org_rashed',
              shipment_id: 'shp_9381202',
              sequence_order: 2,
              stop_kind: 'delivery',
            },
          ],
          total: 2,
        } as Awaited<ReturnType<typeof ds.ui_list_resource_complete>>;
      }
      return realComplete(resource, opts);
    });

    const reassignSpy = vi.spyOn(ds, 'ui_execute_route_stop_reassign_v1').mockResolvedValue({
      ok: true,
      count: 1,
      items: [{ target_route_run_id: 'run_2842' }],
      assignment_status: 'reassigned',
    } as never);

    const view = renderWithProviders(<DispatchModule />, { capabilities: ['all'], locale: 'en' });
    await openRun(user);
    await user.click(screen.getByRole('button', { name: 'Select stops' }));
    await user.click(screen.getByRole('checkbox', { name: 'Select stop 1' }));

    const moveBtn = screen.getByRole('button', { name: 'Move 1 stop' });
    expect(moveBtn).not.toBeDisabled();
    await user.click(moveBtn);
    const panel = within(screen.getByTestId('dispatch-move-panel'));
    expect(panel.getByRole('searchbox', { name: 'Find a run' })).toHaveFocus();
    await user.click(panel.getByRole('button', { name: 'Move 1 stop' }));

    await waitFor(() => expect(reassignSpy).toHaveBeenCalledTimes(1));
    view.unmount();

    // Now render with only one run so no run can take the stop.
    onlyOneRun = true;
    renderWithProviders(<DispatchModule />, { capabilities: ['all'], locale: 'en' });
    await openRun(user);
    await user.click(screen.getByRole('button', { name: 'Select stops' }));
    await user.click(screen.getByRole('checkbox', { name: 'Select stop 1' }));
    await user.click(screen.getByRole('button', { name: 'Move 1 stop' }));

    const soloPanel = within(screen.getByTestId('dispatch-move-panel'));
    expect(soloPanel.getByText('No run can take these stops')).toBeInTheDocument();
    expect(soloPanel.queryByRole('radio')).not.toBeInTheDocument();
    expect(soloPanel.getByRole('button', { name: 'Move 1 stop' })).toBeDisabled();
  });

  it('keeps the scan bar and run details reachable on a run with no stops, and offers Back to runs', async () => {
    const user = userEvent.setup();
    const realComplete = ds.ui_list_resource_complete;
    vi.spyOn(ds, 'ui_list_resource_complete').mockImplementation(async (resource, opts) => {
      if (resource === 'route_runs') {
        return {
          rows: [
            {
              id: 'run_empty_0',
              organization_id: 'org_rashed',
              driver_user_id: 'usr_dr_khalid',
              vehicle_id: 'veh_van_118',
              status: 'planned',
            },
          ],
          total: 1,
        } as Awaited<ReturnType<typeof ds.ui_list_resource_complete>>;
      }
      if (resource === 'route_stops') {
        return { rows: [], total: 0 } as Awaited<ReturnType<typeof ds.ui_list_resource_complete>>;
      }
      if (resource === 'route_run_directory') {
        return {
          rows: [{ id: 'run_empty_0', run_display_id: 'RUN-EMPTY', stop_count: 0 }],
          total: 1,
        } as Awaited<ReturnType<typeof ds.ui_list_resource_complete>>;
      }
      return realComplete(resource, opts);
    });

    renderWithProviders(<DispatchModule />, { capabilities: ['all'], locale: 'en' });
    expect(await openRun(user)).toHaveTextContent('0');
    const stopsPanel = within(screen.getByTestId('dispatch-phone-panel-stops'));
    expect(stopsPanel.getByText('No stops on this run.')).toBeInTheDocument();
    expect(stopsPanel.getByTestId('ops-scanner-panel')).toBeInTheDocument();
    expect(
      within(screen.getByTestId('dispatch-phone-panel-limits')).getByTestId('dispatch-limits'),
    ).toBeInTheDocument();
    expect(screen.getByTestId('dispatch-phone-tab-map')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Back to runs' }));
    expect(screen.getByTestId('dispatch-phone-panel-runs')).toBeInTheDocument();
    expect(screen.queryByRole('tablist')).not.toBeInTheDocument();
  });

  it('threads selectedId and onSelect through RouteStopMap and applies RTL mirror class on directional Icons', async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    const { container } = renderWithProviders(
      <>
        <RouteStopMap
          stops={[{ id: 'rs_1', shipment_id: 'shp_1', sequence_order: 1 }]}
          shipments={[{ id: 'shp_1', tracking_number: 'MX-1', destination_address_id: 'addr_1' }]}
          geocodes={[{ address_id: 'addr_1', latitude: 24.7136, longitude: 46.6753, confidence_score: 0.9 }]}
          selectedId="rs_1"
          onSelect={onSelect}
        />
        <Icon name="chevR" />
        <Icon name="chevL" />
        <Icon name="arrowR" />
        <Icon name="arrowL" />
        <Icon name="right" />
        <Icon name="check" />
      </>,
      { capabilities: ['all'], locale: 'en' },
    );

    const marker = screen.getByRole('button', { name: /#1 MX-1/ });
    expect(marker).toHaveClass('is-selected');
    await user.click(marker);
    expect(onSelect).toHaveBeenCalledWith('rs_1');

    const mirroredSvgs = container.querySelectorAll('svg.icon--rtl-mirror');
    expect(mirroredSvgs).toHaveLength(5);
  });
});
