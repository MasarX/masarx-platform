// tracking-map.test.tsx - covers CLAIM-B Tracking Map hardening.
//
// Targets:
//   1. Module mounts with the page header + map canvas.
//   2. Pins, legend and list show the same shipments: joined by address, by status, really in view.
//   3. Map settings panel renders the LadderViz, scope pill and settings.
//   4. A row or a pin opens the shipment panel; the decision log is one step further.
//   5. Reset view restores the initial viewport.

import { afterEach, describe, it, expect, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/render';
import { TrackingMapModule } from '@/modules/operate/tracking-map';
import * as apiMod from '@/lib/api';

describe('TrackingMapModule', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('mounts with the page header and renders the map canvas', async () => {
    renderWithProviders(<TrackingMapModule />, { capabilities: ['all'] });
    expect(screen.getByRole('heading', { level: 1 })).toBeInTheDocument();
    await waitFor(() => {
      expect(document.querySelector('.map-canvas')).not.toBeNull();
    });
    expect(document.body.textContent).toMatch(/Groups of \d+ or more pins within \d+px show as one circle\. Click it to zoom in\./);
    await waitFor(() => {
      expect(document.body.textContent).toMatch(/Riyadh - Return/);
    });
    expect(document.body.textContent).not.toMatch(/Â|Ã|â|grid_px|min_count|same_day|\brto\b|no lat\/lng/i);
    expect(screen.getByRole('link', { name: '\u00a9 OpenStreetMap contributors' })).toHaveAttribute(
      'href',
      'https://www.openstreetmap.org/copyright',
    );
    expect(document.querySelector('.maplibre-backdrop')).toHaveAttribute('data-policy-status', 'approved');
    expect(document.querySelector('image[href^="/map-tiles/openstreetmap/"]')).not.toBeNull();
  });

  it('renders hub markers from branch lat/lng projections without missing-location after setup', async () => {
    const realList = apiMod.ui_list_resource_v1;
    vi.spyOn(apiMod, 'ui_list_resource_v1').mockImplementation(async (resource, opts) => {
      if (resource === 'hubs') {
        return {
          rows: [
            {
              id: 'hub_ruh_n',
              organization_id: 'org_rashed',
              code: 'RUH-N',
              name: 'Riyadh North',
              city: 'Riyadh',
              cutoff_time: '07:00',
              lat: 24.7136,
              lng: '46.6753',
            },
          ],
          total: 1,
          page: 0,
          page_size: 100,
        };
      }
      if (
        resource === 'shipments' ||
        resource === 'geocodes' ||
        resource === 'shipment_directory' ||
        resource === 'canonical_districts'
      ) {
        return { rows: [], total: 0, page: 0, page_size: 100 };
      }
      return realList(resource, opts);
    });

    renderWithProviders(<TrackingMapModule />, { capabilities: ['all'] });

    expect(await screen.findByText('Riyadh North')).toBeInTheDocument();
    expect(screen.queryByTestId('hub-missing-location')).not.toBeInTheDocument();
  });

  it('renders missing hub coordinates as operator-safe labels', async () => {
    const realList = apiMod.ui_list_resource_v1;
    vi.spyOn(apiMod, 'ui_list_resource_v1').mockImplementation(async (resource, opts) => {
      if (resource === 'hubs') {
        return {
          rows: [
            {
              id: 'hub_pending_coordinates',
              organization_id: 'org_rashed',
              code: 'RUH-PENDING',
              name: 'Riyadh Pending Hub',
              city: 'Riyadh',
              cutoff_time: '07:00',
            },
          ],
          total: 1,
          page: 0,
          page_size: 100,
        };
      }
      if (
        resource === 'shipments' ||
        resource === 'geocodes' ||
        resource === 'shipment_directory' ||
        resource === 'canonical_districts'
      ) {
        return { rows: [], total: 0, page: 0, page_size: 100 };
      }
      return realList(resource, opts);
    });

    renderWithProviders(<TrackingMapModule />, { capabilities: ['all'] });

    expect(await screen.findByText('Missing location')).toBeInTheDocument();
    expect(screen.getByText('Riyadh Pending Hub - location unavailable')).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/Â|Ã|â|lat\/lng/i);
  });

  it('sanitizes mojibake map attribution labels without weakening policy validation', async () => {
    const realResolve = apiMod.resolveSettings;
    vi.spyOn(apiMod, 'resolveSettings').mockImplementation(async (category, scope) => {
      const resolved = await realResolve(category, scope);
      if (category !== 'map_policy') return resolved;
      return {
        ...resolved,
        value: {
          ...(resolved?.value ?? {}),
          tile_provider: {
            ...((resolved?.value as { tile_provider?: Record<string, unknown> } | undefined)?.tile_provider ?? {}),
            attribution_label: 'Â© OpenStreetMap contributors',
            attribution_url: 'https://www.openstreetmap.org/copyright',
          },
        },
      } as never;
    });

    renderWithProviders(<TrackingMapModule />, { capabilities: ['all'] });

    await waitFor(() => {
      expect(document.querySelector('.map-canvas')).not.toBeNull();
    });
    expect(screen.getByRole('link', { name: '\u00a9 OpenStreetMap contributors' })).toHaveAttribute(
      'href',
      'https://www.openstreetmap.org/copyright',
    );
    expect(document.querySelector('.maplibre-backdrop')).toHaveAttribute('data-policy-status', 'approved');
    expect(document.body.textContent).not.toMatch(/Â©|Ã|â/);
  });

  it('tenant-scopes shipment, geocode, hub, directory reads and map policy resolution', async () => {
    const listSpy = vi.spyOn(apiMod, 'ui_list_resource_v1');
    const settingsSpy = vi.spyOn(apiMod, 'resolveSettings');

    renderWithProviders(<TrackingMapModule />, {
      identity: {
        capabilities: ['all'],
        user: {
          access_scope_type: 'tenant',
          organization_id: 'org_rashed',
        },
        scope: {
          tenant: { id: 'org_rashed', label: 'Rashed Express', rank: 2 },
        },
      },
    });

    await waitFor(() => {
      expect(document.querySelector('.map-canvas')).not.toBeNull();
    });
    await waitFor(() => {
      for (const resource of ['shipments', 'geocodes', 'hubs', 'shipment_directory']) {
        expect(
          listSpy.mock.calls.some(([key, opts]) => {
            const filter = (opts as { filter?: Record<string, unknown> } | undefined)?.filter;
            return key === resource && filter?.organization_id === 'org_rashed';
          }),
        ).toBe(true);
      }
      expect(
        settingsSpy.mock.calls.some(([category, scope]) => {
          const scoped = scope as { organization_id?: string } | undefined;
          return category === 'map_policy' && scoped?.organization_id === 'org_rashed';
        }),
      ).toBe(true);
    });
  });

  it('renders hub markers from canonical coordinate objects', async () => {
    const realList = apiMod.ui_list_resource_v1;
    vi.spyOn(apiMod, 'ui_list_resource_v1').mockImplementation(async (resource, opts) => {
      if (resource === 'hubs') {
        return {
          rows: [
            {
              id: 'hub_nested_coordinates',
              organization_id: 'org_rashed',
              code: 'RUH-MAP',
              name: 'Riyadh Map Hub',
              city: 'Riyadh',
              cutoff_time: '07:00',
              coordinates: { lat: '24.7136', lng: '46.6753' },
            },
          ],
          total: 1,
          page: 0,
          page_size: 100,
        };
      }
      if (
        resource === 'shipments' ||
        resource === 'geocodes' ||
        resource === 'shipment_directory' ||
        resource === 'canonical_districts'
      ) {
        return { rows: [], total: 0, page: 0, page_size: 100 };
      }
      return realList(resource, opts);
    });

    renderWithProviders(<TrackingMapModule />, { capabilities: ['all'] });

    expect(await screen.findByText('Riyadh Map Hub')).toBeInTheDocument();
    expect(screen.queryByTestId('hub-missing-location')).not.toBeInTheDocument();
  });

  it('explains incomplete map setup without exposing policy keys', async () => {
    vi.spyOn(apiMod, 'resolveSettings').mockResolvedValue({
      category: 'map_policy',
      resolved_from: 'tenant',
      value: {
        clustering: { enabled: true },
      },
    } as never);

    renderWithProviders(<TrackingMapModule />, { capabilities: ['all'] });

    expect(await screen.findByText('Map settings are incomplete')).toBeInTheDocument();
    expect(document.body.textContent).toMatch(/Opening view/);
    expect(document.body.textContent).toMatch(/Grouping distance/);
    expect(document.body.textContent).toMatch(/Smallest group/);
    expect(document.body.textContent).not.toMatch(/default_viewport|clustering\.grid|grid_px|min_count/i);
  });

  it('opens the map settings with operator-safe labels', async () => {
    const user = userEvent.setup();
    renderWithProviders(<TrackingMapModule />, { capabilities: ['all'] });
    await waitFor(() => {
      expect(document.querySelector('.map-canvas')).not.toBeNull();
    });
    await user.click(screen.getByRole('button', { name: 'Map settings' }));
    await waitFor(() => {
      expect(document.querySelector('.drawer')).not.toBeNull();
    });
    // LadderViz steps + summarized policy settings must both render.
    expect(document.body.textContent).toMatch(/Current settings/);
    expect(document.body.textContent).toMatch(/Group close pins/);
    expect(document.body.textContent).toMatch(/In use/);
    expect(document.body.textContent).toMatch(/clustering/i);
    expect(document.querySelector('.drawer .scope-pill')).not.toBeNull();
    expect(document.body.textContent).not.toMatch(/map_policy|settings_resolution|srlv_|grid_px|min_count|default_viewport/i);
  });

  it('opens the shipment from a row, with the decision log one step further', async () => {
    const user = userEvent.setup();
    renderWithProviders(<TrackingMapModule />, { capabilities: ['all'] });
    const [row] = await screen.findAllByRole('button', { name: /SHP-/ });
    const tracking = row!.textContent!.match(/SHP-\d+/)![0];
    await user.click(row!);
    const drawer = await screen.findByRole('dialog', {}, { timeout: 15_000 });
    expect(await within(drawer).findByText(tracking)).toBeInTheDocument();
    expect(row).toHaveAttribute('aria-current', 'true');

    await user.click(within(drawer).getByRole('button', { name: 'Decision log' }));
    await waitFor(() => expect(screen.getByRole('dialog').textContent).toMatch(/Decision (trail|history)/i));
  }, 20_000);

  it('resets the view', async () => {
    const user = userEvent.setup();
    renderWithProviders(<TrackingMapModule />, { capabilities: ['all'] });
    const title = await screen.findByRole('heading', { level: 2 });
    const before = title.textContent;
    for (let i = 0; i < 6; i += 1) await user.click(screen.getByRole('button', { name: 'Zoom in' }));
    expect(title.textContent).not.toBe(before);
    await user.click(screen.getByRole('button', { name: 'Reset view' }));
    expect(title.textContent).toBe(before);
  });
});

