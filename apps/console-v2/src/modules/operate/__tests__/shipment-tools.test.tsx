// Shipment panel tools: proof files, fields edited in place, and the return request, against the server contracts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/render';
import { findUntranslated } from '@/test/helpers/untranslated';
import { subscribeToasts } from '@/components/toastStore';
import * as api from '@/lib/api';
import * as ds from '@/lib/data-source';
import { CAP } from '@/lib/capabilities';
import ar from '@/lib/seed-raw/i18n/areas/ar/shipment-tools';
import arShipments from '@/lib/seed-raw/i18n/areas/ar/shipments';
import en from '@/lib/seed-raw/i18n/areas/en/shipment-tools';
import * as supabase from '@/lib/supabase';
import { EvidenceTab } from '../shipment-tabs';
import { ShipmentFields, parseFieldValue } from '../shipment-fields';
import { ShipmentReturnButton } from '../shipment-return-button';
import type { Shipment } from '../shipments';

type Reply = { data?: unknown; error?: { message: string; code?: string } | null };
const SHIPMENT = {
  id: 'shp_1',
  tracking_number: 'TRK-1',
  status: 'pending',
  service_type: 'standard',
  special_instructions: 'Ring twice',
  declared_value: 100,
  cod_currency: 'SAR',
} as unknown as Shipment;

/** Answers live RPCs by name and records the arguments of each call. */
function live(replies: Record<string, Reply | ((args: Record<string, unknown>) => Reply)>, invoke = vi.fn()) {
  const calls: Array<[string, Record<string, unknown>]> = [];
  const rpc = vi.fn(async (name: string, args: Record<string, unknown> = {}) => {
    calls.push([name, args]);
    const reply = replies[name];
    const { data = null, error = null } = (typeof reply === 'function' ? reply(args) : reply) ?? {
      data: { items: [], total: 0 },
    };
    return { data, error };
  });
  vi.spyOn(supabase, 'getSupabaseClient').mockReturnValue({ rpc, functions: { invoke } } as never);
  return {
    argsOf: (name: string) => calls.filter(([called]) => called === name).map(([, args]) => args),
    invoke,
  };
}

const options = (operations: Record<string, unknown>) => ({
  data: { policy: { modify_allowed_fields: ['special_instructions'] }, operations },
});

