import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  installShipmentCreateMocks,
  createSpy,
  amendSpy,
  telemetrySpy,
  fillRequiredDestinationAddress,
  mockMinimalShipmentCreateCatalogs,
  mockCreatedShipmentReadback,
} from './shipments-create.fixtures';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { renderWithProviders } from '@/test/render';
import { getToasts } from '@/components/toastStore';
import { ShipmentsModule } from '@/modules/operate/shipments';
import userEvent from '@testing-library/user-event';
import * as apiMod from '@/lib/api';
import {
  expectNoTimerAfterUnmount,
  resetUnmountTimeoutsProbe,
  unmountOnFirstSchedule,
} from '@/test/helpers/unmount-timeouts-probe';

// #2306 — the probed hook records each module timer and whether it ran.
const timeoutProbe = vi.hoisted(() => ({
  scheduled: [] as number[],
  fired: [] as number[],
  onSchedule: undefined as ((ms: number) => void) | undefined,
}));
vi.mock('@/hooks/useUnmountTimeouts', async (importOriginal) => {
  const { probedUnmountTimeoutsModule } = await import('@/test/helpers/unmount-timeouts-probe');
  return probedUnmountTimeoutsModule(importOriginal, timeoutProbe);
});
afterEach(() => {
  resetUnmountTimeoutsProbe(timeoutProbe);
  vi.useRealTimers();
});

