// Time windows are typed and shown in the tenant's zone and sent as instants, in winter and in summer time.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { renderWithProviders } from '@/test/render';
import { TenantTimeZoneSync, useI18n } from '@/lib/i18n';
import * as api from '@/lib/api';
import { BasketsModule } from '../baskets';
import { VehiclesModule } from '../fleet/vehicles';
import { CreatePickupRequestBody } from '../pickup-request-form';
import { PickupsModule } from '../pickups';

const RIYADH = 'Asia/Riyadh';
const NEW_YORK = 'America/New_York';
const resolveSettings = api.resolveSettings;

function InZone({ zone, children }: { zone: string; children: ReactNode }) {
  const { timeZone } = useI18n();
  return (
    <>
      <TenantTimeZoneSync />
      {timeZone === zone ? children : null}
    </>
  );
}

function renderInZone(zone: string, ui: ReactNode) {
  vi.spyOn(api, 'resolveSettings').mockImplementation(async (category, scope) =>
    category === 'tenant_default_timezone'
      ? ({ value: { iana: zone } } as never)
      : resolveSettings(category, scope),
  );
  return renderWithProviders(<InZone zone={zone}>{ui}</InZone>, {
    locale: 'en',
    identity: {
      authStatus: 'authenticated',
      capabilities: ['all'],
      scope: { tenant: { id: 'org_rashed', rank: 2 } },
    },
  });
}

// Noon UTC on a summer day; New York is at UTC-4 and Riyadh always at UTC+3.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-07-15T12:00:00Z') });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const setTime = (input: HTMLElement, value: string) => fireEvent.change(input, { target: { value } });

describe('pickup reschedule', () => {
  async function openReschedule(zone: string) {
    const user = userEvent.setup();
    const reschedule = vi
      .spyOn(api, 'pickup_request_reschedule_v1')
      .mockResolvedValue({ ok: true, changed: true });
    renderInZone(zone, <PickupsModule />);
    const [actions] = await screen.findAllByRole('button', { name: /Row actions/i });
    await user.click(actions!);
    await user.click(await screen.findByText(/Reschedule pickup/i, { selector: '.palette__item-label' }));
    await user.type(await screen.findByLabelText('Reason'), 'Sender asked');
    return { user, reschedule };
  }

  it.each([
    [RIYADH, '2026-07-16T07:00:00.000Z', '2026-07-16T09:30:00.000Z'],
    [NEW_YORK, '2026-07-16T14:00:00.000Z', '2026-07-16T16:30:00.000Z'],
  ])('sends 10:00 to 12:30 in %s as instants, in preview and on apply', async (zone, start, end) => {
    const { user, reschedule } = await openReschedule(zone);
    const modal = document.querySelector<HTMLElement>('.modal')!;
    expect(within(modal).getByLabelText('New pickup date')).toHaveValue('2026-07-16');
    const [from, to] = modal.querySelectorAll<HTMLInputElement>('input[type="time"]');
    setTime(from!, '10:00');
    setTime(to!, '12:30');
    for (const name of [/^Preview$/, /^Apply reschedule$/]) {
      await user.click(within(modal).getByRole('button', { name }));
      await waitFor(() => expect(reschedule).toHaveBeenCalled());
      expect(reschedule.mock.calls[0]![0]).toMatchObject({ window_start_at: start, window_end_at: end });
      reschedule.mockClear();
    }
  });

  it('sends nothing without a time', async () => {
    const { user, reschedule } = await openReschedule(RIYADH);
    const modal = document.querySelector<HTMLElement>('.modal')!;
    setTime(modal.querySelector<HTMLInputElement>('input[type="time"]')!, '');
    await user.click(within(modal).getByRole('button', { name: /^Apply reschedule$/ }));
    expect(reschedule).not.toHaveBeenCalled();
    expect(within(modal).getByRole('alert')).toHaveTextContent('Enter a valid local start and end time.');
  });
});