describe('TrackingMapModule pins, legend and list', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const page = (rows: unknown[], total = rows.length) => ({ rows, total, page: 0, page_size: 200 });
  const shipment = (id: string, status: string, address: string | null) => ({
    id,
    tracking_number: `SHP-${id}`,
    status,
    service_type: 'standard',
    destination_address_id: address,
  });
  const SHIPMENTS = [
    shipment('failed', 'failed_attempt', 'a1'),
    shipment('moving', 'out_for_delivery', 'a2'),
    shipment('done', 'delivered', 'a3'),
    shipment('faraway', 'in_transit', 'a4'),
    shipment('nowhere', 'pending', 'a5'),
    shipment('noaddress', 'pending', null),
  ];
  // Riyadh, inside the seeded opening view, except a4 (Jeddah). a5 has an unusable geocode.
  const GEOCODES = [
    { id: 'g1', address_id: 'a1', lat: 24.7, lng: 46.6 },
    { id: 'g2', address_id: 'a2', lat: 24.74, lng: 46.7 },
    { id: 'g3', address_id: 'a3', lat: 24.66, lng: 46.75 },
    { id: 'g4', address_id: 'a4', lat: 21.54, lng: 39.17 },
    { id: 'g5', address_id: 'a5', lat: null, lng: null },
    { id: 'g6', address_id: 'nobody', lat: 24.7, lng: 46.7 },
  ];
  function mockData(shipments: unknown[] = SHIPMENTS, geocodes: unknown[] = GEOCODES, totals: Record<string, number> = {}) {
    const realList = apiMod.ui_list_resource_v1;
    return vi.spyOn(apiMod, 'ui_list_resource_v1').mockImplementation(async (resource, opts) => {
      if (resource === 'shipments') return page(opts?.page ? [] : shipments, totals.shipments) as never;
      if (resource === 'geocodes') return page(geocodes, totals.geocodes) as never;
      if (['shipment_directory', 'hubs', 'canonical_districts'].includes(resource)) return page([]) as never;
      return realList(resource, opts) as never;
    });
  }
  const pinNames = () =>
    [...document.querySelectorAll('.tracking-map__pins [role="button"]')].map((pin) => pin.getAttribute('aria-label'));
  const rowNames = () => [...document.querySelectorAll('.tracking-map-row')].map((row) => row.textContent!.match(/SHP-\w+/)![0]);

  it('plots only shipments with a usable location, shaped by status, and counts the rest', async () => {
    const user = userEvent.setup();
    mockData();
    renderWithProviders(<TrackingMapModule />, { capabilities: ['all'] });

    // Jeddah is outside the opening view, so it is neither a pin nor a row. Most urgent first.
    await waitFor(() => expect(rowNames()).toEqual(['SHP-failed', 'SHP-moving', 'SHP-done']));
    expect(pinNames()).toEqual([
      'Open SHP-failed, Failed attempt, - - Standard',
      'Open SHP-moving, Out for delivery, - - Standard',
      'Open SHP-done, Delivered, - - Standard',
    ]);
    const shapes = [...document.querySelectorAll('.tracking-map__pins .tracking-map-mark')].map((mark) => mark.tagName);
    expect(new Set(shapes).size).toBe(3);

    await user.click(screen.getByRole('button', { name: 'No location: 2' }));
    expect(rowNames().sort()).toEqual(['SHP-noaddress', 'SHP-nowhere']);
    await user.click(screen.getByRole('button', { name: 'Show all in view' }));
    expect(rowNames()).toHaveLength(3);
  });

  it('filters the map and the list together from the legend', async () => {
    const user = userEvent.setup();
    mockData();
    renderWithProviders(<TrackingMapModule />, { capabilities: ['all'] });
    const failed = await screen.findByRole('checkbox', { name: 'Failed 1' });
    expect(screen.getByRole('checkbox', { name: 'Moving 1' })).toBeChecked();
    await user.click(failed);
    expect(rowNames()).toEqual(['SHP-moving', 'SHP-done']);
    expect(pinNames()).toHaveLength(2);
    // The count stays, so the operator sees what the filter hides.
    expect(screen.getByRole('checkbox', { name: 'Failed 1' })).not.toBeChecked();
  });

  it('searches the view and offers matches outside it', async () => {
    const user = userEvent.setup();
    mockData();
    renderWithProviders(<TrackingMapModule />, { capabilities: ['all'] });
    const search = await screen.findByRole('searchbox', { name: 'Search shipments on the map' });
    await user.type(search, 'faraway');
    expect(rowNames()).toEqual([]);
    expect(screen.getByText('No shipments in this view match your search.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Outside this view: 1' }));
    expect(rowNames()).toEqual(['SHP-faraway']);
  });

  it('shares one marker between shipments to one address and lists them, since zoom cannot separate them', async () => {
    const user = userEvent.setup();
    mockData([shipment('one', 'delivered', 'a1'), shipment('two', 'failed_attempt', 'a1'), shipment('other', 'pending', 'a2')]);
    renderWithProviders(<TrackingMapModule />, { capabilities: ['all'] });
    const marker = await screen.findByRole('button', {
      name: '2 shipments at one address, most urgent: Failed. Show them in the list',
    });
    expect(marker).toHaveTextContent('2');
    marker.focus();
    await user.keyboard('{Enter}');
    expect(rowNames()).toEqual(['SHP-two', 'SHP-one']);
    expect(screen.getByRole('heading', { level: 2 })).toHaveTextContent('At this address 2');
  });

  it('shows every shipment in view in steps instead of cutting the list', async () => {
    const user = userEvent.setup();
    mockData(Array.from({ length: 70 }, (_, i) => shipment(String(i), 'pending', 'a1')));
    renderWithProviders(<TrackingMapModule />, { capabilities: ['all'] });
    await waitFor(() => expect(rowNames()).toHaveLength(50));
    expect(screen.getByRole('heading', { level: 2 })).toHaveTextContent('In view 70');
    await user.click(screen.getByRole('button', { name: 'Show 20 more' }));
    expect(rowNames()).toHaveLength(70);
  });

  it('looks up the addresses the first geocode page missed before calling a shipment unlocated', async () => {
    const spy = mockData(SHIPMENTS, GEOCODES.slice(0, 1), { geocodes: 900, shipments: 1200 });
    const complete = vi
      .spyOn(apiMod, 'ui_list_resource_complete')
      .mockImplementation(async () => page(GEOCODES.slice(1)) as never);
    renderWithProviders(<TrackingMapModule />, { capabilities: ['all'] });
    await waitFor(() => expect(rowNames()).toEqual(['SHP-failed', 'SHP-moving', 'SHP-done']));
    const [, opts] = complete.mock.calls.find(([resource]) => resource === 'geocodes')!;
    expect(opts?.filter?.address_id).toEqual(['a2', 'a3', 'a4', 'a5']);

    expect(screen.getByText('Newest 6 of 1,200 loaded')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await waitFor(() => expect(spy.mock.calls.some(([key, o]) => key === 'shipments' && o?.page === 1)).toBe(true));
  });

  it('says a failed read failed instead of showing an empty map', async () => {
    const realList = apiMod.ui_list_resource_v1;
    vi.spyOn(apiMod, 'ui_list_resource_v1').mockImplementation(async (resource, opts) => {
      if (resource === 'geocodes') throw new Error('offline');
      return realList(resource, opts) as never;
    });
    renderWithProviders(<TrackingMapModule />, { capabilities: ['all'] });
    expect(await screen.findByRole('button', { name: 'Retry' })).toBeInTheDocument();
    expect(document.querySelector('.map-canvas')).toBeNull();
  });
});
