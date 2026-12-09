import { describe, it, expect, vi } from 'vitest';
import {
  installShipmentCreateMocks,
  createSpy,
  amendSpy,
  fillRequiredDestinationAddress,
  mockMinimalShipmentCreateCatalogs,
  mockCreatedShipmentReadback,
} from './shipments-create.fixtures';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { renderWithProviders } from '@/test/render';
import { getToasts } from '@/components/toastStore';
import { ShipmentsModule } from '@/modules/operate/shipments';
import userEvent from '@testing-library/user-event';
import * as apiMod from '@/lib/api';

describe('ShipmentsModule · Create-shipment composer', () => {
  installShipmentCreateMocks();

  it('keeps sender and recipient choices scoped to the selected client before submit', async () => {
    const user = userEvent.setup();
    const realList = apiMod.ui_list_resource_complete;
    const listSpy = vi
      .spyOn(apiMod, 'ui_list_resource_complete')
      .mockImplementation(async (resource, opts) => {
        const filter = (opts?.filter ?? {}) as Record<string, string>;
        if (resource === 'clients') {
          return {
            rows: [
              { id: 'cl_launch_a', name: 'Launch Client A' },
              { id: 'cl_launch_b', name: 'Launch Client B' },
            ],
            total: 2,
            page: 0,
            page_size: 100,
          };
        }
        if (resource === 'sender_summary' || resource === 'senders') {
          const allSenders = [
            {
              id: 'snd_launch_a',
              sender_id: 'snd_launch_a',
              name: 'Launch Sender A',
              client_id: 'cl_launch_a',
            },
            {
              id: 'snd_launch_b',
              sender_id: 'snd_launch_b',
              name: 'Launch Sender B',
              client_id: 'cl_launch_b',
            },
          ];
          const rows = filter.client_id
            ? allSenders.filter((sender) => sender.client_id === filter.client_id)
            : allSenders;
          return { rows, total: rows.length, page: 0, page_size: 100 };
        }
        if (resource === 'recipients') {
          const allRecipients = [
            { id: 'rcp_launch_a', name: 'Launch Recipient A', client_id: 'cl_launch_a' },
            { id: 'rcp_launch_b', name: 'Launch Recipient B', client_id: 'cl_launch_b' },
          ];
          const rows = filter.client_id
            ? allRecipients.filter((recipient) => recipient.client_id === filter.client_id)
            : allRecipients;
          return { rows, total: rows.length, page: 0, page_size: 100 };
        }
        if (resource === 'service_offering_directory') {
          return {
            rows: [
              {
                id: 'sof_launch',
                is_active: true,
                is_active_window: true,
                is_archived: false,
                is_draft: false,
                display_name: 'Launch Express',
                base_price: 25,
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
    const readbackSpy = mockCreatedShipmentReadback({
      id: 'shp_test',
      tracking_number: 'SHP-TEST',
      client_reference_number: 'INLINE-RCP-ORDER-001',
    });

    try {
      renderWithProviders(<ShipmentsModule />, { capabilities: ['all'] });
      const headerBtn = await screen.findByRole('button', { name: /Create shipment/ });
      await user.click(headerBtn);
      await screen.findByText(/approved shipment creation workflow/i);
      const modal = document.querySelector('.modal') as HTMLElement;
      const clientSelect = within(modal).getByLabelText('Client') as HTMLSelectElement;
      const senderSelect = within(modal).getByLabelText('Sender') as HTMLSelectElement;
      const recipientSelect = within(modal).getByLabelText('Recipient') as HTMLSelectElement;

      await waitFor(() => {
        expect(clientSelect.value).toBe('cl_launch_a');
        expect(senderSelect.value).toBe('snd_launch_a');
        expect(recipientSelect.value).toBe('rcp_launch_a');
      });

      await user.selectOptions(clientSelect, 'cl_launch_b');

      await waitFor(() => {
        expect(senderSelect.value).toBe('snd_launch_b');
        expect(recipientSelect.value).toBe('rcp_launch_b');
      });
      expect(Array.from(senderSelect.options).map((option) => option.value)).toEqual(['snd_launch_b']);
      expect(Array.from(recipientSelect.options).map((option) => option.value)).toEqual(['rcp_launch_b']);

      const refInput = within(modal).getByPlaceholderText('e.g. EXAMPLEMARKET-99281');
      fireEvent.change(refInput, { target: { value: 'LAUNCH-CLIENT-B-001' } });
      await fillRequiredDestinationAddress(user, modal);
      await user.click(within(modal).getByRole('button', { name: /^Create$/ }));

      await waitFor(() => {
        expect(createSpy).toHaveBeenCalledTimes(1);
      });
      const [ctx] = createSpy.mock.calls[0] as [unknown];
      expect(ctx).toMatchObject({
        client_id: 'cl_launch_b',
        sender_id: 'snd_launch_b',
        recipient_id: 'rcp_launch_b',
        client_reference_number: 'LAUNCH-CLIENT-B-001',
      });
    } finally {
      readbackSpy.mockRestore();
      listSpy.mockRestore();
    }
  });

  it('sends a missing recipient, destination address, and label request in one shipment intake envelope', async () => {
    const user = userEvent.setup();
    const recipientCreateSpy = vi.spyOn(apiMod, 'recipient_create_v1').mockResolvedValue({
      ok: true,
      recipient_id: 'rcp_inline_created',
      correlation_id: 'cor_recipient_inline',
      settings_resolution_id: 'srlv_recipient_inline',
    });
    const realList = apiMod.ui_list_resource_complete;
    const listSpy = vi
      .spyOn(apiMod, 'ui_list_resource_complete')
      .mockImplementation(async (resource, opts) => {
        if (resource === 'clients') {
          return {
            rows: [{ id: 'cl_launch_inline', name: 'Launch Inline Client' }],
            total: 1,
            page: 0,
            page_size: 100,
          };
        }
        if (resource === 'sender_summary' || resource === 'senders') {
          return {
            rows: [
              {
                id: 'snd_launch_inline',
                sender_id: 'snd_launch_inline',
                name: 'Launch Inline Sender',
                client_id: 'cl_launch_inline',
              },
            ],
            total: 1,
            page: 0,
            page_size: 100,
          };
        }
        if (resource === 'recipients') {
          return { rows: [], total: 0, page: 0, page_size: 100 };
        }
        if (resource === 'service_offering_directory') {
          return {
            rows: [
              {
                id: 'sof_launch_inline',
                is_active: true,
                is_active_window: true,
                is_archived: false,
                is_draft: false,
                display_name: 'Launch Inline Express',
                base_price: 30,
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
    const readbackSpy = mockCreatedShipmentReadback({
      id: 'shp_test',
      tracking_number: 'SHP-TEST',
      client_reference_number: 'INLINE-RCP-ORDER-001',
    });

    try {
      renderWithProviders(<ShipmentsModule />, { capabilities: ['all'] });
      const headerBtn = await screen.findByRole('button', { name: /Create shipment/ });
      await user.click(headerBtn);
      await screen.findByText(/approved shipment creation workflow/i);
      const modal = document.querySelector('.modal') as HTMLElement;
      await user.click(within(modal).getByRole('button', { name: /New recipient/i }));

      fireEvent.change(within(modal).getByLabelText('Recipient name'), {
        target: { value: 'Inline Recipient' },
      });
      fireEvent.change(within(modal).getByLabelText('Recipient phone'), {
        target: { value: '+966500001111' },
      });
      fireEvent.change(within(modal).getByLabelText('Recipient email'), {
        target: { value: 'inline.recipient@example.com' },
      });
      fireEvent.change(within(modal).getByLabelText('Recipient external ID'), {
        target: { value: 'EXT-RCP-INLINE' },
      });
      await user.selectOptions(within(modal).getByLabelText('Language'), 'ar');
      await user.selectOptions(within(modal).getByLabelText('Channel'), 'whatsapp');
      fireEvent.change(within(modal).getByLabelText('Quiet from'), {
        target: { value: '22:00' },
      });
      fireEvent.change(within(modal).getByLabelText('Quiet to'), {
        target: { value: '08:00' },
      });
      fireEvent.change(within(modal).getByPlaceholderText('e.g. EXAMPLEMARKET-99281'), {
        target: { value: 'INLINE-RCP-ORDER-001' },
      });
      await fillRequiredDestinationAddress(user, modal, {
        line1: 'Inline recipient villa 7',
        district: 'Al Yasmin',
        city: 'Riyadh',
      });
      fireEvent.change(within(modal).getByLabelText('Promised date'), {
        target: { value: '2026-05-07' },
      });
      await user.click(within(modal).getByRole('button', { name: /^Create$/ }));

      await waitFor(() => {
        expect(recipientCreateSpy).not.toHaveBeenCalled();
        expect(createSpy).toHaveBeenCalledTimes(1);
      });
      const [shipmentPayload] = createSpy.mock.calls[0] as [Record<string, unknown>];
      expect(shipmentPayload).toMatchObject({
        client_id: 'cl_launch_inline',
        sender_id: 'snd_launch_inline',
        recipient_id: undefined,
        new_recipient: expect.objectContaining({
          name: 'Inline Recipient',
          phone_number: '+966500001111',
          email: 'inline.recipient@example.com',
          external_id: 'EXT-RCP-INLINE',
          preferred_language: 'ar',
          preferred_comm_channel: 'whatsapp',
          quiet_hours_start: '22:00',
          quiet_hours_end: '08:00',
        }),
        destination_address: expect.objectContaining({
          line1: 'Inline recipient villa 7',
          district: 'Al Yasmin',
          city: 'Riyadh',
        }),
        client_reference_number: 'INLINE-RCP-ORDER-001',
        promised_delivery_date: '2026-05-07',
        dry_run: false,
      });
      expect(getToasts().some((toast) => /label queued/i.test(toast.message))).toBe(true);
      expect(amendSpy).not.toHaveBeenCalled();
    } finally {
      readbackSpy.mockRestore();
      recipientCreateSpy.mockRestore();
      listSpy.mockRestore();
    }
  }, 15000);

  it('makes an inline-created recipient selectable in the next shipment create flow without reload', async () => {
    const user = userEvent.setup();
    const inlineRecipient = {
      id: 'rcp_inline_refetch',
      name: 'Inline Refetch Recipient',
      client_id: 'cl_inline_refetch',
      phone_number: '+966500009901',
      external_id: 'EXT-INLINE-REFETCH',
    };
    let recipientRows: Array<Record<string, unknown>> = [];
    createSpy.mockImplementation(async () => {
      recipientRows = [inlineRecipient];
      return {
        status: 'shipment_created',
        workflow_template_id: 'tpl_create_shipment',
        workflow_run_id: 'wfr_inline_refetch',
        workflow_status: 'completed',
        correlation_id: 'cor_inline_refetch',
        shipment_id: 'shp_inline_refetch',
        tracking_number: 'SHP-INLINE-REFETCH',
        recipient_id: inlineRecipient.id,
        label_job_id: 'lj_inline_refetch',
        address_workflow_run_id: 'wfr_address_inline_refetch',
        operation: 'inserted',
        dry_run: false,
      };
    });
    const realList = apiMod.ui_list_resource_complete;
    const listSpy = vi
      .spyOn(apiMod, 'ui_list_resource_complete')
      .mockImplementation(async (resource, opts) => {
        if (resource === 'clients') {
          return {
            rows: [{ id: 'cl_inline_refetch', name: 'Inline Refetch Client' }],
            total: 1,
            page: 0,
            page_size: 100,
          };
        }
        if (resource === 'sender_summary' || resource === 'senders') {
          return {
            rows: [
              {
                id: 'snd_inline_refetch',
                sender_id: 'snd_inline_refetch',
                name: 'Inline Refetch Sender',
                client_id: 'cl_inline_refetch',
              },
            ],
            total: 1,
            page: 0,
            page_size: 100,
          };
        }
        if (resource === 'recipients') {
          return { rows: recipientRows, total: recipientRows.length, page: 0, page_size: 100 };
        }
        if (resource === 'service_offering_directory') {
          return {
            rows: [
              {
                id: 'sof_inline_refetch',
                is_active: true,
                is_active_window: true,
                is_archived: false,
                is_draft: false,
                display_name: 'Inline Refetch Express',
                base_price: 30,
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
    const readbackSpy = mockCreatedShipmentReadback({
      id: 'shp_inline_refetch',
      tracking_number: 'SHP-INLINE-REFETCH',
      client_reference_number: 'INLINE-REFETCH-ORDER-001',
    });

    try {
      renderWithProviders(<ShipmentsModule />, { capabilities: ['all'] });
      await user.click(await screen.findByRole('button', { name: /Create shipment/ }));
      let modal = document.querySelector('.modal') as HTMLElement;
      await user.click(within(modal).getByRole('button', { name: /New recipient/i }));
      fireEvent.change(within(modal).getByLabelText('Recipient name'), {
        target: { value: inlineRecipient.name },
      });
      fireEvent.change(within(modal).getByLabelText('Recipient phone'), {
        target: { value: inlineRecipient.phone_number },
      });
      fireEvent.change(within(modal).getByLabelText('Recipient external ID'), {
        target: { value: inlineRecipient.external_id },
      });
      fireEvent.change(within(modal).getByPlaceholderText('e.g. EXAMPLEMARKET-99281'), {
        target: { value: 'INLINE-REFETCH-ORDER-001' },
      });
      await fillRequiredDestinationAddress(user, modal, {
        line1: 'Inline refetch address',
        district: 'Al Malqa',
        city: 'Riyadh',
      });
      await user.click(within(modal).getByRole('button', { name: /^Create$/ }));

      await waitFor(() => {
        expect(createSpy).toHaveBeenCalledTimes(1);
        expect(document.querySelector('.modal')).toBeNull();
      });
      expect(window.location.pathname).toBe('/operate/shipments');
      await waitFor(() => {
        expect(document.querySelector('.drawer')?.textContent).toContain('SHP-INLINE-REFETCH');
      });
      const createdShipmentDrawer = document.querySelector('.drawer') as HTMLElement;
      await user.click(within(createdShipmentDrawer).getByLabelText('Close'));
      await waitFor(() => {
        expect(document.querySelector('.drawer')).toBeNull();
      });
      expect(window.location.pathname).toBe('/operate/shipments');

      await user.click(await screen.findByRole('button', { name: /Create shipment/ }));
      modal = document.querySelector('.modal') as HTMLElement;
      await user.type(within(modal).getByLabelText('Find recipient'), 'Inline Refetch');
      const recipientSelect = within(modal).getByLabelText('Recipient') as HTMLSelectElement;

      await waitFor(() => {
        expect(Array.from(recipientSelect.options).map((option) => option.value)).toContain(
          inlineRecipient.id,
        );
      });
      expect(recipientSelect.value).toBe(inlineRecipient.id);
      expect(
        Array.from(recipientSelect.options).some((option) =>
          option.textContent?.includes(inlineRecipient.name),
        ),
      ).toBe(true);
      expect(window.location.pathname).toBe('/operate/shipments');
    } finally {
      readbackSpy.mockRestore();
      listSpy.mockRestore();
    }
  }, 15000);

  it('allows dry-run preview with a new recipient without creating the recipient separately', async () => {
    const user = userEvent.setup();
    const recipientCreateSpy = vi
      .spyOn(apiMod, 'recipient_create_v1')
      .mockResolvedValue({
        ok: true,
        recipient_id: 'rcp_should_not_create',
        correlation_id: 'corr_preview_inline',
      });
    const realList = apiMod.ui_list_resource_complete;
    const listSpy = vi
      .spyOn(apiMod, 'ui_list_resource_complete')
      .mockImplementation(async (resource, opts) => {
        if (resource === 'clients') {
          return {
            rows: [{ id: 'cl_preview_inline', name: 'Preview Inline Client' }],
            total: 1,
            page: 0,
            page_size: 100,
          };
        }
        if (resource === 'sender_summary' || resource === 'senders') {
          return {
            rows: [
              {
                id: 'snd_preview_inline',
                sender_id: 'snd_preview_inline',
                name: 'Preview Inline Sender',
                client_id: 'cl_preview_inline',
              },
            ],
            total: 1,
            page: 0,
            page_size: 100,
          };
        }
        if (resource === 'recipients') {
          return { rows: [], total: 0, page: 0, page_size: 100 };
        }
        if (resource === 'service_offering_directory') {
          return {
            rows: [
              {
                id: 'sof_preview_inline',
                is_active: true,
                is_active_window: true,
                is_archived: false,
                is_draft: false,
                display_name: 'Preview Inline Express',
                base_price: 30,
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

    try {
      renderWithProviders(<ShipmentsModule />, { capabilities: ['all'] });
      const headerBtn = await screen.findByRole('button', { name: /Create shipment/ });
      await user.click(headerBtn);
      await screen.findByText(/approved shipment creation workflow/i);
      const modal = document.querySelector('.modal') as HTMLElement;
      await user.click(within(modal).getByRole('button', { name: /New recipient/i }));
      fireEvent.change(within(modal).getByLabelText('Recipient name'), {
        target: { value: 'Preview Recipient' },
      });
      fireEvent.change(within(modal).getByLabelText('Recipient phone'), {
        target: { value: '+12025550123' },
      });
      fireEvent.change(within(modal).getByPlaceholderText('e.g. EXAMPLEMARKET-99281'), {
        target: { value: 'INLINE-RCP-PREVIEW-001' },
      });
      await fillRequiredDestinationAddress(user, modal, {
        line1: 'Preview recipient tower 4',
        district: 'Al Malqa',
        city: 'Riyadh',
      });
      await user.click(within(modal).getByRole('button', { name: /Preview creation/ }));

      await waitFor(() => {
        expect(createSpy).toHaveBeenCalledTimes(1);
      });
      const [payload] = createSpy.mock.calls[0] as [Record<string, unknown>];
      expect(payload).toMatchObject({
        client_id: 'cl_preview_inline',
        sender_id: 'snd_preview_inline',
        dry_run: true,
        new_recipient: expect.objectContaining({
          name: 'Preview Recipient',
          phone_number: '+12025550123',
        }),
        destination_address: expect.objectContaining({
          line1: 'Preview recipient tower 4',
          city: 'Riyadh',
        }),
      });
      expect(recipientCreateSpy).not.toHaveBeenCalled();
      expect(amendSpy).not.toHaveBeenCalled();
      expect(document.querySelector('.modal')).not.toBeNull();
    } finally {
      recipientCreateSpy.mockRestore();
      listSpy.mockRestore();
    }
  }, 15000);

  it('rejects non-E.164 phone numbers for inline new recipients before shipment creation', async () => {
    const user = userEvent.setup();
    const listSpy = mockMinimalShipmentCreateCatalogs();
    try {
      renderWithProviders(<ShipmentsModule />, { capabilities: ['all'] });
      const headerBtn = await screen.findByRole('button', { name: /Create shipment/ });
      await user.click(headerBtn);
      await screen.findByText(/approved shipment creation workflow/i);
      const modal = document.querySelector('.modal') as HTMLElement;
      await user.click(within(modal).getByRole('button', { name: /New recipient/i }));
      fireEvent.change(within(modal).getByLabelText('Recipient name'), {
        target: { value: 'Invalid Inline Recipient' },
      });
      fireEvent.change(within(modal).getByLabelText('Recipient phone'), { target: { value: 'not-a-phone' } });
      fireEvent.change(within(modal).getByPlaceholderText('e.g. EXAMPLEMARKET-99281'), {
        target: { value: 'INLINE-RCP-INVALID-PHONE' },
      });
      await fillRequiredDestinationAddress(user, modal);
      await user.click(within(modal).getByRole('button', { name: /^Create$/ }));

      expect(createSpy).not.toHaveBeenCalled();
      expect(await within(modal).findByText(/Recipient phone must be in E\.164 format/i)).toBeInTheDocument();
    } finally {
      listSpy.mockRestore();
    }
  });

  it('detects a duplicate new-recipient phone and lets the operator reuse the existing recipient', async () => {
    const user = userEvent.setup();
    const realList = apiMod.ui_list_resource_complete;
    const listSpy = vi
      .spyOn(apiMod, 'ui_list_resource_complete')
      .mockImplementation(async (resource, opts) => {
        if (resource === 'clients') {
          return {
            rows: [{ id: 'cl_duplicate', name: 'Duplicate Client' }],
            total: 1,
            page: 0,
            page_size: 100,
          };
        }
        if (resource === 'sender_summary' || resource === 'senders') {
          return {
            rows: [
              {
                id: 'snd_duplicate',
                sender_id: 'snd_duplicate',
                name: 'Duplicate Sender',
                client_id: 'cl_duplicate',
              },
            ],
            total: 1,
            page: 0,
            page_size: 100,
          };
        }
        if (resource === 'recipients') {
          return {
            rows: [
              {
                id: 'rcp_first',
                name: 'First Recipient Should Not Be Selected',
                client_id: 'cl_duplicate',
                phone_number: '+966500002222',
                external_id: 'EXT-FIRST',
              },
              {
                id: 'rcp_duplicate',
                name: 'Existing Duplicate Recipient',
                client_id: 'cl_duplicate',
                phone_number: '+966500001111',
                external_id: 'EXT-DUPLICATE',
              },
            ],
            total: 1,
            page: 0,
            page_size: 100,
          };
        }
        if (resource === 'service_offering_directory') {
          return {
            rows: [
              {
                id: 'sof_duplicate',
                is_active: true,
                is_active_window: true,
                is_archived: false,
                is_draft: false,
                display_name: 'Duplicate Express',
                base_price: 30,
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

    try {
      renderWithProviders(<ShipmentsModule />, { capabilities: ['all'] });
      const headerBtn = await screen.findByRole('button', { name: /Create shipment/ });
      await user.click(headerBtn);
      await screen.findByText(/approved shipment creation workflow/i);
      const modal = document.querySelector('.modal') as HTMLElement;
      await user.click(within(modal).getByRole('button', { name: /New recipient/i }));
      fireEvent.change(within(modal).getByLabelText('Recipient name'), {
        target: { value: 'Duplicate Draft' },
      });
      fireEvent.change(within(modal).getByLabelText('Recipient phone'), {
        target: { value: '+966 50 000 1111' },
      });
      expect(await within(modal).findByText(/Existing recipient match/i)).toBeInTheDocument();

      await user.click(within(modal).getByRole('button', { name: /Use existing/i }));
      const recipientSelect = within(modal).getByLabelText('Recipient') as HTMLSelectElement;
      await waitFor(() => {
        expect(recipientSelect.value).toBe('rcp_duplicate');
      });
      expect(recipientSelect.selectedOptions[0]?.textContent).toContain('Existing Duplicate Recipient');
      expect(recipientSelect.selectedOptions[0]?.textContent).not.toContain(
        'First Recipient Should Not Be Selected',
      );
      fireEvent.change(within(modal).getByPlaceholderText('e.g. EXAMPLEMARKET-99281'), {
        target: { value: 'DUPLICATE-RCP-ORDER-001' },
      });
      await fillRequiredDestinationAddress(user, modal, {
        line1: 'Duplicate recipient office',
        city: 'Riyadh',
      });
      await user.click(within(modal).getByRole('button', { name: /^Create$/ }));

      await waitFor(() => {
        expect(createSpy).toHaveBeenCalledTimes(1);
      });
      const [payload] = createSpy.mock.calls[0] as [Record<string, unknown>];
      expect(payload).toMatchObject({
        client_id: 'cl_duplicate',
        sender_id: 'snd_duplicate',
        recipient_id: 'rcp_duplicate',
        new_recipient: null,
        client_reference_number: 'DUPLICATE-RCP-ORDER-001',
      });
    } finally {
      listSpy.mockRestore();
    }
  });

  it('searches the complete recipient catalog before submitting an existing recipient', async () => {
    const user = userEvent.setup();
    const realList = apiMod.ui_list_resource_complete;
    const listSpy = vi
      .spyOn(apiMod, 'ui_list_resource_complete')
      .mockImplementation(async (resource, opts) => {
        if (resource === 'clients') {
          return { rows: [{ id: 'cl_rich', name: 'Rich Catalog Client' }], total: 1, page: 0, page_size: 1 };
        }
        if (resource === 'sender_summary' || resource === 'senders') {
          return {
            rows: [
              {
                id: 'snd_rich',
                sender_id: 'snd_rich',
                name: 'Rich Catalog Sender',
                client_id: 'cl_rich',
              },
            ],
            total: 1,
            page: 0,
            page_size: 1,
          };
        }
        if (resource === 'recipients') {
          return {
            rows: [
              {
                id: 'rcp_first',
                name: 'First Visible Recipient',
                client_id: 'cl_rich',
                phone_number: '+12025550123',
                external_id: 'EXT-FIRST',
              },
              {
                id: 'rcp_far',
                name: 'Rare Search Recipient',
                client_id: 'cl_rich',
                phone_number: '+12025550123',
                external_id: 'EXT-RARE',
              },
            ],
            total: 2,
            page: 0,
            page_size: 2,
          };
        }
        if (resource === 'service_offering_directory') {
          return {
            rows: [
              {
                id: 'sof_rich',
                is_active: true,
                is_active_window: true,
                is_archived: false,
                is_draft: false,
                display_name: 'Rich Express',
                base_price: 30,
                currency: 'SAR',
              },
            ],
            total: 1,
            page: 0,
            page_size: 1,
          };
        }
        return realList(resource, opts);
      });

    try {
      renderWithProviders(<ShipmentsModule />, { capabilities: ['all'] });
      const headerBtn = await screen.findByRole('button', { name: /Create shipment/ });
      await user.click(headerBtn);
      await screen.findByText(/approved shipment creation workflow/i);
      const modal = document.querySelector('.modal') as HTMLElement;
      await user.type(within(modal).getByLabelText('Find recipient'), 'rare');
      await user.selectOptions(within(modal).getByLabelText('Recipient'), 'rcp_far');
      fireEvent.change(within(modal).getByPlaceholderText('e.g. EXAMPLEMARKET-99281'), {
        target: { value: 'RICH-RCP-ORDER-001' },
      });
      await fillRequiredDestinationAddress(user, modal, {
        line1: 'Rich recipient office',
        city: 'Riyadh',
      });
      await user.click(within(modal).getByRole('button', { name: /^Create$/ }));

      await waitFor(() => {
        expect(createSpy).toHaveBeenCalledTimes(1);
      });
      const [payload] = createSpy.mock.calls[0] as [Record<string, unknown>];
      expect(payload).toMatchObject({
        client_id: 'cl_rich',
        sender_id: 'snd_rich',
        recipient_id: 'rcp_far',
        new_recipient: null,
        client_reference_number: 'RICH-RCP-ORDER-001',
      });
      expect(listSpy).toHaveBeenCalledWith(
        'recipients',
        expect.objectContaining({ filter: { organization_id: 'org_rashed' } }),
      );
    } finally {
      listSpy.mockRestore();
    }
  }, 15000);

  it('requires recipient-write permission for inline-recipient preview and create', async () => {
    const user = userEvent.setup();
    const realList = apiMod.ui_list_resource_complete;
    const listSpy = vi
      .spyOn(apiMod, 'ui_list_resource_complete')
      .mockImplementation(async (resource, opts) => {
        if (resource === 'clients') {
          return {
            rows: [{ id: 'cl_no_recipient_write', name: 'Permission Client' }],
            total: 1,
            page: 0,
            page_size: 1,
          };
        }
        if (resource === 'sender_summary' || resource === 'senders') {
          return {
            rows: [
              {
                id: 'snd_no_recipient_write',
                sender_id: 'snd_no_recipient_write',
                name: 'Permission Sender',
                client_id: 'cl_no_recipient_write',
              },
            ],
            total: 1,
            page: 0,
            page_size: 1,
          };
        }
        if (resource === 'recipients') {
          return { rows: [], total: 0, page: 0, page_size: 0 };
        }
        if (resource === 'service_offering_directory') {
          return {
            rows: [
              {
                id: 'sof_no_recipient_write',
                is_active: true,
                is_active_window: true,
                is_archived: false,
                is_draft: false,
                display_name: 'Permission Express',
                base_price: 30,
                currency: 'SAR',
              },
            ],
            total: 1,
            page: 0,
            page_size: 1,
          };
        }
        return realList(resource, opts);
      });

    try {
      renderWithProviders(<ShipmentsModule />, {
        capabilities: ['shipments.read', 'shipments.write', 'recipients.read'],
      });
      const headerBtn = await screen.findByRole('button', { name: /Create shipment/ });
      await user.click(headerBtn);
      await screen.findByText(/approved shipment creation workflow/i);
      const modal = document.querySelector('.modal') as HTMLElement;

      expect(await within(modal).findByLabelText('Recipient name')).toBeInTheDocument();
      expect(within(modal).getAllByText(/Recipient Update permission required/i).length).toBeGreaterThan(0);
      expect(within(modal).getByRole('button', { name: /Preview creation/ })).toBeDisabled();
      expect(
        within(modal).getByRole('button', { name: /^Create Recipient Update permission required$/ }),
      ).toBeDisabled();
      expect(createSpy).not.toHaveBeenCalled();
    } finally {
      listSpy.mockRestore();
    }
  });
});