describe('vehicle maintenance', () => {
  it.each([
    [RIYADH, '2026-07-16T05:00:00.000Z', '2026-07-16T07:00:00.000Z'],
    [NEW_YORK, '2026-07-16T12:00:00.000Z', '2026-07-16T14:00:00.000Z'],
  ])('sends the default 08:00 to 10:00 in %s as instants', async (zone, start, end) => {
    const user = userEvent.setup();
    const schedule = vi
      .spyOn(api, 'schedule_maintenance_v1')
      .mockResolvedValue({ ok: true, vehicle_maintenance_window_id: 'mw_1' } as never);
    renderInZone(zone, <VehiclesModule />);
    await user.click((await screen.findByText('RUH 1184')).closest('tr')!);
    await user.click(await screen.findByRole('tab', { name: /Maintenance/i }));
    await user.click(screen.getByRole('button', { name: /Schedule maintenance/i }));
    await user.click(await screen.findByRole('button', { name: /^Schedule$/ }));
    await waitFor(() =>
      expect(schedule).toHaveBeenCalledWith(
        expect.objectContaining({ window_start_at: start, window_end_at: end }),
      ),
    );
  });
});

describe('new pickup request', () => {
  it.each([
    [RIYADH, '2026-07-15T16:00', '2026-07-15T18:00'],
    [NEW_YORK, '2026-07-15T09:00', '2026-07-15T11:00'],
  ])('starts one hour from now in %s and sends that instant', async (zone, start, end) => {
    const user = userEvent.setup();
    const create = vi
      .spyOn(api, 'create_pickup_request_v1')
      .mockResolvedValue({ ok: true, shipment_id: 'shp_1' } as never);
    renderInZone(
      zone,
      <CreatePickupRequestBody
        orgId="org_rashed"
        existingRequests={[]}
        onCreated={async () => {}}
        onCancel={() => {}}
      />,
    );
    expect(await screen.findByTestId('pickup-create-request-window-start')).toHaveValue(start);
    expect(screen.getByTestId('pickup-create-request-window-end')).toHaveValue(end);
    await waitFor(() => expect(screen.getByTestId('pickup-create-request-client')).not.toHaveValue(''));
    setTime(screen.getByTestId('pickup-create-request-line1'), 'Industrial Road');
    setTime(screen.getByTestId('pickup-create-request-city'), 'Riyadh');
    await user.click(screen.getByTestId('pickup-create-request-submit'));
    await waitFor(() =>
      expect(create).toHaveBeenCalledWith(
        expect.objectContaining({
          requested_window_start_at: '2026-07-15T13:00:00.000Z',
          requested_window_end_at: '2026-07-15T15:00:00.000Z',
        }),
      ),
    );
  });
});

describe('basket expiry', () => {
  it('shows the stored expiry in the tenant zone and sends an edit as an instant', async () => {
    const user = userEvent.setup();
    const list = api.ui_list_resource_v1;
    vi.spyOn(api, 'ui_list_resource_v1').mockImplementation(async (key, opts) => {
      const result = await list(key, opts);
      if (key !== 'baskets') return result;
      return {
        ...result,
        rows: result.rows.map((row) => ({ ...row, expires_at: '2026-07-15T22:30:00+00:00' })),
      } as never;
    });
    const update = vi.spyOn(api, 'basket_update_v1').mockResolvedValue({ ok: true } as never);
    renderInZone(RIYADH, <BasketsModule />);
    await user.click((await screen.findByText(/Zone-Based Basket - Riyadh North$/i)).closest('tr')!);
    await user.click(await screen.findByRole('button', { name: /^Edit basket$/i }));
    const expiry = await screen.findByLabelText('Basket expires at');
    expect(expiry).toHaveValue('2026-07-16T01:30');
    setTime(expiry, '2026-07-16T10:00');
    await user.click(screen.getByRole('button', { name: /^Save basket$/i }));
    await waitFor(() =>
      expect(update).toHaveBeenCalledWith(
        expect.objectContaining({ patch: { expires_at: '2026-07-16T07:00:00.000Z' } }),
      ),
    );
  });
});
