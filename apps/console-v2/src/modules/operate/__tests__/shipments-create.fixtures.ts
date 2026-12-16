import { afterEach, beforeEach, vi } from 'vitest';
import { fireEvent, within } from '@testing-library/react';
import type userEvent from '@testing-library/user-event';
import { clearToasts } from '@/components/toastStore';
import * as apiMod from '@/lib/api';

export let createSpy: ReturnType<typeof vi.spyOn> & {
  mock: { calls: unknown[][] };
  mockRestore: () => void;
};
export let amendSpy: ReturnType<typeof vi.spyOn> & {
  mock: { calls: unknown[][] };
  mockRestore: () => void;
};
export let telemetrySpy: ReturnType<typeof vi.spyOn> & {
  mock: { calls: unknown[][] };
  mockRestore: () => void;
};

export function installShipmentCreateMocks() {
  beforeEach(() => {
    window.history.pushState(null, '', '/operate/shipments');
    clearToasts();
    createSpy = vi.spyOn(apiMod, 'ui_create_shipment_v1').mockResolvedValue({
      status: 'shipment_created',
      workflow_template_id: 'tpl_create_shipment',
      workflow_run_id: 'wfr_test',
      workflow_status: 'completed',
      correlation_id: 'cor_test',
      shipment_id: 'shp_test',
      tracking_number: 'SHP-TEST',
      recipient_id: 'rcp_test',
      label_job_id: 'lj_test',
      address_workflow_run_id: 'wfr_address',
      operation: 'inserted',
      dry_run: false,
    }) as unknown as typeof createSpy;
    amendSpy = vi.spyOn(apiMod, 'shipment_amend_cancel_v1').mockResolvedValue({
      ok: true,
      workflow_template: 'tpl_update_address',
      workflow_run_id: 'wfr_address',
      started_via: 'start_workflow_run',
      canonical_entrypoint: 'progress_workflow_run',
      dry_run: false,
      diff: null,
      settings_resolution_id: 'srlv_address',
    }) as unknown as typeof amendSpy;
    telemetrySpy = vi.spyOn(apiMod, 'ui_log_event_v1').mockResolvedValue({
      ok: true,
      event_id: 'evt_shipment_create_error',
    } as never) as unknown as typeof telemetrySpy;
  });
  afterEach(() => {
    createSpy.mockRestore();
    amendSpy.mockRestore();
    telemetrySpy.mockRestore();
    clearToasts();
  });
}

export async function fillRequiredDestinationAddress(
  user: ReturnType<typeof userEvent.setup>,
  modal: HTMLElement,
  values: Partial<{
    line1: string;
    city: string;
    district: string;
    sa_short_code: string;
    latitude: string;
    longitude: string;
  }> = {},
) {
  void user;
  fireEvent.change(within(modal).getByLabelText('Address line'), {
    target: { value: values.line1 ?? 'King Fahd Road Building 10' },
  });
  if (values.district !== '') {
    fireEvent.change(within(modal).getByLabelText('District'), {
      target: { value: values.district ?? 'Al Olaya' },
    });
  }
  fireEvent.change(within(modal).getByLabelText('City'), {
    target: { value: values.city ?? 'Riyadh' },
  });
  if (values.sa_short_code != null) {
    fireEvent.change(within(modal).getByLabelText('Saudi short national address'), {
      target: { value: values.sa_short_code },
    });
  }
  if (values.latitude != null) {
    fireEvent.change(within(modal).getByLabelText('Latitude'), {
      target: { value: values.latitude },
    });
  }
  if (values.longitude != null) {
    fireEvent.change(within(modal).getByLabelText('Longitude'), {
      target: { value: values.longitude },
    });
  }
}

export function mockMinimalShipmentCreateCatalogs(
  options: {
    senders?: Array<{
      id: string;
      sender_id?: string;
      name: string;
      client_id?: string | null;
      status?: string | null;
    }>;
    offerings?: Array<{
      id: string;
      is_active: boolean;
      is_active_window?: boolean | null;
      is_archived?: boolean | null;
      is_draft?: boolean | null;
      display_name?: string | null;
      base_price?: number | null;
      currency?: string | null;
      metadata?: { display?: { name?: string | null } };
    }>;
  } = {},
) {
  const realList = apiMod.ui_list_resource_complete;
  return vi.spyOn(apiMod, 'ui_list_resource_complete').mockImplementation(async (resource, opts) => {
    if (resource === 'clients') {
      return { rows: [{ id: 'cl_cod', name: 'COD Client' }], total: 1, page: 0, page_size: 100 };
    }
    if (resource === 'sender_summary' || resource === 'senders') {
      return {
        rows: options.senders ?? [
          {
            id: 'snd_cod',
            sender_id: 'snd_cod',
            name: 'COD Sender',
            client_id: 'cl_cod',
            status: 'active',
          },
        ],
        total: options.senders?.length ?? 1,
        page: 0,
        page_size: 100,
      };
    }
    if (resource === 'recipients') {
      return {
        rows: [
          {
            id: 'rcp_cod',
            name: 'COD Recipient',
            client_id: 'cl_cod',
            phone_number: '+12025550123',
            external_id: 'COD-RCP',
          },
        ],
        total: 1,
        page: 0,
        page_size: 100,
      };
    }
    if (resource === 'service_offering_directory') {
      return {
        rows: options.offerings ?? [
          {
            id: 'sof_cod',
            is_active: true,
            is_active_window: true,
            is_archived: false,
            is_draft: false,
            display_name: 'COD Express',
            base_price: 30,
            currency: 'SAR',
          },
        ],
        total: options.offerings?.length ?? 1,
        page: 0,
        page_size: 100,
      };
    }
    return realList(resource, opts);
  });
}

export function mockShipmentTableRows() {
  const realList = apiMod.ui_list_resource_v1;
  return vi.spyOn(apiMod, 'ui_list_resource_v1').mockImplementation(async (resource, opts) => {
    if (resource === 'shipments' || resource === 'shipment_directory') {
      return {
        rows: [
          {
            id: 'shp_bulk_1',
            tracking_number: '2600BULK1',
            status: 'pending',
            service_type: 'delivery',
            client_reference_number: 'BULK-ORDER-001',
            client_label: 'Bulk Client',
            sender_label: 'Bulk Sender',
            recipient_label: 'Bulk Recipient',
            destination_city: 'Riyadh',
            destination_district: 'Al Olaya',
            cod_amount: 100,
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
    return realList(resource, opts);
  });
}

export function mockCreatedShipmentReadback(
  row: {
    id?: string;
    tracking_number?: string;
    client_reference_number?: string;
  } = {},
) {
  const realList = apiMod.ui_list_resource_v1;
  const readbackRow = {
    id: row.id ?? 'shp_test',
    tracking_number: row.tracking_number ?? 'SHP-TEST',
    status: 'pending',
    service_type: 'delivery',
    client_reference_number: row.client_reference_number ?? 'EXAMPLEMARKET-TEST-001',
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
  return vi.spyOn(apiMod, 'ui_list_resource_v1').mockImplementation(async (resource, opts) => {
    if (resource === 'shipments' || resource === 'shipment_directory') {
      return {
        rows: [readbackRow],
        total: 1,
        page: 0,
        page_size: opts?.page_size ?? 100,
      };
    }
    return realList(resource, opts);
  });
}
