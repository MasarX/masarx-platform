import { describe, it, expect, vi } from 'vitest';
import { installShipmentCreateMocks, createSpy, fillRequiredDestinationAddress, mockMinimalShipmentCreateCatalogs } from './shipments-create.fixtures';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { renderWithProviders } from '@/test/render';
import { ShipmentsModule } from '@/modules/operate/shipments';
import userEvent from '@testing-library/user-event';
import * as apiMod from '@/lib/api';

describe('ShipmentsModule · Create-shipment composer', () => {
  installShipmentCreateMocks();

  it('disables Create shipment + shows lock chip when `shipments.write` missing', async () => {
    renderWithProviders(<ShipmentsModule />, { capabilities: ['shipments.read'] });
    const btn = await screen.findByRole('button', { name: /Create shipment/ });
    expect(btn).toBeDisabled();
    expect(screen.getAllByText(/Shipment Update permission required/i).length).toBeGreaterThan(0);
  });

  it('opens the modal with operator-facing workflow help text', async () => {
    const user = userEvent.setup();
    renderWithProviders(<ShipmentsModule />, { capabilities: ['all'] });
    const btn = await screen.findByRole('button', { name: /Create shipment/ });
    await user.click(btn);
    await waitFor(() => {
      expect(document.querySelector('.modal')).not.toBeNull();
    });
    // Help text references the approved workflow path without leaking backend
    // RPC names. After the W56-B-2
    // (F6) refactor the seed picker rows resolve through `useResourceList`
    // (canonical `ui_list_resource_v1`) which adds React Query's async
    // resolution step on top of the legacy direct-import accessor. We use
    // `findByText` so the assertion polls until the canonical reads land
    // and the composer body (gated on `seedRows !== null`) renders.
    expect(
      await screen.findByText(/approved shipment creation workflow/i),
    ).toBeInTheDocument();
    expect(document.body.textContent ?? '').not.toMatch(/start_workflow_run|progress_workflow_run/i);
  });

  it('scopes shipment list and directory reads to the active tenant/client/sender/recipient lens', async () => {
    window.history.pushState(null, '', '/operate/shipments?client=cl_swift&sender=snd_swift&recipient=rcp_swift');
    const listSpy = vi.spyOn(apiMod, 'ui_list_resource_v1');
    renderWithProviders(<ShipmentsModule />, {
      identity: {
        capabilities: ['shipments.read', 'shipments.write'],
        user: {
          access_scope_type: 'platform',
          access_scope_id: null,
          organization_id: 'org_rashed',
        },
        scope: { tenant: { id: 'org_swift', label: 'Swift Express KSA', rank: 2 } },
      },
    });

    expect(await screen.findByRole('heading', { name: /Shipments/ })).toBeInTheDocument();
    await waitFor(() => {
      expect(listSpy).toHaveBeenCalledWith(
        'shipments',
        expect.objectContaining({
          filter: {
            organization_id: 'org_swift',
            client_id: 'cl_swift',
            sender_id: 'snd_swift',
            recipient_id: 'rcp_swift',
          },
        }),
      );
      expect(listSpy).toHaveBeenCalledWith(
        'shipment_directory',
        expect.objectContaining({
          filter: {
            organization_id: 'org_swift',
            client_id: 'cl_swift',
            sender_id: 'snd_swift',
            recipient_id: 'rcp_swift',
          },
        }),
      );
    });
  });

  it('scopes create-shipment catalogs to the active tenant/client/sender lens', async () => {
    window.history.pushState(null, '', '/operate/shipments?client=cl_swift&sender=snd_swift');
    const user = userEvent.setup();
    const listSpy = vi.spyOn(apiMod, 'ui_list_resource_complete');
    renderWithProviders(<ShipmentsModule />, {
      identity: {
        capabilities: ['all'],
        user: {
          access_scope_type: 'platform',
          access_scope_id: null,
          organization_id: 'org_rashed',
        },
        scope: { tenant: { id: 'org_swift', label: 'Swift Express KSA', rank: 2 } },
      },
    });

    const btn = await screen.findByRole('button', { name: /Create shipment/ });
    await user.click(btn);
    await screen.findByText(/approved shipment creation workflow/i);
    await waitFor(() => {
      expect(listSpy).toHaveBeenCalledWith(
        'clients',
        expect.objectContaining({ filter: { organization_id: 'org_swift', id: 'cl_swift' } }),
      );
      expect(listSpy).toHaveBeenCalledWith(
        'sender_summary',
        expect.objectContaining({
          filter: { organization_id_resolved: 'org_swift', client_id: 'cl_swift', sender_id: 'snd_swift' },
        }),
      );
      expect(listSpy).toHaveBeenCalledWith(
        'recipients',
        expect.objectContaining({ filter: { organization_id: 'org_swift', client_id: 'cl_swift' } }),
      );
      expect(listSpy).toHaveBeenCalledWith(
        'service_offering_directory',
        expect.objectContaining({ filter: { organization_id: 'org_swift' } }),
      );
    });
  });

  it('keeps a focused shipment visible when the lookup row is outside the loaded list', async () => {
    window.history.pushState(null, '', '/operate/shipments?focus=shp_created_off_page');
    const realList = apiMod.ui_list_resource_v1;
    const listSpy = vi.spyOn(apiMod, 'ui_list_resource_v1').mockImplementation(async (resource, opts) => {
      const filter = (opts?.filter ?? {}) as Record<string, string>;
      if (resource === 'shipments' && filter.identifier === 'shp_created_off_page') {
        return {
          rows: [{
            id: 'shp_created_off_page',
            tracking_number: 'SHP-FOCUS-NEW',
            status: 'pending',
            service_type: 'delivery',
            client_reference_number: 'LIFE-MANUAL-FOCUS',
          }],
          total: 1,
          page: 0,
          page_size: 1,
        };
      }
      if (resource === 'shipments') {
        return {
          rows: [{
            id: 'shp_existing',
            tracking_number: 'SHP-EXISTING',
            status: 'pending',
            service_type: 'delivery',
          }],
          total: 1,
          page: 0,
          page_size: 100,
        };
      }
      if (resource === 'shipment_directory') {
        return { rows: [], total: 0, page: 0, page_size: 100 };
      }
      return realList(resource, opts);
    });
    try {
      renderWithProviders(<ShipmentsModule />, { capabilities: ['all'] });

      await screen.findByRole('heading', { name: /Shipments/ });
      await waitFor(() => {
        const tableBody = document.querySelector('.dt__table tbody') as HTMLElement | null;
        expect(tableBody).not.toBeNull();
        expect(within(tableBody as HTMLElement).getByText('SHP-FOCUS-NEW')).toBeInTheDocument();
      });
    } finally {
      listSpy.mockRestore();
    }
  });

  it('clears focused shipment URL on drawer close so Create shipment works without reload', async () => {
    window.history.pushState(null, '', '/operate/shipments?focus=shp_created_off_page&tab=labels');
    const user = userEvent.setup();
    const catalogSpy = mockMinimalShipmentCreateCatalogs();
    const realList = apiMod.ui_list_resource_v1;
    const listSpy = vi.spyOn(apiMod, 'ui_list_resource_v1').mockImplementation(async (resource, opts) => {
      const filter = (opts?.filter ?? {}) as Record<string, string>;
      if (resource === 'shipments' && filter.identifier === 'shp_created_off_page') {
        return {
          rows: [{
            id: 'shp_created_off_page',
            tracking_number: 'SHP-FOCUS-NEW',
            status: 'pending',
            service_type: 'delivery',
            client_reference_number: 'LIFE-MANUAL-FOCUS',
          }],
          total: 1,
          page: 0,
          page_size: 1,
        };
      }
      if (resource === 'shipments') {
        return {
          rows: [{
            id: 'shp_existing',
            tracking_number: 'SHP-EXISTING',
            status: 'pending',
            service_type: 'delivery',
          }],
          total: 1,
          page: 0,
          page_size: 100,
        };
      }
      if (resource === 'shipment_directory') {
        return { rows: [], total: 0, page: 0, page_size: 100 };
      }
      return realList(resource, opts);
    });

    try {
      renderWithProviders(<ShipmentsModule />, { capabilities: ['all'] });

      const focusedDrawer = await screen.findByRole('dialog', { name: /SHP-FOCUS-NEW/i });
      await user.click(within(focusedDrawer).getByLabelText('Close'));

      await waitFor(() => {
        expect(window.location.pathname).toBe('/operate/shipments');
        expect(window.location.search).toBe('');
      });

      await user.click(await screen.findByRole('button', { name: /Create shipment/ }));
      expect(await screen.findByText(/approved shipment creation workflow/i)).toBeInTheDocument();
      expect(document.querySelector('.modal')).not.toBeNull();
    } finally {
      listSpy.mockRestore();
      catalogSpy.mockRestore();
    }
  });

  it('clears stale focused shipment URL when opening Create shipment without a navigation workaround', async () => {
    window.history.pushState(null, '', '/operate/shipments?focus=shp_missing_stale&tab=labels');
    const user = userEvent.setup();
    const catalogSpy = mockMinimalShipmentCreateCatalogs();
    const realList = apiMod.ui_list_resource_v1;
    const listSpy = vi.spyOn(apiMod, 'ui_list_resource_v1').mockImplementation(async (resource, opts) => {
      const filter = (opts?.filter ?? {}) as Record<string, string>;
      if (resource === 'shipments' && filter.identifier === 'shp_missing_stale') {
        return { rows: [], total: 0, page: 0, page_size: 1 };
      }
      if (resource === 'shipments') {
        return {
          rows: [{
            id: 'shp_existing',
            tracking_number: 'SHP-EXISTING',
            status: 'pending',
            service_type: 'delivery',
          }],
          total: 1,
          page: 0,
          page_size: 100,
        };
      }
      if (resource === 'shipment_directory') {
        return { rows: [], total: 0, page: 0, page_size: 100 };
      }
      return realList(resource, opts);
    });

    try {
      renderWithProviders(<ShipmentsModule />, { capabilities: ['all'] });

      await screen.findByRole('heading', { name: /Shipments/ });
      expect(screen.queryByRole('dialog', { name: /SHP-FOCUS-NEW/i })).not.toBeInTheDocument();
      await user.click(await screen.findByRole('button', { name: /Create shipment/ }));

      await waitFor(() => {
        expect(window.location.pathname).toBe('/operate/shipments');
        expect(window.location.search).toBe('');
      });
      expect(await screen.findByText(/approved shipment creation workflow/i)).toBeInTheDocument();
      expect(document.querySelector('.modal')).not.toBeNull();
    } finally {
      listSpy.mockRestore();
      catalogSpy.mockRestore();
    }
  });

  it('exposes shipment-default read failures instead of rendering empty create pickers', async () => {
    const user = userEvent.setup();
    const realList = apiMod.ui_list_resource_complete;
    const listSpy = vi.spyOn(apiMod, 'ui_list_resource_complete').mockImplementation(
      async (resource: string, opts?: apiMod.ListOpts) => {
        if (resource === 'clients') {
          throw new Error('42501 clients permission denied');
        }
        return realList(resource, opts);
      },
    );
    try {
      renderWithProviders(<ShipmentsModule />, { capabilities: ['all'] });
      const btn = await screen.findByRole('button', { name: /Create shipment/ });
      await user.click(btn);

      expect(await screen.findByText('Shipment defaults unavailable')).toBeInTheDocument();
      expect(screen.getByText('42501 clients permission denied')).toBeInTheDocument();
      expect(createSpy).not.toHaveBeenCalled();
    } finally {
      listSpy.mockRestore();
    }
  });

  it('passes the active tenant lens to ui_create_shipment_v1 for platform operators', async () => {
    window.history.pushState(null, '', '/operate/shipments?client=cl_swift&sender=snd_swift');
    const user = userEvent.setup();
    const realList = apiMod.ui_list_resource_complete;
    const listSpy = vi.spyOn(apiMod, 'ui_list_resource_complete').mockImplementation(async (resource, opts) => {
      if (resource === 'clients') {
        return { rows: [{ id: 'cl_swift', name: 'Swift Client' }], total: 1, page: 0, page_size: 100 };
      }
      if (resource === 'sender_summary' || resource === 'senders') {
        return {
          rows: [{ id: 'snd_swift', sender_id: 'snd_swift', name: 'Swift Sender', client_id: 'cl_swift' }],
          total: 1,
          page: 0,
          page_size: 100,
        };
      }
      if (resource === 'recipients') {
        return { rows: [{ id: 'rcp_swift', name: 'Swift Recipient' }], total: 1, page: 0, page_size: 100 };
      }
      if (resource === 'service_offering_directory') {
        return {
          rows: [
            {
              id: 'sof_swift',
              is_active: true,
              is_active_window: true,
              is_archived: false,
              is_draft: false,
              display_name: 'Swift Express',
              base_price: 45,
              currency: 'SAR',
            },
          ],
          total: 1,
          page: 0,
          page_size: 100,
        };
      }
      return realList(resource, opts);
    });
    renderWithProviders(<ShipmentsModule />, {
      identity: {
        capabilities: ['all'],
        user: {
          access_scope_type: 'platform',
          access_scope_id: null,
          organization_id: 'org_rashed',
        },
        scope: { tenant: { id: 'org_swift', label: 'Swift Express KSA', rank: 2 } },
      },
    });

    try {
      const headerBtn = await screen.findByRole('button', { name: /Create shipment/ });
      await user.click(headerBtn);
      await screen.findByText(/approved shipment creation workflow/i);
      const modal = document.querySelector('.modal') as HTMLElement;
      const refInput = within(modal).getByPlaceholderText('e.g. EXAMPLEMARKET-99281');
      fireEvent.change(refInput, { target: { value: 'SWIFT-TENANT-ORDER-001' } });
      await fillRequiredDestinationAddress(user, modal);
      await user.click(within(modal).getByRole('button', { name: /^Create$/ }));

      await waitFor(() => {
        expect(createSpy).toHaveBeenCalledTimes(1);
      });
      const [ctx] = createSpy.mock.calls[0] as [unknown];
      expect((ctx as { organization_id?: string }).organization_id).toBe('org_swift');
    } finally {
      listSpy.mockRestore();
    }
  });

  it('service_type select is row-driven from the service offering directory (no hardcoded options)', async () => {
    const user = userEvent.setup();
    const listSpy = mockMinimalShipmentCreateCatalogs({
      offerings: [
        { id: 'sof_eco_kingdom', is_active: true, is_active_window: true, is_archived: false, is_draft: false, display_name: 'Kingdom Economy', base_price: 18, currency: 'SAR' },
        { id: 'sof_exp_airbridge', is_active: true, is_active_window: true, is_archived: false, is_draft: false, display_name: 'Air-Bridge Express', base_price: 40, currency: 'SAR' },
        { id: 'sof_wg_ruh', is_active: true, is_active_window: true, is_archived: false, is_draft: false, display_name: 'Riyadh White Glove', base_price: 70, currency: 'SAR' },
        { id: 'sof_same_day_jed', is_active: true, is_active_window: true, is_archived: false, is_draft: false, display_name: 'Jeddah Same Day', base_price: 55, currency: 'SAR' },
        { id: 'sof_return_collect', is_active: true, is_active_window: true, is_archived: false, is_draft: false, display_name: 'Return Collect', base_price: 25, currency: 'SAR' },
        { id: 'sof_archived', is_active: true, is_active_window: true, is_archived: true, is_draft: false, display_name: 'Archived Offering', base_price: 1, currency: 'SAR' },
      ],
    });
    try {
      renderWithProviders(<ShipmentsModule />, { capabilities: ['all'] });
      const headerBtn = await screen.findByRole('button', { name: /Create shipment/ });
      await user.click(headerBtn);
      await waitFor(() => {
        expect(document.querySelector('.modal')).not.toBeNull();
      });
      // Wait for the async catalog query to resolve so options populate.
      const select = await screen.findByTestId('shipments-create-service-type');
      await waitFor(
        () => {
          const opts = Array.from(select.querySelectorAll('option'));
          expect(opts.length).toBeGreaterThanOrEqual(5);
        },
        { timeout: 3000 },
      );
      const options = Array.from(select.querySelectorAll('option'));
      const optionValues = options.map((o) => o.getAttribute('value'));
      // The legacy hardcoded literals must NOT be present as option values.
      expect(optionValues).not.toContain('standard');
      expect(optionValues).not.toContain('express');
      expect(optionValues).not.toContain('same_day');
      // The select exposes active backend offering ids and filters archived rows.
      expect(optionValues).toContain('sof_eco_kingdom');
      expect(optionValues).toContain('sof_exp_airbridge');
      expect(optionValues).toContain('sof_wg_ruh');
      expect(optionValues).not.toContain('sof_archived');
      // Each option label should include the display name from the directory.
      const expressOption = options.find((o) => o.getAttribute('value') === 'sof_exp_airbridge');
      expect(expressOption?.textContent).toMatch(/Air-Bridge Express/);
      // Pick a different offering and submit. The payload must keep
      // service_type canonical and send the offering as backend-validated
      // metadata.
      await user.selectOptions(select, 'sof_wg_ruh');
      const modal = document.querySelector('.modal') as HTMLElement;
      const refInput = within(modal).getByPlaceholderText('e.g. EXAMPLEMARKET-99281');
      fireEvent.change(refInput, { target: { value: 'EXAMPLEMARKET-CATALOG-001' } });
      await fillRequiredDestinationAddress(user, modal);
      await user.click(within(modal).getByRole('button', { name: /^Create$/ }));
      await waitFor(() => {
        expect(createSpy).toHaveBeenCalledTimes(1);
      });
      const [ctx] = createSpy.mock.calls[0] as [unknown];
      expect((ctx as { service_type?: string }).service_type).toBeUndefined();
      expect((ctx as { service_offering_id: string }).service_offering_id).toBe('sof_wg_ruh');
    } finally {
      listSpy.mockRestore();
    }
  });

  it('filters inactive senders from manual shipment creation and blocks intake when none are active', async () => {
    const user = userEvent.setup();
    const listSpy = mockMinimalShipmentCreateCatalogs({
      senders: [
        {
          id: 'snd_inactive_only',
          sender_id: 'snd_inactive_only',
          name: 'Inactive Sender',
          client_id: 'cl_cod',
          status: 'inactive',
        },
      ],
    });
    try {
      renderWithProviders(<ShipmentsModule />, { capabilities: ['all'] });
      await user.click(await screen.findByRole('button', { name: /Create shipment/ }));
      const modal = document.querySelector('.modal') as HTMLElement;
      expect(await within(modal).findByText(/No active sender configured/i)).toBeInTheDocument();
      expect(within(modal).getByText(/Reactivate or create a sender/i)).toBeInTheDocument();
      expect(within(modal).getByRole('button', { name: /^Create$/ })).toBeDisabled();
      expect(createSpy).not.toHaveBeenCalled();
    } finally {
      listSpy.mockRestore();
    }
  });

  it('keeps inactive senders out of the manual shipment sender picker when active senders exist', async () => {
    const user = userEvent.setup();
    const listSpy = mockMinimalShipmentCreateCatalogs({
      senders: [
        {
          id: 'snd_inactive_hidden',
          sender_id: 'snd_inactive_hidden',
          name: 'Inactive Hidden Sender',
          client_id: 'cl_cod',
          status: 'inactive',
        },
        {
          id: 'snd_active_visible',
          sender_id: 'snd_active_visible',
          name: 'Active Visible Sender',
          client_id: 'cl_cod',
          status: 'active',
        },
      ],
    });
    try {
      renderWithProviders(<ShipmentsModule />, { capabilities: ['all'] });
      await user.click(await screen.findByRole('button', { name: /Create shipment/ }));
      const modal = document.querySelector('.modal') as HTMLElement;
      const senderSelect = within(modal).getByLabelText('Sender') as HTMLSelectElement;
      await waitFor(() => {
        const labels = Array.from(senderSelect.options).map((option) => option.textContent ?? '');
        expect(labels).toContain('Active Visible Sender');
        expect(labels).not.toContain('Inactive Hidden Sender');
      });
      expect(senderSelect.value).toBe('snd_active_visible');
    } finally {
      listSpy.mockRestore();
    }
  });
});
