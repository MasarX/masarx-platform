// Adding or replacing the recipient of a shipment from the shipment panel.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/render';
import { findUntranslated } from '@/test/helpers/untranslated';
import * as ds from '@/lib/data-source';
import { CAP } from '@/lib/capabilities';
import ar from '@/lib/seed-raw/i18n/areas/ar/shipments';
import en from '@/lib/seed-raw/i18n/areas/en/shipments';
import { ShipmentContextPanel } from '../shipments';

const copy = en.shipments.recipient;
const create = en.shipments.create;
const CLIENT = 'cl_test_a';
const CURRENT = { id: 'rcp_1', name: 'First Recipient', phone_number: '+12025550101', client_id: CLIENT };
const SECOND = { id: 'rcp_2', name: 'Second Recipient', phone_number: '+12025550102', client_id: CLIENT };
const OTHER = { id: 'rcp_9', name: 'Other Client', phone_number: '+12025550109', client_id: 'cl_test_b' };

interface Setup {
  recipientId?: string | null;
  capabilities?: string[];
  locale?: 'en' | 'ar';
  lockedStatus?: string;
}

function setup({ recipientId = null, capabilities = ['all'], locale = 'en', lockedStatus }: Setup = {}) {
  let linked = recipientId;
  const people = [CURRENT, SECOND, OTHER];
  vi.spyOn(ds, 'ui_get_resource_v1').mockImplementation(
    async (resource, id) =>
      (resource === 'shipments'
        ? {
            id: 'shp_1',
            tracking_number: 'SHP-1',
            status: lockedStatus ?? 'pending',
            service_type: 'standard',
            client_id: CLIENT,
            recipient_id: linked,
          }
        : resource === 'recipients'
          ? (people.find((row) => row.id === id) ?? null)
          : null) as never,
  );
  const readList = async (resource: string) => {
    const rows =
      resource === 'shipment_directory'
        ? [{ id: 'shp_1', recipient_label: people.find((row) => row.id === linked)?.name ?? null }]
        : resource === 'recipients'
          ? people
          : [];
    return { rows, total: rows.length, page: 0, page_size: 500 } as never;
  };
  const list = vi.spyOn(ds, 'ui_list_resource_v1').mockImplementation(readList);
  vi.spyOn(ds, 'ui_list_resource_complete').mockImplementation(readList);
  vi.spyOn(ds, 'shipment_amend_cancel_options_v1').mockResolvedValue({
    operations: {
      modify: lockedStatus
        ? { allowed: false, reason: 'shipment_status_not_allowed', status: lockedStatus }
        : { allowed: true },
    },
  } as never);
  const save = vi.spyOn(ds, 'shipment_set_recipient_v1').mockImplementation(async (args) => {
    const recipient =
      'new_recipient' in args
        ? { id: 'rcp_new', client_id: CLIENT, ...args.new_recipient }
        : people.find((row) => row.id === args.recipient_id)!;
    if (!people.includes(recipient)) people.push(recipient);
    linked = recipient.id;
    return {
      ok: true,
      changed: true,
      already_processed: false,
      recipient_created: 'new_recipient' in args,
      shipment: { id: 'shp_1', recipient_id: recipient.id, recipient },
    };
  });
  renderWithProviders(
    <ShipmentContextPanel
      shipmentId="shp_1"
      initialTab="recipient"
      directoryOverride={
        { id: 'shp_1', recipient_label: people.find((row) => row.id === recipientId)?.name ?? null } as never
      }
    />,
    { capabilities, locale },
  );
  return { user: userEvent.setup(), save, list };
}

async function openForm(user: ReturnType<typeof userEvent.setup>, label = copy.add) {
  const button = await screen.findByRole('button', { name: label });
  await waitFor(() => expect(button).toBeEnabled());
  await user.click(button);
  return screen.findByRole('dialog', { name: label });
}

async function fillNew(user: ReturnType<typeof userEvent.setup>, form: HTMLElement, phone: string) {
  await user.click(within(form).getByRole('button', { name: create.newRecipient }));
  await user.type(within(form).getByLabelText(create.recipientName), 'New Recipient');
  await user.type(within(form).getByLabelText(create.recipientPhone), phone);
  await user.type(within(form).getByLabelText(copy.reason), 'Missing contact');
}

const saveForm = (user: ReturnType<typeof userEvent.setup>, form: HTMLElement) =>
  user.click(within(form).getByRole('button', { name: copy.save }));

function rejection(code: string, extra: Record<string, unknown> = {}) {
  return Object.assign(new Error(code), { code, ...extra });
}