beforeEach(() => {
  vi.stubGlobal(
    'URL',
    Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:proof'), revokeObjectURL: vi.fn() }),
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('proof files', () => {
  const FILES = [
    {
      artifact_id: 'art_1',
      shipment_id: 'shp_1',
      asset_kind: 'signature',
      file_name: 'sig.png',
      mime_type: 'image/png',
    },
    {
      artifact_id: 'art_2',
      shipment_id: 'shp_1',
      asset_kind: 'file',
      file_name: 'note.pdf',
      mime_type: 'application/pdf',
    },
  ];

  it('lists the files, previews an image and downloads through a signed URL', async () => {
    const user = userEvent.setup();
    const invoke = vi.fn(async () => ({ data: { url: 'https://files.example.test/signed' }, error: null }));
    const server = live({ ui_list_shipment_pod_assets_v1: { data: FILES } }, invoke);
    const fetchFile = vi.fn(async () => new Response('file'));
    vi.stubGlobal('fetch', fetchFile);
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    renderWithProviders(<EvidenceTab shipment={SHIPMENT} />, { capabilities: ['all'] });

    const files = await screen.findByTestId('shipment-pod-files');
    await user.click(await within(files).findByRole('button', { name: 'Preview sig.png' }));
    const dialog = await screen.findByRole('dialog', { name: en.shipmentPodFiles.signature });
    expect(await within(dialog).findByRole('img')).toHaveAttribute('src', 'blob:proof');
    expect(within(files).queryByRole('button', { name: 'Preview note.pdf', hidden: true })).toBeNull();

    await user.click(within(dialog).getByRole('button', { name: 'Download sig.png' }));
    await waitFor(() => expect(click).toHaveBeenCalledTimes(1));
    expect(server.argsOf('ui_list_shipment_pod_assets_v1')).toEqual([{ p_shipment_id: 'shp_1' }]);
    expect(invoke).toHaveBeenCalledWith('ui-resource-download', {
      body: { resource: 'shipment_pod_asset', id: 'art_1', shipment_id: 'shp_1' },
    });
    expect(fetchFile).toHaveBeenCalledWith('https://files.example.test/signed');
  });

  it('says when a file cannot be opened, and when the list is refused', async () => {
    const user = userEvent.setup();
    live(
      { ui_list_shipment_pod_assets_v1: { data: FILES } },
      vi.fn(async () => ({ data: null, error: { message: 'gone' } })),
    );
    const view = renderWithProviders(<EvidenceTab shipment={SHIPMENT} />, { capabilities: ['all'] });
    await user.click(await screen.findByRole('button', { name: 'Download note.pdf' }));
    expect(await screen.findByText(en.shipmentPodFiles.openFailed)).toBeInTheDocument();
    view.unmount();

    live({ ui_list_shipment_pod_assets_v1: { error: { message: 'permission denied' } } });
    renderWithProviders(<EvidenceTab shipment={SHIPMENT} />, { capabilities: ['all'] });
    expect(await screen.findByText(en.shipmentPodFiles.denied)).toBeInTheDocument();
  });
});

describe('fields edited in place', () => {
  const column = (key: string, edit_mode = 'inline') => ({
    key,
    edit_mode,
    edit_permission: CAP.SHIPMENTS_WRITE,
  });
  const registry = (...columns: unknown[]) =>
    vi.spyOn(api, 'getReadRegistry').mockReturnValue({ shipments: { columns } });

  it('saves one registry-editable field and confirms it', async () => {
    const user = userEvent.setup();
    const toasts: string[] = [];
    const unsubscribe = subscribeToasts((entries) => toasts.push(...entries.map((entry) => entry.message)));
    registry(column('special_instructions'), column('declared_value', 'none'));
    const server = live({
      shipment_amend_cancel_options_v1: options({ modify: { allowed: true } }),
      ui_update_resource_v1: { data: { id: 'shp_1', special_instructions: 'Leave at desk' } },
    });
    renderWithProviders(<ShipmentFields shipment={SHIPMENT} />, { capabilities: ['all'] });
    const edit = screen.getByRole('button', { name: 'Edit Delivery instructions' });
    await waitFor(() => expect(edit).toBeEnabled());
    // The registry closes this column, so it is shown but not editable.
    expect(screen.getByText(en.shipmentFields.labels.declared_value)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Edit Declared value' })).toBeNull();

    await user.click(edit);
    const input = screen.getByLabelText(en.shipmentFields.labels.special_instructions);
    await user.clear(input);
    await user.type(input, 'Leave at desk');
    await user.click(screen.getByRole('button', { name: en.shipmentFields.save }));
    await waitFor(() => expect(toasts).toContain('Delivery instructions saved.'));
    expect(screen.queryByLabelText(en.shipmentFields.labels.special_instructions)).toBeNull();
    unsubscribe();
    expect(server.argsOf('ui_update_resource_v1')).toEqual([
      { p_resource: 'shipments', p_id: 'shp_1', p_patch: { special_instructions: 'Leave at desk' } },
    ]);
  });

  it('keeps the draft and says so when the server refuses or stores something else', async () => {
    const user = userEvent.setup();
    registry(column('declared_value'));
    let reply: Reply = { error: { message: 'resource not available', code: '42501' } };
    live({
      shipment_amend_cancel_options_v1: options({ modify: { allowed: false } }),
      ui_update_resource_v1: () => reply,
    });
    renderWithProviders(<ShipmentFields shipment={SHIPMENT} />, { capabilities: ['all'] });
    const edit = screen.getByRole('button', { name: 'Edit Declared value' });
    await waitFor(() => expect(edit).toBeEnabled());
    await user.click(edit);
    const input = screen.getByLabelText(en.shipmentFields.labels.declared_value);
    await user.clear(input);
    await user.type(input, '250');
    await user.click(screen.getByRole('button', { name: en.shipmentFields.save }));
    expect(await screen.findByText(en.shipmentFields.denied)).toBeInTheDocument();
    expect(input).toHaveValue(250);

    reply = { data: { id: 'shp_1', declared_value: 100 } };
    await user.click(screen.getByRole('button', { name: en.shipmentFields.save }));
    expect(await screen.findByText(en.shipmentFields.notKept)).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(screen.queryByLabelText(en.shipmentFields.labels.declared_value)).toBeNull();
  });

  it('closes a policy field while the change policy blocks the shipment', async () => {
    registry(column('special_instructions'));
    live({
      shipment_amend_cancel_options_v1: options({
        modify: { allowed: false, reason: 'shipment_route_frozen' },
      }),
    });
    renderWithProviders(<ShipmentFields shipment={SHIPMENT} />, { capabilities: ['all'] });
    expect(await screen.findByText(/The delivery route is final/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Edit Delivery instructions' })).toBeDisabled();
  });

  it('offers no editing without the write permission', () => {
    registry(column('special_instructions'));
    const server = live({});
    renderWithProviders(<ShipmentFields shipment={SHIPMENT} />, { capabilities: [CAP.SHIPMENTS_READ] });
    expect(screen.getByText('Ring twice')).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
    expect(server.argsOf('shipment_amend_cancel_options_v1')).toEqual([]);
  });

  it('reads numbers strictly and stores an emptied field as nothing', () => {
    expect(parseFieldValue('number', ' 12.5 ', 0)).toEqual({ value: 12.5 });
    expect(parseFieldValue('number', '-1', 0)).toBeNull();
    expect(parseFieldValue('number', 'x')).toBeNull();
    expect(parseFieldValue('text', '  ')).toEqual({ value: null });
  });
});

describe('return request', () => {
  const allowed = options({ return: { allowed: true } });
  const target = { id: 'shp_1', tracking_number: 'TRK-1' };

  async function open(user: ReturnType<typeof userEvent.setup>, copy = en) {
    await user.click(screen.getByRole('button', { name: copy.shipmentReturn.request }));
    return screen.findByRole('dialog', { name: copy.shipmentReturn.request });
  }
  const send = (dialog: HTMLElement) =>
    within(dialog).findByRole('button', { name: en.shipmentReturn.request });

  it('sends the return and shows the new tracking number', async () => {
    const user = userEvent.setup();
    const server = live({
      shipment_amend_cancel_options_v1: allowed,
      shipment_return_request_v1: {
        data: {
          ok: true,
          workflow_run_id: 'wfr_1',
          workflow_status: 'completed',
          return_shipment_id: 'shp_2',
          return_tracking_number: 'TRK-1-R',
        },
      },
    });
    renderWithProviders(<ShipmentReturnButton shipment={target} />, { capabilities: ['all'] });
    const dialog = await open(user);
    await user.type(await within(dialog).findByLabelText(en.shipmentReturn.reason), 'Wrong size');
    await user.click(await send(dialog));
    expect(await within(dialog).findByText('TRK-1-R')).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: en.shipmentReturn.openReturn })).toBeEnabled();
    expect(server.argsOf('shipment_return_request_v1')).toEqual([
      {
        p_input: {
          shipment_id: 'shp_1',
          operation: 'return',
          surface: 'console',
          reason: 'Wrong size',
          idempotency_key: expect.any(String),
        },
      },
    ]);
  });

  it('resends the same key after a lost reply and a new one after a refusal', async () => {
    const user = userEvent.setup();
    let reply: Reply = { error: { message: 'Failed to fetch' } };
    const server = live({
      shipment_amend_cancel_options_v1: allowed,
      shipment_return_request_v1: () => reply,
    });
    renderWithProviders(<ShipmentReturnButton shipment={target} />, { capabilities: ['all'] });
    const dialog = await open(user);
    const press = async () => {
      await waitFor(async () => expect(await send(dialog)).toBeEnabled());
      await user.click(await send(dialog));
    };
    await press();
    expect(await within(dialog).findByText(en.shipmentReturn.notConfirmed)).toBeInTheDocument();
    reply = { data: { ok: false, error: { code: 'shipment_return_already_open' } } };
    await press();
    expect(await within(dialog).findByText(en.shipmentReturn.alreadyOpen)).toBeInTheDocument();
    reply = { data: { ok: true, workflow_run_id: 'wfr_2', workflow_status: 'running' } };
    await press();
    expect(await within(dialog).findByText(en.shipmentReturn.started)).toBeInTheDocument();
    const keys = server
      .argsOf('shipment_return_request_v1')
      .map((args) => (args.p_input as Record<string, unknown>).idempotency_key);
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[0]);
  });

  it('finds a shipment by number and explains why it cannot be returned', async () => {
    const user = userEvent.setup();
    vi.spyOn(ds, 'ui_list_resource_v1').mockResolvedValue({ rows: [target], total: 1 } as never);
    live({
      shipment_amend_cancel_options_v1: options({
        return: { allowed: false, reason: 'shipment_status_not_allowed', allowed_statuses: ['delivered'] },
      }),
    });
    renderWithProviders(<ShipmentReturnButton />, { capabilities: ['all'] });
    const dialog = await open(user);
    await user.type(within(dialog).getByLabelText(en.shipmentReturn.number), 'TRK-1{Enter}');
    expect(await within(dialog).findByText(/one of these statuses: Delivered/)).toBeInTheDocument();
    expect(ds.ui_list_resource_v1).toHaveBeenCalledWith('shipments', {
      filter: { identifier: 'TRK-1' },
      page_size: 2,
    });
    expect(await send(dialog)).toBeDisabled();
  });

  it('is locked without the write permission', () => {
    renderWithProviders(<ShipmentReturnButton shipment={target} />, { capabilities: [CAP.SHIPMENTS_READ] });
    expect(screen.getByRole('button', { name: new RegExp(en.shipmentReturn.request) })).toBeDisabled();
  });
});

describe('sample data and Arabic', () => {
  // A delivered shipment of the sample catalog.
  const sample = async () =>
    (await ds.ui_list_resource_v1<Shipment>('shipments', { filter: { status: 'delivered' } })).rows[0]!;

  it('shows proof files, edits a field and creates a return in Arabic', async () => {
    const user = userEvent.setup();
    const shipment = await sample();
    renderWithProviders(
      <>
        <EvidenceTab shipment={shipment} />
        <ShipmentFields shipment={shipment} />
        <ShipmentReturnButton shipment={shipment} />
      </>,
      { capabilities: ['all'], locale: 'ar' },
    );
    const files = await screen.findByTestId('shipment-pod-files');
    expect(
      await within(files).findAllByRole('button', { name: new RegExp(ar.shipmentPodFiles.preview) }),
    ).toHaveLength(2);
    expect(within(files).getByText(ar.shipmentPodFiles.signature)).toBeInTheDocument();
    expect(screen.queryByText(arShipments.shipments.evidence.noProofOfDeliveryHas)).toBeNull();

    const fields = screen.getByTestId('shipment-fields');
    expect(await within(fields).findByText(/ما دامت حالة الشحنة/)).toBeInTheDocument();
    expect(findUntranslated(fields)).toEqual([]);
    await user.click(
      within(fields).getByRole('button', { name: new RegExp(ar.shipmentFields.labels.declared_value) }),
    );
    await user.type(within(fields).getByLabelText(ar.shipmentFields.labels.declared_value), '75');
    await user.click(within(fields).getByRole('button', { name: ar.shipmentFields.save }));
    await waitFor(async () => expect((await sample()).declared_value).toBe(75));

    await user.click(screen.getByRole('button', { name: ar.shipmentReturn.request }));
    const dialog = await screen.findByRole('dialog', { name: ar.shipmentReturn.request });
    await within(dialog).findByLabelText(ar.shipmentReturn.reason);
    await user.click(within(dialog).getByRole('button', { name: ar.shipmentReturn.request }));
    expect(await within(dialog).findByText(ar.shipmentReturn.created)).toBeInTheDocument();
    expect(within(dialog).getByText(`${shipment.tracking_number}-R`)).toBeInTheDocument();
  });
});
