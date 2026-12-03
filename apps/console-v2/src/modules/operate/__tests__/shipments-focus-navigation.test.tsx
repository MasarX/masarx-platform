// shipments-focus-navigation.test.tsx — #1667: the shipments table follows a
// client-side navigation to a focused shipment.
//
// The router memoises route components, so a search-only navigation does not
// re-render ShipmentsModule. The module must follow the router's history, not
// read `window.location` once per render, or a focused shipment held as "new"
// or outside the loaded page never reaches the table.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  RouterContextProvider,
  createBrowserHistory,
  createRootRoute,
  createRouter,
} from '@tanstack/react-router';
import { renderWithProviders } from '@/test/render';
import { ShipmentsModule } from '@/modules/operate/shipments';
import * as apiMod from '@/lib/api';
import { clearToasts } from '@/components/toastStore';

type Row = Record<string, unknown> & { id: string; tracking_number: string };

function shipmentRow(id: string, tracking: string): Row {
  return {
    id,
    tracking_number: tracking,
    status: 'pending',
    service_type: 'delivery',
    client_reference_number: `REF-${tracking}`,
    client_label: 'Focus Client',
    sender_label: 'Focus Sender',
    recipient_label: 'Focus Recipient',
    destination_city: 'Riyadh',
    destination_district: 'Al Olaya',
    cod_amount: 0,
    cod_currency: 'SAR',
    boxes_count: 1,
    active_task_count: 0,
  };
}

const LISTED = shipmentRow('shp_1667_listed', 'FOCUS1667LISTED');
const CREATED = shipmentRow('shp_1667_created', 'FOCUS1667CREATED');
const ARRIVED = shipmentRow('shp_1667_arrived', 'FOCUS1667ARRIVED');
const OFF_PAGE = shipmentRow('shp_1667_off_page', 'FOCUS1667OFFPAGE');

const makeRouter = () =>
  createRouter({ routeTree: createRootRoute(), history: createBrowserHistory() });

