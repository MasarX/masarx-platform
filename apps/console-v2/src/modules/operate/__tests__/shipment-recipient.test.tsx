// The Recipient section: the note for a shipment without a recipient, and phone corrections.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/render';
import { findUntranslated } from '@/test/helpers/untranslated';
import { clearToasts, getToasts } from '@/components/toastStore';
import * as ds from '@/lib/data-source';
import { CAP } from '@/lib/capabilities';
import ar from '@/lib/seed-raw/i18n/areas/ar/shipments';
import en from '@/lib/seed-raw/i18n/areas/en/shipments';
import { ShipmentContextPanel } from '../shipments';

const SHIPMENT = {
  id: 'shp_recipient',
  tracking_number: 'SHP-RECIPIENT-1',
  status: 'pending',
  service_type: 'standard',
  recipient_id: null as string | null,
};
const RECIPIENT = { id: 'rcp_1', name: 'Test Recipient', phone_number: '+12025550123' };
const copy = en.shipments.recipient;

function mockShipment(recipientId: string | null, directoryRows?: Record<string, unknown>[]) {
  vi.spyOn(ds, 'ui_get_resource_v1').mockImplementation(
    async (resource) =>
      (resource === 'shipments'
        ? { ...SHIPMENT, recipient_id: recipientId }
        : resource === 'recipients'
          ? RECIPIENT
          : null) as never,
  );
  vi.spyOn(ds, 'ui_list_resource_v1').mockImplementation(async (resource) => {
    const rows =
      resource === 'shipment_directory'
        ? (directoryRows ?? [{ id: SHIPMENT.id, recipient_label: recipientId ? RECIPIENT.name : null }])
        : [];
    return { rows, total: rows.length, page: 0, page_size: 25 } as never;
  });
}

async function editPhone(user: ReturnType<typeof userEvent.setup>, phone: string) {
  await user.click(await screen.findByText(RECIPIENT.phone_number));
  const input = document.querySelector<HTMLInputElement>('.rail-body input')!;
  await user.clear(input);
  await user.type(input, `${phone}{Enter}`);
}

const renderPanel = (options: Parameters<typeof renderWithProviders>[1], initialTab = 'timeline') =>
  renderWithProviders(<ShipmentContextPanel shipmentId={SHIPMENT.id} initialTab={initialTab} />, options);

describe('Shipment recipient', () => {
  beforeEach(() => clearToasts());
  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.removeItem('console-v2.locale');
  });

  it('warns about a missing recipient at the top and opens the section that adds one', async () => {
    const user = userEvent.setup();
    mockShipment(null);
    renderPanel({ capabilities: ['all'] });
    await user.click(await screen.findByRole('button', { name: new RegExp(copy.noRecipientOnThisShipment) }));
    const note = await screen.findByRole('note');
    expect(note).toHaveTextContent(copy.missingRecipientEffect);
    expect(within(note).getByRole('button', { name: copy.add })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /Recipient/ })).toHaveTextContent('0');
  });

  it('does not warn when a recipient is linked or while the directory row is unknown', async () => {
    mockShipment(RECIPIENT.id);
    const { unmount } = renderPanel({ capabilities: ['all'] });
    expect(await screen.findByText(RECIPIENT.name)).toBeInTheDocument();
    expect(screen.queryByText(copy.noRecipientOnThisShipment)).toBeNull();
    unmount();
    mockShipment(null, []);
    renderPanel({ capabilities: ['all'] });
    expect(await screen.findByText(SHIPMENT.tracking_number)).toBeInTheDocument();
    expect(screen.queryByText(copy.noRecipientOnThisShipment)).toBeNull();
  });

  it('shows the note in Arabic', async () => {
    mockShipment(null);
    renderPanel({ capabilities: ['all'], locale: 'ar' }, 'recipient');
    const note = await screen.findByRole('note');
    expect(within(note).getByRole('button', { name: ar.shipments.recipient.add })).toBeInTheDocument();
    expect(findUntranslated(note)).toEqual([]);
  });

  it('sends a phone correction to the recipient record', async () => {
    const user = userEvent.setup();
    mockShipment(RECIPIENT.id);
    const update = vi
      .spyOn(ds, 'recipient_update_v1')
      .mockResolvedValue({ ok: true, recipient_id: RECIPIENT.id } as never);
    renderPanel({ capabilities: ['all'] }, 'recipient');
    await editPhone(user, '+12025550199');
    await waitFor(() =>
      expect(update).toHaveBeenCalledWith(
        expect.objectContaining({ recipient_id: RECIPIENT.id, phone_number: '+12025550199' }),
      ),
    );
    // The recipients read left the preferences out, and sending any would erase the stored ones.
    expect(update.mock.calls[0]![0]).not.toHaveProperty('communication_preferences');
  });

  it('says so when the server rejects a correction', async () => {
    const user = userEvent.setup();
    mockShipment(RECIPIENT.id);
    vi.spyOn(ds, 'recipient_update_v1').mockRejectedValue(new Error('recipients_phone_number_e164_chk'));
    renderPanel({ capabilities: ['all'] }, 'recipient');
    await editPhone(user, '123');
    await waitFor(() =>
      expect(getToasts().map((toast) => toast.message)).toContain(copy.recipientDetailsCouldNotBe),
    );
  });

  it('keeps recipient details read-only without recipients.write', async () => {
    const user = userEvent.setup();
    mockShipment(RECIPIENT.id);
    const update = vi.spyOn(ds, 'recipient_update_v1');
    renderPanel(
      { capabilities: [CAP.SHIPMENTS_READ, CAP.SHIPMENTS_WRITE, CAP.RECIPIENTS_READ] },
      'recipient',
    );
    await user.click(await screen.findByText(RECIPIENT.phone_number));
    expect(document.querySelector('.rail-body input')).toBeNull();
    expect(update).not.toHaveBeenCalled();
  });
});