describe('ShipmentsModule · Create-shipment composer', () => {
  installShipmentCreateMocks();

  it('blocks submit when client_reference_number is empty', async () => {
    const user = userEvent.setup();
    const listSpy = mockMinimalShipmentCreateCatalogs();
    try {
      renderWithProviders(<ShipmentsModule />, { capabilities: ['all'] });
      const btn = await screen.findByRole('button', { name: /Create shipment/ });
      await user.click(btn);
      await waitFor(() => {
        expect(document.querySelector('.modal')).not.toBeNull();
      });
      // Wait for the seed catalogs to load (clients/senders/recipients) so the
      // Create button enables.
      await screen.findByRole('button', { name: /^Create$/ });
      const create = screen.getByRole('button', { name: /^Create$/ });
      await user.click(create);
      expect(createSpy).not.toHaveBeenCalled();
      expect(screen.getByText(/Client reference is required/)).toBeInTheDocument();
    } finally {
      listSpy.mockRestore();
    }
  });

  it('clears create validation after correction and submits decimal COD', async () => {
    const user = userEvent.setup();
    const listSpy = mockMinimalShipmentCreateCatalogs();
    try {
      renderWithProviders(<ShipmentsModule />, { capabilities: ['all'] });
      const btn = await screen.findByRole('button', { name: /Create shipment/ });
      await user.click(btn);
      await screen.findByRole('button', { name: /^Create$/ });
      const modal = document.querySelector('.modal') as HTMLElement;
      await user.click(within(modal).getByRole('button', { name: /^Create$/ }));
      expect(screen.getByText(/Client reference is required/)).toBeInTheDocument();

      fireEvent.change(within(modal).getByLabelText('Client reference'), {
        target: { value: 'COD-DECIMAL-001' },
      });
      expect(screen.queryByText(/Client reference is required/)).not.toBeInTheDocument();

      fireEvent.change(within(modal).getByLabelText(/COD amount/i), {
        target: { value: '87.50' },
      });
      await fillRequiredDestinationAddress(user, modal, {
        sa_short_code: 'rnqa7082',
        latitude: '24.7136',
        longitude: '46.6753',
      });
      await user.click(within(modal).getByRole('button', { name: /^Create$/ }));

      await waitFor(() => {
        expect(createSpy).toHaveBeenCalledTimes(1);
      });
      const [payload] = createSpy.mock.calls[0] as [Record<string, unknown>];
      expect(payload).toMatchObject({
        client_reference_number: 'COD-DECIMAL-001',
        cod_amount: 87.5,
        cod_currency: expect.any(String),
      });
    } finally {
      listSpy.mockRestore();
    }
  });

  it('blocks invalid COD before calling the backend', async () => {
    const user = userEvent.setup();
    const listSpy = mockMinimalShipmentCreateCatalogs();
    try {
      renderWithProviders(<ShipmentsModule />, { capabilities: ['all'] });
      const btn = await screen.findByRole('button', { name: /Create shipment/ });
      await user.click(btn);
      await screen.findByRole('button', { name: /^Create$/ });
      const modal = document.querySelector('.modal') as HTMLElement;
      fireEvent.change(within(modal).getByLabelText('Client reference'), {
        target: { value: 'COD-INVALID-001' },
      });
      fireEvent.change(within(modal).getByLabelText(/COD amount/i), {
        target: { value: '-1' },
      });
      await fillRequiredDestinationAddress(user, modal, {
        sa_short_code: 'rnqa7082',
        latitude: '24.7136',
        longitude: '46.6753',
      });
      await user.click(within(modal).getByRole('button', { name: /^Create$/ }));

      expect(createSpy).not.toHaveBeenCalled();
      expect(screen.getByText(/COD amount must be zero or greater/i)).toBeInTheDocument();
    } finally {
      listSpy.mockRestore();
    }
  });

  it('fires ui_create_shipment_v1 with the right payload on Create', async () => {
    const user = userEvent.setup();
    const listSpy = mockMinimalShipmentCreateCatalogs();
    const readbackSpy = mockCreatedShipmentReadback();
    try {
      renderWithProviders(<ShipmentsModule />, { capabilities: ['all'] });
      const headerBtn = await screen.findByRole('button', { name: /Create shipment/ });
      await user.click(headerBtn);
      await waitFor(() => {
        expect(document.querySelector('.modal')).not.toBeNull();
      });
      // Wait for seed catalogs.
      await screen.findByRole('button', { name: /^Create$/ });
      const modal = document.querySelector('.modal') as HTMLElement;
      const refInput = within(modal).getByPlaceholderText('e.g. EXAMPLEMARKET-99281');
      fireEvent.change(refInput, { target: { value: 'EXAMPLEMARKET-TEST-001' } });
      fireEvent.input(within(modal).getByLabelText('Promised date'), {
        target: { value: '2026-05-12' },
      });
      await fillRequiredDestinationAddress(user, modal, {
        sa_short_code: 'rnqa7082',
        latitude: '24.7136',
        longitude: '46.6753',
      });
      await user.click(within(modal).getByRole('button', { name: /^Create$/ }));
      await waitFor(() => {
        expect(createSpy).toHaveBeenCalledTimes(1);
      });
      const [ctx] = createSpy.mock.calls[0] as [unknown];
      const payload = ctx as Record<string, unknown>;
      expect(payload.client_reference_number).toBe('EXAMPLEMARKET-TEST-001');
      expect(payload.service_type).toBeUndefined();
      expect(payload.service_offering_id).toBeTruthy();
      expect(payload.promised_delivery_date).toBe('2026-05-12');
      expect(payload.client_id).toBeTruthy();
      expect(payload.sender_id).toBeTruthy();
      expect(payload.recipient_id).toBeTruthy();
      expect(payload.new_recipient).toBeFalsy();
      expect(payload.destination_address).toMatchObject({
        line1: 'King Fahd Road Building 10',
        district: 'Al Olaya',
        city: 'Riyadh',
        sa_short_code: 'RNQA7082',
        latitude: 24.7136,
        longitude: 46.6753,
        coordinates: {
          latitude: 24.7136,
          longitude: 46.6753,
        },
      });
      expect(payload.dry_run).toBe(false);
      expect(amendSpy).not.toHaveBeenCalled();
      await waitFor(() => {
        expect(window.location.pathname).toBe('/operate/shipments');
        expect(window.location.search).toBe('?focus=shp_test');
      });
    } finally {
      readbackSpy.mockRestore();
      listSpy.mockRestore();
    }
  });

  it('#2306 clears the post-create drawer and focus timer when the module unmounts', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const listSpy = mockMinimalShipmentCreateCatalogs();
    const readbackSpy = mockCreatedShipmentReadback();
    try {
      const view = renderWithProviders(<ShipmentsModule />, { capabilities: ['all'] });
      await user.click(await screen.findByRole('button', { name: /Create shipment/ }));
      await waitFor(() => {
        expect(document.querySelector('.modal')).not.toBeNull();
      });
      await screen.findByRole('button', { name: /^Create$/ });
      const modal = document.querySelector('.modal') as HTMLElement;
      await user.type(
        within(modal).getByPlaceholderText('e.g. EXAMPLEMARKET-99281'),
        'EXAMPLEMARKET-TEST-001',
      );
      fireEvent.input(within(modal).getByLabelText('Promised date'), {
        target: { value: '2026-05-12' },
      });
      await fillRequiredDestinationAddress(user, modal, {
        sa_short_code: 'rnqa7082',
        latitude: '24.7136',
        longitude: '46.6753',
      });
      unmountOnFirstSchedule(timeoutProbe, view.unmount);
      await user.click(within(modal).getByRole('button', { name: /^Create$/ }));

      await waitFor(() => expect(timeoutProbe.scheduled).toEqual([0]));
      expect(createSpy).toHaveBeenCalledTimes(1);
      await expectNoTimerAfterUnmount(timeoutProbe);
      // The drawer open and focus navigation never ran after unmount.
      expect(window.location.search).toBe('');
    } finally {
      readbackSpy.mockRestore();
      listSpy.mockRestore();
    }
  });

  it('waits for backend-refreshed shipment readback before reporting create success', async () => {
    const user = userEvent.setup();
    const listSpy = mockMinimalShipmentCreateCatalogs();
    const realList = apiMod.ui_list_resource_v1;
    let gateReadback = false;
    let readbackStarted = false;
    let focusedIdentifierReadbacks = 0;
    const labelJobReadbacks: Array<Record<string, unknown>> = [];
    let releaseReadback: (() => void) | undefined;
    const readbackGate = new Promise<void>((resolve) => {
      releaseReadback = resolve;
    });
    const rowSpy = vi.spyOn(apiMod, 'ui_list_resource_v1').mockImplementation(async (resource, opts) => {
      const identifier = (opts?.filter as { identifier?: string } | undefined)?.identifier;
      if (
        gateReadback &&
        (resource === 'shipments' || resource === 'shipment_directory') &&
        identifier === 'shp_create_readback_gate'
      ) {
        focusedIdentifierReadbacks += 1;
        if (focusedIdentifierReadbacks > 2) {
          return {
            rows: [],
            total: 0,
            page: 0,
            page_size: opts?.page_size ?? 100,
          };
        }
        readbackStarted = true;
        await readbackGate;
        const readbackRow = {
          id: 'shp_create_readback_gate',
          tracking_number: 'SHP-CREATE-READBACK',
          status: 'pending',
          service_type: 'delivery',
          client_reference_number: 'CREATE-READBACK-001',
          client_label: 'COD Client',
          sender_label: 'COD Sender',
          recipient_label: 'COD Recipient',
          destination_city: 'Riyadh',
          destination_district: 'Al Olaya',
          cod_amount: 0,
          cod_currency: 'SAR',
          boxes_count: 1,
          active_task_count: 0,
        };
        return {
          rows: [
            resource === 'shipment_directory'
              ? { ...readbackRow, id: 'dir_create_readback_gate', shipment_id: 'shp_create_readback_gate' }
              : readbackRow,
          ],
          total: 1,
          page: 0,
          page_size: opts?.page_size ?? 100,
        };
      }
      if (resource === 'label_jobs') {
        labelJobReadbacks.push((opts?.filter ?? {}) as Record<string, unknown>);
        return {
          rows: [],
          total: 0,
          page: 0,
          page_size: opts?.page_size ?? 100,
        };
      }
      return realList(resource, opts);
    });
    createSpy.mockResolvedValueOnce({
      status: 'shipment_created',
      workflow_template_id: 'tpl_create_shipment',
      workflow_run_id: 'wfr_create_readback_gate',
      workflow_status: 'completed',
      correlation_id: 'cor_create_readback_gate',
      shipment_id: 'shp_create_readback_gate',
      tracking_number: 'SHP-CREATE-READBACK',
      recipient_id: 'rcp_cod',
      label_job_id: 'lj_create_readback_gate',
      address_workflow_run_id: 'wfr_create_readback_address',
      operation: 'inserted',
      dry_run: false,
    });

    try {
      renderWithProviders(<ShipmentsModule />, { capabilities: ['all'] });
      await user.click(await screen.findByRole('button', { name: /Create shipment/ }));
      await screen.findByText(/approved shipment creation workflow/i);
      const modal = document.querySelector('.modal') as HTMLElement;
      fireEvent.change(within(modal).getByPlaceholderText('e.g. EXAMPLEMARKET-99281'), {
        target: { value: 'CREATE-READBACK-001' },
      });
      await fillRequiredDestinationAddress(user, modal);

      gateReadback = true;
      await user.click(within(modal).getByRole('button', { name: /^Create$/ }));

      await waitFor(() => {
        expect(createSpy).toHaveBeenCalledTimes(1);
        expect(readbackStarted).toBe(true);
      });
      expect(document.querySelector('.modal')).toBe(modal);
      expect(window.location.search).toBe('');
      expect(getToasts().some((toast) => /Shipment and address created/i.test(toast.message))).toBe(false);

      await act(async () => {
        releaseReadback?.();
      });

      await waitFor(() => {
        expect(document.querySelector('.modal')).toBeNull();
        expect(window.location.search).toBe('?focus=shp_create_readback_gate');
        expect(screen.getAllByText(/SHP-CREATE-READBACK/).length).toBeGreaterThan(0);
      });
      await waitFor(() => {
        expect(labelJobReadbacks).toContainEqual(
          expect.objectContaining({
            shipment_id: 'shp_create_readback_gate',
          }),
        );
      });
      const createdShipmentDrawer = document.querySelector('.drawer') as HTMLElement;
      await user.click(within(createdShipmentDrawer).getByLabelText('Close'));
      await waitFor(() => {
        expect(document.querySelector('.drawer')).toBeNull();
        expect(window.location.search).toBe('');
      });
      expect(focusedIdentifierReadbacks).toBeGreaterThanOrEqual(2);
    } finally {
      rowSpy.mockRestore();
      listSpy.mockRestore();
    }
  }, 15000);

  it('keeps create modal open when backend-refreshed shipment readback is incomplete', async () => {
    const user = userEvent.setup();
    const listSpy = mockMinimalShipmentCreateCatalogs();
    const realRead = apiMod.ui_list_resource_v1;
    const rowSpy = vi.spyOn(apiMod, 'ui_list_resource_v1').mockImplementation(async (resource, opts) => {
      const identifier = (opts?.filter as { identifier?: string } | undefined)?.identifier;
      if (identifier === 'shp_readback_missing_directory' && resource === 'shipments') {
        return {
          rows: [
            {
              id: 'shp_readback_missing_directory',
              tracking_number: 'SHP-READBACK-MISSING-DIRECTORY',
              status: 'pending',
              service_type: 'delivery',
              client_reference_number: 'READBACK-MISSING-DIRECTORY-001',
            },
          ],
          total: 1,
          page: 0,
          page_size: opts?.page_size ?? 100,
        };
      }
      if (identifier === 'shp_readback_missing_directory' && resource === 'shipment_directory') {
        return {
          rows: [],
          total: 0,
          page: 0,
          page_size: opts?.page_size ?? 100,
        };
      }
      return realRead(resource, opts);
    });
    createSpy.mockResolvedValueOnce({
      status: 'shipment_created',
      workflow_template_id: 'tpl_create_shipment',
      workflow_run_id: 'wfr_readback_missing_directory',
      workflow_status: 'completed',
      correlation_id: 'cor_readback_missing_directory',
      shipment_id: 'shp_readback_missing_directory',
      tracking_number: 'SHP-READBACK-MISSING-DIRECTORY',
      recipient_id: 'rcp_cod',
      label_job_id: 'lj_readback_missing_directory',
      address_workflow_run_id: 'wfr_address_readback_missing_directory',
      operation: 'inserted',
      dry_run: false,
    });

    try {
      renderWithProviders(<ShipmentsModule />, { capabilities: ['all'] });
      await user.click(await screen.findByRole('button', { name: /Create shipment/ }));
      await screen.findByText(/approved shipment creation workflow/i);
      const modal = document.querySelector('.modal') as HTMLElement;
      fireEvent.change(within(modal).getByPlaceholderText('e.g. EXAMPLEMARKET-99281'), {
        target: { value: 'READBACK-MISSING-DIRECTORY-001' },
      });
      await fillRequiredDestinationAddress(user, modal);
      await user.click(within(modal).getByRole('button', { name: /^Create$/ }));

      expect(
        await within(modal).findByText(/Shipment could not be created\. Check the form and try again\./i),
      ).toBeInTheDocument();
      expect(createSpy).toHaveBeenCalledTimes(1);
      expect(document.querySelector('.modal')).toBe(modal);
      expect(document.querySelector('.drawer')).toBeNull();
      expect(window.location.pathname).toBe('/operate/shipments');
      expect(window.location.search).toBe('');
      expect(getToasts().some((toast) => /Shipment and address created/i.test(toast.message))).toBe(false);
      expect(telemetrySpy).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'ui.error',
          payload: expect.objectContaining({
            message: 'Created shipment did not appear in backend-refreshed shipment lists.',
            surface: 'operate.shipments.create',
            operation: 'manual_shipment_final_create',
          }),
        }),
        'console-v2',
      );
    } finally {
      rowSpy.mockRestore();
      listSpy.mockRestore();
    }
  }, 15000);

  it('keeps the create modal open after backend address failure and clears the error on address correction', async () => {
    const user = userEvent.setup();
    createSpy
      .mockRejectedValueOnce(
        new Error('ui_create_manual_shipment_intake_v1 address amendment failed: geocode_failed'),
      )
      .mockResolvedValueOnce({
        status: 'shipment_created',
        workflow_template_id: 'tpl_create_shipment',
        workflow_run_id: 'wfr_address_retry',
        workflow_status: 'completed',
        correlation_id: 'cor_address_retry',
        shipment_id: 'shp_address_retry',
        tracking_number: 'SHP-ADDRESS-RETRY',
        recipient_id: 'rcp_cod',
        label_job_id: 'lj_address_retry',
        address_workflow_run_id: 'wfr_address_retry_geocode',
        operation: 'inserted',
        dry_run: false,
      });
    const listSpy = mockMinimalShipmentCreateCatalogs();
    const readbackSpy = mockCreatedShipmentReadback({
      id: 'shp_address_retry',
      tracking_number: 'SHP-ADDRESS-RETRY',
      client_reference_number: 'ADDRESS-FAIL-001',
    });

    try {
      renderWithProviders(<ShipmentsModule />, { capabilities: ['all'] });
      await user.click(await screen.findByRole('button', { name: /Create shipment/ }));
      const modal = document.querySelector('.modal') as HTMLElement;
      fireEvent.change(within(modal).getByPlaceholderText('e.g. EXAMPLEMARKET-99281'), {
        target: { value: 'ADDRESS-FAIL-001' },
      });
      await fillRequiredDestinationAddress(user, modal, {
        line1: 'Ambiguous address tower',
        district: 'Unknown district',
        city: 'Riyadh',
      });
      await user.click(within(modal).getByRole('button', { name: /^Create$/ }));

      expect(
        await within(modal).findByText(
          /Address verification failed\. Check the destination address and try again\./i,
        ),
      ).toBeInTheDocument();
      expect(
        within(modal).queryByText(
          /ui_create_manual_shipment_intake_v1 address amendment failed: geocode_failed/i,
        ),
      ).not.toBeInTheDocument();
      expect(telemetrySpy).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'ui.error',
          payload: expect.objectContaining({
            message: 'ui_create_manual_shipment_intake_v1 address amendment failed: geocode_failed',
            surface: 'operate.shipments.create',
            operation: 'manual_shipment_final_create',
          }),
        }),
        'console-v2',
      );
      expect(document.querySelector('.modal')).toBe(modal);
      expect(window.location.pathname).toBe('/operate/shipments');
      expect(window.location.search).toBe('');

      fireEvent.change(within(modal).getByLabelText('Address line'), {
        target: { value: 'King Fahd Road Building 10 corrected' },
      });
      await waitFor(() => {
        expect(
          within(modal).queryByText(
            /Address verification failed\. Check the destination address and try again\./i,
          ),
        ).not.toBeInTheDocument();
      });
      await user.click(within(modal).getByRole('button', { name: /^Create$/ }));

      await waitFor(() => {
        expect(createSpy).toHaveBeenCalledTimes(2);
        expect(document.querySelector('.modal')).toBeNull();
      });
      expect(window.location.search).toBe('?focus=shp_address_retry');
    } finally {
      readbackSpy.mockRestore();
      listSpy.mockRestore();
    }
  }, 15000);

  it('keeps the create modal open after backend address policy rejection', async () => {
    const user = userEvent.setup();
    createSpy.mockRejectedValueOnce(
      new Error('ui_create_manual_shipment_intake_v1 address amendment failed: shipment_status_not_allowed'),
    );
    const listSpy = mockMinimalShipmentCreateCatalogs();

    try {
      renderWithProviders(<ShipmentsModule />, { capabilities: ['all'] });
      await user.click(await screen.findByRole('button', { name: /Create shipment/ }));
      const modal = document.querySelector('.modal') as HTMLElement;
      fireEvent.change(within(modal).getByPlaceholderText('e.g. EXAMPLEMARKET-99281'), {
        target: { value: 'ADDRESS-POLICY-REJECT-001' },
      });
      await fillRequiredDestinationAddress(user, modal, {
        line1: 'Policy blocked address',
        district: 'Al Olaya',
        city: 'Riyadh',
      });
      await user.click(within(modal).getByRole('button', { name: /^Create$/ }));

      expect(
        await within(modal).findByText(
          /Shipment creation is blocked by the current shipment state\. Check the shipment details and try again\./i,
        ),
      ).toBeInTheDocument();
      expect(
        within(modal).queryByText(
          /ui_create_manual_shipment_intake_v1 address amendment failed: shipment_status_not_allowed/i,
        ),
      ).not.toBeInTheDocument();
      expect(telemetrySpy).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'ui.error',
          payload: expect.objectContaining({
            message:
              'ui_create_manual_shipment_intake_v1 address amendment failed: shipment_status_not_allowed',
            surface: 'operate.shipments.create',
            operation: 'manual_shipment_final_create',
          }),
        }),
        'console-v2',
      );
      expect(document.querySelector('.modal')).toBe(modal);
      expect(window.location.pathname).toBe('/operate/shipments');
      expect(window.location.search).toBe('');
    } finally {
      listSpy.mockRestore();
    }
  }, 15000);

  it('opens an existing shipment when backend reuses a duplicate client reference', async () => {
    const user = userEvent.setup();
    const listSpy = mockMinimalShipmentCreateCatalogs();
    const realRead = apiMod.ui_list_resource_v1;
    const rowSpy = vi.spyOn(apiMod, 'ui_list_resource_v1').mockImplementation(async (resource, opts) => {
      if (resource === 'shipments' || resource === 'shipment_directory') {
        return {
          rows: [
            {
              id: 'shp_existing',
              tracking_number: 'SHP-EXISTING',
              status: 'pending',
              service_type: 'delivery',
              client_reference_number: 'DUPLICATE-CLIENT-REF-001',
              client_label: 'COD Client',
              sender_label: 'COD Sender',
              recipient_label: 'COD Recipient',
              destination_city: 'Riyadh',
              destination_district: 'Al Olaya',
              cod_amount: 91.75,
              cod_currency: 'SAR',
              boxes_count: 1,
              active_task_count: 0,
            },
          ],
          total: 1,
          page: 0,
          page_size: 100,
        };
      }
      return realRead(resource, opts);
    });
    createSpy.mockResolvedValueOnce({
      ok: true,
      status: 'manual_shipment_intake_reused',
      dry_run: false,
      recipient_mode: 'existing',
      recipient_id: 'rcp_cod',
      shipment_id: 'shp_existing',
      tracking_number: 'SHP-EXISTING',
      operation: 'reused_client_reference',
      duplicate_reused: true,
      decision_log_id: 'dlg_duplicate_ref',
      address_result: { skipped: true, reason: 'duplicate_reference_reuse' },
      label_result: { skipped: true, reason: 'duplicate_reference_reuse' },
    });

    try {
      renderWithProviders(<ShipmentsModule />, { capabilities: ['all'] });
      const headerBtn = await screen.findByRole('button', { name: /Create shipment/ });
      await user.click(headerBtn);
      await screen.findByText(/approved shipment creation workflow/i);
      const modal = document.querySelector('.modal') as HTMLElement;
      fireEvent.change(within(modal).getByLabelText('Client reference'), {
        target: { value: 'DUPLICATE-CLIENT-REF-001' },
      });
      await fillRequiredDestinationAddress(user, modal, {
        line1: 'Duplicate replay should not amend address',
        city: 'Riyadh',
      });
      await user.click(within(modal).getByRole('button', { name: /^Create$/ }));

      await waitFor(() => {
        expect(createSpy).toHaveBeenCalledTimes(1);
        expect(document.querySelector('.modal')).toBeNull();
        expect(window.location.search).toBe('?focus=shp_existing');
      });

      const toastMessages = getToasts()
        .map((toast) => toast.message)
        .join('\n');
      expect(toastMessages).toMatch(/Existing shipment opened/i);
      expect(toastMessages).toMatch(/duplicate client reference/i);
      expect(toastMessages).toMatch(/SHP-EXISTING/i);
      expect(toastMessages).not.toMatch(/Shipment and address created/i);
      expect(toastMessages).not.toMatch(/label queued/i);
      expect(await screen.findByRole('dialog', { name: /SHP-EXISTING/i })).toBeInTheDocument();
    } finally {
      rowSpy.mockRestore();
      listSpy.mockRestore();
    }
  });

  it('forwards dry_run=true on the preview path and keeps the modal open', async () => {
    const user = userEvent.setup();
    const listSpy = mockMinimalShipmentCreateCatalogs();
    createSpy.mockResolvedValueOnce({
      status: 'shipment_create_previewed',
      workflow_template_id: 'tpl_create_shipment',
      workflow_run_id: 'wfr_dry_run_preview',
      workflow_status: 'completed',
      correlation_id: 'cor_dry_run_preview',
      recipient_id: 'rcp_cod',
      dry_run: true,
    });
    try {
      renderWithProviders(<ShipmentsModule />, { capabilities: ['all'] });
      const headerBtn = await screen.findByRole('button', { name: /Create shipment/ });
      await user.click(headerBtn);
      await waitFor(() => {
        expect(document.querySelector('.modal')).not.toBeNull();
      });
      await screen.findByRole('button', { name: /Preview creation/ });
      const modal = document.querySelector('.modal') as HTMLElement;
      const refInput = within(modal).getByPlaceholderText('e.g. EXAMPLEMARKET-99281');
      fireEvent.change(refInput, { target: { value: 'EXAMPLEMARKET-DRYRUN' } });
      await fillRequiredDestinationAddress(user, modal);
      await user.click(within(modal).getByRole('button', { name: /Preview creation/ }));
      await waitFor(() => {
        expect(createSpy).toHaveBeenCalledTimes(1);
      });
      const [ctx] = createSpy.mock.calls[0] as [unknown];
      expect((ctx as { dry_run?: boolean })?.dry_run).toBe(true);
      expect(amendSpy).not.toHaveBeenCalled();
      // Modal is still mounted after preview.
      expect(document.querySelector('.modal')).not.toBeNull();
      const readback = await within(modal).findByTestId('shipment-create-preview-status');
      expect(within(readback).getByText(/^Preview$/i)).toBeInTheDocument();
      expect(within(readback).getByText('Ready')).toBeInTheDocument();
      expect(within(readback).getByText('Prepared')).toBeInTheDocument();
      expect(readback).not.toHaveTextContent('wfr_dry_run_preview');
      expect(readback).not.toHaveTextContent('cor_dry_run_preview');

      fireEvent.change(refInput, { target: { value: 'EXAMPLEMARKET-DRYRUN-EDITED' } });
      expect(within(modal).queryByTestId('shipment-create-preview-status')).not.toBeInTheDocument();
    } finally {
      listSpy.mockRestore();
    }
  });
});