describe('ShipmentsModule · focused navigation (#1667)', () => {
  let backendList: Row[];
  let lookups: string[];
  let router: ReturnType<typeof makeRouter>;

  beforeEach(() => {
    window.history.pushState(null, '', '/operate/shipments');
    clearToasts();
    backendList = [LISTED];
    lookups = [];
    router = makeRouter();

    const realList = apiMod.ui_list_resource_v1;
    vi.spyOn(apiMod, 'ui_list_resource_v1').mockImplementation(async (resource, opts) => {
      if (resource !== 'shipments' && resource !== 'shipment_directory') return realList(resource, opts);
      const identifier = (opts?.filter as { identifier?: string } | undefined)?.identifier;
      if (identifier) lookups.push(identifier);
      const known = [...backendList, OFF_PAGE];
      const rows = identifier
        ? known.filter((row) => row.id === identifier || row.tracking_number === identifier)
        : backendList;
      return { rows, total: rows.length, page: 0, page_size: opts?.page_size ?? 100 } as never;
    });

    const realComplete = apiMod.ui_list_resource_complete;
    vi.spyOn(apiMod, 'ui_list_resource_complete').mockImplementation(async (resource, opts) => {
      const page = (rows: unknown[]) => ({ rows, total: rows.length, page: 0, page_size: 100 }) as never;
      if (resource === 'clients') return page([{ id: 'cl_focus', name: 'Focus Client' }]);
      if (resource === 'sender_summary' || resource === 'senders') {
        return page([{ id: 'snd_focus', sender_id: 'snd_focus', name: 'Focus Sender', client_id: 'cl_focus', status: 'active' }]);
      }
      if (resource === 'recipients') {
        return page([{ id: 'rcp_focus', name: 'Focus Recipient', client_id: 'cl_focus', phone_number: '+12025550123', external_id: 'FOCUS-RCP' }]);
      }
      if (resource === 'service_offering_directory') {
        return page([{
          id: 'sof_focus',
          is_active: true,
          is_active_window: true,
          is_archived: false,
          is_draft: false,
          display_name: 'Focus Express',
          base_price: 30,
          currency: 'SAR',
        }]);
      }
      return realComplete(resource, opts);
    });

    vi.spyOn(apiMod, 'ui_create_shipment_v1').mockImplementation(async () => {
      backendList = [CREATED, ...backendList];
      return {
        status: 'shipment_created',
        workflow_template_id: 'tpl_create_shipment',
        workflow_run_id: 'wfr_focus',
        workflow_status: 'completed',
        correlation_id: 'cor_focus',
        shipment_id: CREATED.id,
        tracking_number: CREATED.tracking_number,
        recipient_id: 'rcp_focus',
        label_job_id: 'lj_focus',
        address_workflow_run_id: 'wfr_focus_address',
        operation: 'inserted',
        dry_run: false,
      } as never;
    });
  });

  afterEach(() => {
    router.history.destroy();
    vi.restoreAllMocks();
    clearToasts();
  });

  const tableBody = () => document.querySelector('.dt__table tbody') as HTMLElement;

  it('shows the focused shipment after create, a live arrival and an off-page focus', async () => {
    const user = userEvent.setup();
    const { queryClient } = renderWithProviders(
      <RouterContextProvider router={router}>
        <ShipmentsModule />
      </RouterContextProvider>,
      { capabilities: ['all'] },
    );
    await waitFor(() => expect(tableBody()).toHaveTextContent(LISTED.tracking_number));

    // Create: the module navigates to the created shipment's focused URL.
    await user.click(await screen.findByRole('button', { name: /Create shipment/ }));
    await screen.findByText(/approved shipment creation workflow/i);
    const modal = document.querySelector('.modal') as HTMLElement;
    fireEvent.change(within(modal).getByPlaceholderText('e.g. EXAMPLEMARKET-99281'), {
      target: { value: 'FOCUS-1667-REF' },
    });
    fireEvent.change(within(modal).getByLabelText('Address line'), { target: { value: 'King Fahd Road Building 10' } });
    fireEvent.change(within(modal).getByLabelText('District'), { target: { value: 'Al Olaya' } });
    fireEvent.change(within(modal).getByLabelText('City'), { target: { value: 'Riyadh' } });
    await user.click(within(modal).getByRole('button', { name: /^Create$/ }));
    await waitFor(() => {
      expect(document.querySelector('.modal')).toBeNull();
      expect(router.history.location.search).toBe(`?focus=${CREATED.id}`);
      expect(tableBody()).toHaveTextContent(CREATED.tracking_number);
    });
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));

    // A live refresh brings a shipment the table holds as new, off screen.
    backendList = [ARRIVED, ...backendList];
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ['list'] });
    });
    await waitFor(() => expect(screen.getByText('1 new shipment')).toBeInTheDocument());
    expect(tableBody()).not.toHaveTextContent(ARRIVED.tracking_number);
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));

    // Focusing the held shipment by client-side navigation shows it. On main the
    // module does not re-render, so the held row stays hidden.
    act(() => {
      void router.navigate({ to: '/operate/shipments', search: { focus: ARRIVED.id } } as never);
    });
    await waitFor(() => expect(tableBody()).toHaveTextContent(ARRIVED.tracking_number));

    // Focusing a shipment outside the loaded page runs the focused lookup and
    // pins its row. On main the lookup never starts.
    act(() => {
      void router.navigate({ to: '/operate/shipments', search: { focus: OFF_PAGE.id } } as never);
    });
    await waitFor(() => {
      expect(lookups).toContain(OFF_PAGE.id);
      expect(tableBody()).toHaveTextContent(OFF_PAGE.tracking_number);
    });
    await waitFor(() => {
      expect(document.querySelector('.drawer')).toHaveTextContent(OFF_PAGE.tracking_number);
    });
  }, 20000);
});
