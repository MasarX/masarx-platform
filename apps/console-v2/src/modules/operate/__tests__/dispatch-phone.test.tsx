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

  it('renders collapsed KPI disclosure and single-pane Runs/Map/Stop tablist at <= 720px', async () => {
    renderWithProviders(<DispatchModule />, { capabilities: ['all'], locale: 'en' });

    const phoneLayout = await screen.findByTestId('dispatch-phone-layout');
    expect(phoneLayout).toBeInTheDocument();
    expect(document.querySelector('.three-pane')).toBeNull();

    const kpiDisclosure = screen.getByTestId('dispatch-kpi-disclosure');
    expect(kpiDisclosure.tagName).toBe('DETAILS');
    expect(kpiDisclosure).not.toHaveAttribute('open');

    const tablist = screen.getByRole('tablist', { name: 'Dispatch panes' });
    const tabs = within(tablist).getAllByRole('tab');
    expect(tabs).toHaveLength(3);

    const runsTab = screen.getByTestId('dispatch-phone-tab-runs');
    const mapTab = screen.getByTestId('dispatch-phone-tab-map');
    const stopTab = screen.getByTestId('dispatch-phone-tab-stop');

    expect(runsTab).toHaveAttribute('aria-selected', 'true');
    expect(runsTab).toHaveAttribute('tabindex', '0');
    expect(mapTab).toHaveAttribute('aria-selected', 'false');
    expect(mapTab).toHaveAttribute('tabindex', '-1');
    expect(stopTab).toHaveAttribute('aria-selected', 'false');
    expect(stopTab).toHaveAttribute('tabindex', '-1');

    expect(screen.getByTestId('dispatch-phone-panel-runs')).not.toHaveAttribute('hidden');
    expect(screen.getByTestId('dispatch-phone-panel-map')).toHaveAttribute('hidden');
    expect(screen.getByTestId('dispatch-phone-panel-stop')).toHaveAttribute('hidden');
    expect(screen.getByTestId('live-chip')).toBeInTheDocument();
    expect(screen.getByTestId('new-rows')).toBeInTheDocument();
  });

  it('preserves the 3-pane desktop/tablet layout above 720px', async () => {
    stubPhoneViewport(false);
    renderWithProviders(<DispatchModule />, { capabilities: ['all'], locale: 'en' });

    await waitFor(() => {
      expect(document.querySelector('.three-pane')).not.toBeNull();
    });
    expect(screen.queryByTestId('dispatch-phone-layout')).not.toBeInTheDocument();
    expect(screen.queryByTestId('dispatch-kpi-disclosure')).not.toBeInTheDocument();
    expect(screen.queryByRole('tablist', { name: 'Dispatch panes' })).not.toBeInTheDocument();
  });

  it('supports LTR keyboard navigation (ArrowRight, ArrowLeft, Home, End) with roving tabindex', async () => {
    const user = userEvent.setup();
    renderWithProviders(<DispatchModule />, { capabilities: ['all'], locale: 'en' });

    const runsTab = await screen.findByTestId('dispatch-phone-tab-runs');
    const mapTab = screen.getByTestId('dispatch-phone-tab-map');
    const stopTab = screen.getByTestId('dispatch-phone-tab-stop');

    runsTab.focus();
    await user.keyboard('{ArrowRight}');
    expect(mapTab).toHaveAttribute('aria-selected', 'true');
    expect(mapTab).toHaveAttribute('tabindex', '0');
    expect(document.activeElement).toBe(mapTab);
    expect(screen.getByTestId('dispatch-phone-panel-map')).not.toHaveAttribute('hidden');
    expect(screen.getByTestId('dispatch-phone-panel-runs')).toHaveAttribute('hidden');

    await user.keyboard('{End}');
    expect(stopTab).toHaveAttribute('aria-selected', 'true');
    expect(document.activeElement).toBe(stopTab);
    expect(screen.getByTestId('dispatch-phone-panel-stop')).not.toHaveAttribute('hidden');

    await user.keyboard('{ArrowLeft}');
    expect(mapTab).toHaveAttribute('aria-selected', 'true');
    expect(document.activeElement).toBe(mapTab);

    await user.keyboard('{Home}');
    expect(runsTab).toHaveAttribute('aria-selected', 'true');
    expect(document.activeElement).toBe(runsTab);
  });

  it('reverses ArrowLeft and ArrowRight in Arabic RTL mode', async () => {
    const user = userEvent.setup();
    renderWithProviders(<DispatchModule />, { capabilities: ['all'], locale: 'ar' });

    const runsTab = await screen.findByTestId('dispatch-phone-tab-runs');
    const mapTab = screen.getByTestId('dispatch-phone-tab-map');
    const stopTab = screen.getByTestId('dispatch-phone-tab-stop');

    expect(document.documentElement.dir).toBe('rtl');

    runsTab.focus();
    // In RTL, ArrowLeft advances toward the inline-end (Runs -> Map).
    await user.keyboard('{ArrowLeft}');
    expect(mapTab).toHaveAttribute('aria-selected', 'true');
    expect(document.activeElement).toBe(mapTab);

    await user.keyboard('{ArrowLeft}');
    expect(stopTab).toHaveAttribute('aria-selected', 'true');
    expect(document.activeElement).toBe(stopTab);

    // ArrowRight moves back toward inline-start (Stop -> Map).
    await user.keyboard('{ArrowRight}');
    expect(mapTab).toHaveAttribute('aria-selected', 'true');
    expect(document.activeElement).toBe(mapTab);

    await user.keyboard('{Home}');
    expect(runsTab).toHaveAttribute('aria-selected', 'true');
    await user.keyboard('{End}');
    expect(stopTab).toHaveAttribute('aria-selected', 'true');
  });

  it('resets activeStopId and selectedStops on run switch, and switches to Stop or Map', async () => {
    const user = userEvent.setup();
    renderWithProviders(<DispatchModule />, { capabilities: ['all'], locale: 'en' });

    await screen.findByTestId('dispatch-phone-layout');

    // Open Stop pane, step to stop #2, and check stop #1 in All stops in run.
    await user.click(screen.getByTestId('dispatch-phone-tab-stop'));
    await user.click(screen.getByRole('button', { name: 'Next stop' }));
    expect(screen.getByTestId('dispatch-phone-tab-stop')).toHaveTextContent('#2');

    const allStops = screen.getByTestId('dispatch-phone-all-stops');
    await user.click(allStops.querySelector('summary') as HTMLElement);
    const firstCheckbox = within(allStops).getByRole('checkbox', { name: 'Select stop 1' });
    await user.click(firstCheckbox);
    expect(firstCheckbox).toBeChecked();
    expect(within(allStops).getByText('1 selected')).toBeInTheDocument();

    // Return to Runs and select the second run row.
    await user.click(screen.getByTestId('dispatch-phone-tab-runs'));
    const runsPanel = screen.getByTestId('dispatch-phone-panel-runs');
    const runSelectButtons = runsPanel.querySelectorAll<HTMLButtonElement>('.run-row__select-btn');
    expect(runSelectButtons.length).toBeGreaterThanOrEqual(2);

    await user.click(runSelectButtons[1]!);

    // Switched to Stop pane, reset activeStop to #1, cleared selectedStops.
    expect(screen.getByTestId('dispatch-phone-tab-stop')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByTestId('dispatch-phone-tab-stop')).toHaveTextContent('#1');
    expect(screen.queryByText('1 selected')).not.toBeInTheDocument();

    // Explicit Map jump button on a run row switches directly to the Map pane.
    await user.click(screen.getByTestId('dispatch-phone-tab-runs'));
    const firstRunMapBtn = within(runsPanel).getAllByRole('button', { name: /^Map$/ })[0]!;
    await user.click(firstRunMapBtn);
    expect(screen.getByTestId('dispatch-phone-tab-map')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByTestId('dispatch-phone-panel-map')).not.toHaveAttribute('hidden');
  });

  it('opens the tapped stop on the Stop pane when selecting a pin on the Map pane', async () => {
    const user = userEvent.setup();
    const realComplete = ds.ui_list_resource_complete;
    vi.spyOn(ds, 'ui_list_resource_complete').mockImplementation(async (resource, opts) => {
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
      if (resource === 'shipments') {
        return {
          rows: [
            {
              id: 'shp_m1',
              tracking_number: 'MX-MAP-001',
              destination_address_id: 'addr_m1',
              cod_amount: 100,
            },
            {
              id: 'shp_m2',
              tracking_number: 'MX-MAP-002',
              destination_address_id: 'addr_m2',
              cod_amount: 250,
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
    await screen.findByTestId('dispatch-phone-layout');

    await waitFor(() => {
      expect(screen.getByTestId('dispatch-phone-tab-map')).toHaveTextContent('2');
    });

    await user.click(screen.getByTestId('dispatch-phone-tab-map'));
    const pin2 = await screen.findByRole('button', { name: /#2 MX-MAP-002/ });
    await user.click(pin2);

    expect(screen.getByTestId('dispatch-phone-tab-stop')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByTestId('dispatch-phone-tab-stop')).toHaveTextContent('#2');
    expect(
      within(screen.getByTestId('dispatch-phone-stop-card')).getByText('MX-MAP-002'),
    ).toBeInTheDocument();
  });

  it('supports bulk multi-select reassignment and shows disabled No eligible owner when none exist', async () => {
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
    await screen.findByTestId('dispatch-phone-layout');

    await user.click(screen.getByTestId('dispatch-phone-tab-stop'));
    const allStops = screen.getByTestId('dispatch-phone-all-stops');
    await user.click(allStops.querySelector('summary') as HTMLElement);
    await user.click(within(allStops).getByRole('checkbox', { name: 'Select stop 1' }));

    const moveBtn = await screen.findByTestId('dispatch-phone-bulk-move-selected');
    expect(moveBtn).not.toBeDisabled();
    await user.click(moveBtn);

    await waitFor(() => expect(reassignSpy).toHaveBeenCalledTimes(1));
    view.unmount();

    // Now render with only one run so bulkReassignTargetRuns is empty.
    onlyOneRun = true;
    renderWithProviders(<DispatchModule />, { capabilities: ['all'], locale: 'en' });
    await screen.findByTestId('dispatch-phone-layout');

    await user.click(screen.getByTestId('dispatch-phone-tab-stop'));
    const soloAllStops = screen.getByTestId('dispatch-phone-all-stops');
    await user.click(soloAllStops.querySelector('summary') as HTMLElement);
    await user.click(within(soloAllStops).getByRole('checkbox', { name: 'Select stop 1' }));

    const ownerSelect = await screen.findByTestId('dispatch-phone-bulk-target-owner');
    expect(ownerSelect).toBeDisabled();
    expect(within(ownerSelect).getByText('No eligible owner')).toBeInTheDocument();
    expect(screen.getByTestId('dispatch-phone-bulk-move-selected')).toBeDisabled();
  });

  it('keeps Route scanner and Insight rail accessible in empty Stop state and offers Back to Runs', async () => {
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
    await screen.findByTestId('dispatch-phone-layout');

    const stopTab = screen.getByTestId('dispatch-phone-tab-stop');
    expect(stopTab).toHaveTextContent('—');

    await user.click(stopTab);
    const stopPanel = screen.getByTestId('dispatch-phone-panel-stop');
    expect(within(stopPanel).getByText('No stop selected')).toBeInTheDocument();
    expect(within(stopPanel).getByTestId('dispatch-phone-scanner')).toBeInTheDocument();
    expect(within(stopPanel).getByTestId('dispatch-phone-insights')).toBeInTheDocument();
    expect(within(stopPanel).getByRole('button', { name: 'Open Map' })).toBeInTheDocument();

    await user.click(within(stopPanel).getByRole('button', { name: 'Back to Runs' }));
    expect(screen.getByTestId('dispatch-phone-tab-runs')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByTestId('dispatch-phone-panel-runs')).not.toHaveAttribute('hidden');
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