describe('Set the recipient of a shipment', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.removeItem('console-v2.locale');
  });

  it('links an existing recipient of the same client, then shows it and refreshes the lists', async () => {
    const { user, save, list } = setup();
    const form = await openForm(user);
    const picker = await within(form).findByRole('combobox', { name: en.shipments.common.recipient });
    expect(picker).toHaveValue('');
    expect(within(picker).queryByRole('option', { name: /Other Client/ })).toBeNull();
    await user.type(within(form).getByLabelText(create.findRecipient), 'second');
    expect(within(picker).queryByRole('option', { name: /First Recipient/ })).toBeNull();
    await user.selectOptions(picker, SECOND.id);
    await user.type(within(form).getByLabelText(copy.reason), ' Missing contact ');
    list.mockClear();
    await saveForm(user, form);

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(save).toHaveBeenCalledExactlyOnceWith({
      shipment_id: 'shp_1',
      recipient_id: SECOND.id,
      reason: 'Missing contact',
      idempotency_key: expect.stringMatching(/^[0-9a-f-]{36}$/),
    });
    expect(screen.getByText(copy.savedAs)).toHaveTextContent(`${SECOND.name} ${SECOND.phone_number}`);
    expect(screen.queryByRole('note')).toBeNull();
    const change = screen.getByRole('button', { name: copy.change });
    await waitFor(() => expect(change).toHaveFocus());
    expect(list.mock.calls.map(([resource]) => resource)).toContain('shipment_directory');
  });

  it('sends a new recipient and says what a change does', async () => {
    const { user, save } = setup({ recipientId: CURRENT.id });
    const form = await openForm(user, copy.change);
    expect(await within(form).findByText(CURRENT.name)).toBeInTheDocument();
    expect(within(form).getByRole('note')).toHaveTextContent(copy.changeEffect);
    await fillNew(user, form, '+12025550177');
    await user.type(within(form).getByLabelText(create.recipientEmail), 'new@example.test');
    await user.selectOptions(within(form).getByLabelText(en.shipments.common.language), 'ar');
    await saveForm(user, form);
    await waitFor(() =>
      expect(save).toHaveBeenCalledWith({
        shipment_id: 'shp_1',
        new_recipient: {
          name: 'New Recipient',
          phone_number: '+12025550177',
          email: 'new@example.test',
          preferred_language: 'ar',
        },
        reason: 'Missing contact',
        idempotency_key: expect.any(String),
      }),
    );
    // The summary above the sections follows, even though the list row it opened with is old.
    await waitFor(() => expect(screen.queryByText(CURRENT.name)).toBeNull());
  });

  it('checks the form before sending and moves to the field to fix', async () => {
    const { user, save } = setup();
    const form = await openForm(user);
    const picker = await within(form).findByRole('combobox', { name: en.shipments.common.recipient });
    expect(within(form).queryByRole('alert')).toBeNull();
    await saveForm(user, form);
    expect(within(form).getByRole('alert')).toHaveTextContent(copy.chooseRequired);
    await waitFor(() => expect(picker).toHaveFocus());
    await user.selectOptions(picker, SECOND.id);
    await saveForm(user, form);
    expect(within(form).getByRole('alert')).toHaveTextContent(copy.reasonRequired);
    await fillNew(user, form, '0501234567');
    await saveForm(user, form);
    expect(within(form).getByRole('alert')).toHaveTextContent(copy.phoneInvalid);
    expect(save).not.toHaveBeenCalled();
  });

  it('explains why the button is off without shipments.write', async () => {
    const { user } = setup({ capabilities: [CAP.SHIPMENTS_READ, CAP.RECIPIENTS_READ] });
    const button = await screen.findByRole('button', { name: copy.add });
    expect(button).toBeDisabled();
    expect(screen.getByText(copy.noShipmentPermission)).toBeInTheDocument();
    await user.click(button);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('allows only existing recipients without recipients.write', async () => {
    const { user } = setup({
      capabilities: [CAP.SHIPMENTS_READ, CAP.SHIPMENTS_WRITE, CAP.RECIPIENTS_READ],
    });
    const form = await openForm(user);
    expect(within(form).getByRole('button', { name: new RegExp(create.newRecipient) })).toBeDisabled();
    expect(within(form).getByText(copy.noRecipientPermission)).toBeInTheDocument();
  });

  it('says which status locks the recipient', async () => {
    setup({ recipientId: CURRENT.id, lockedStatus: 'delivered' });
    expect(await screen.findByText(copy.lockedByStatus.replace('{status}', 'Delivered'))).toBeInTheDocument();
    expect(screen.getByRole('button', { name: copy.change })).toBeDisabled();
  });

  it('keeps the form open and explains a lock or refusal that arrives on save', async () => {
    const { user, save } = setup();
    save.mockRejectedValueOnce(
      rejection('shipment_status_not_allowed', { shipment_status: 'out_for_delivery' }),
    );
    const form = await openForm(user);
    await fillNew(user, form, '+12025550177');
    await saveForm(user, form);
    expect(await within(form).findByRole('alert')).toHaveTextContent(
      copy.lockedByStatus.replace('{status}', 'Out for delivery'),
    );
    for (const message of [
      'Capability denied: recipients.write',
      'shipment amend/cancel forbidden or shipment not found: shp_1',
    ]) {
      save.mockRejectedValueOnce(new Error(message));
      await saveForm(user, form);
      await waitFor(() => expect(within(form).getByRole('alert')).toHaveTextContent(copy.denied));
    }
  });

  it('offers the recipient the server found by phone and links it', async () => {
    const { user, save } = setup();
    save.mockRejectedValueOnce(rejection('recipient_phone_exists', { recipient_id: 'rcp_late' }));
    const form = await openForm(user);
    await fillNew(user, form, '+12025550177');
    await saveForm(user, form);
    expect(await within(form).findByRole('alert')).toHaveTextContent(copy.phoneExists);
    await user.click(within(form).getByRole('button', { name: copy.useThisRecipient }));
    const picker = await within(form).findByRole('combobox', { name: en.shipments.common.recipient });
    expect(picker).toHaveValue('rcp_late');
    await waitFor(() => expect(picker).toHaveFocus());
    save.mockRejectedValueOnce(new Error('stop here'));
    await saveForm(user, form);
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
    expect(save.mock.calls[1]![0]).toMatchObject({ recipient_id: 'rcp_late', reason: 'Missing contact' });
    expect(save.mock.calls[1]![0]).not.toHaveProperty('new_recipient');
    expect(save.mock.calls[1]![0].idempotency_key).not.toBe(save.mock.calls[0]![0].idempotency_key);
  });

  it('does not offer a recipient the server will not name', async () => {
    const { user, save } = setup();
    save.mockRejectedValueOnce(rejection('recipient_phone_exists'));
    const form = await openForm(user);
    await fillNew(user, form, '+12025550177');
    await saveForm(user, form);
    expect(await within(form).findByRole('alert')).toHaveTextContent(copy.phoneExistsHidden);
    expect(within(form).queryByRole('button', { name: copy.useThisRecipient })).toBeNull();
  });

  it('keeps the key when the same details are sent again and changes it with the details', async () => {
    const { user, save } = setup();
    save
      .mockRejectedValueOnce(new Error('Failed to fetch'))
      .mockRejectedValueOnce(new Error('Failed to fetch'))
      .mockRejectedValueOnce(rejection('idempotency_key_conflict'));
    const form = await openForm(user);
    await fillNew(user, form, '+12025550177');
    await saveForm(user, form);
    expect(await within(form).findByRole('alert')).toHaveTextContent(copy.saveFailed);
    await saveForm(user, form);
    await waitFor(() => expect(within(form).getByRole('alert')).toBeInTheDocument());
    await user.type(within(form).getByLabelText(copy.reason), '!');
    await saveForm(user, form);
    expect(await within(form).findByRole('alert')).toHaveTextContent(copy.conflict);
    await saveForm(user, form);
    await waitFor(() => expect(save).toHaveBeenCalledTimes(4));
    const [first, second, third, fourth] = save.mock.calls.map(([args]) => args.idempotency_key);
    expect(second).toBe(first);
    expect(third).not.toBe(first);
    expect(fourth).not.toBe(third);
  });

  it('has a plain message in both languages for every error code of the server', async () => {
    const { user, save } = setup({ locale: 'ar' });
    const arabic = ar.shipments.recipient;
    const form = await openForm(user, arabic.add);
    await within(form).findByRole('combobox', { name: ar.shipments.common.recipient });
    const names = [CURRENT.name, SECOND.name];
    expect(findUntranslated(form, names)).toEqual([]);
    await user.click(within(form).getByRole('button', { name: ar.shipments.create.newRecipient }));
    await user.type(within(form).getByLabelText(ar.shipments.create.recipientName), 'مستلم');
    await user.type(within(form).getByLabelText(ar.shipments.create.recipientPhone), '+12025550177');
    await user.type(within(form).getByLabelText(arabic.reason), 'سبب');
    for (const [code, message] of [
      ['invalid_request', arabic.invalidRequest],
      ['reason_required', arabic.reasonRequired],
      ['idempotency_key_required', arabic.invalidRequest],
      ['recipient_name_required', arabic.nameRequired],
      ['recipient_phone_required', arabic.phoneRequired],
      ['recipient_phone_invalid', arabic.phoneInvalid],
      ['recipient_language_invalid', arabic.languageInvalid],
      ['idempotency_key_conflict', arabic.conflict],
      ['shipment_mutation_blocked', arabic.locked],
      ['recipient_phone_exists', arabic.phoneExistsHidden],
      ['recipient_not_found', arabic.notFound],
    ] as const) {
      save.mockRejectedValueOnce(rejection(code));
      await user.click(within(form).getByRole('button', { name: arabic.save }));
      await waitFor(() => expect(within(form).getByRole('alert')).toHaveTextContent(message));
    }
  });
});
