// Dates follow the tenant's zone after midnight, and operators see names, never ids, hashes or ISO times.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { renderWithProviders } from '@/test/render';
import { TenantTimeZoneSync, useI18n } from '@/lib/i18n';
import * as ds from '@/lib/data-source';
import * as supabase from '@/lib/supabase';
import { calendarDateInstant, dateInputValueInZone } from '@/lib/date-input';
import { isInternalId, nameOrWord } from '@/lib/display-text';
import { DispatchModule } from '@/modules/operate/dispatch';
import { PickupsModule } from '@/modules/operate/pickups';
import { ReturnedToBranchModule } from '@/modules/operate/returned-to-branch';
import { RoutePlansModule } from '@/modules/operate/route-plans';
import { CreateShipmentDialog } from '@/modules/operate/shipment-create';
import { isShipmentRisk } from '@/modules/operate/shipments';
import { getToasts, clearToasts } from '@/components/toastStore';
import { routePlanningListResource } from './route-plans.fixtures';

const LIST_RESOURCE = ds.ui_list_resource_v1;
/** 01:00 on 8 May in Riyadh, still 7 May in UTC. */
const AFTER_MIDNIGHT = new Date('2026-05-07T22:00:00Z');
const RIYADH = 'Asia/Riyadh';
const SHIPMENT = '3f2a9c10-1111-4222-8333-94445555abcd';
const ZONE = '7b1d2e30-1111-4222-8333-94445555aaaa';
const RAW = /[0-9a-f]{8}-[0-9a-f]{4}-|\d{4}-\d{2}-\d{2}T|sha256/;

/** Renders the screen once the tenant's zone has loaded, as the shell does. */
function InRiyadh({ children }: { children: ReactNode }) {
  const { timeZone } = useI18n();
  return (
    <>
      <TenantTimeZoneSync />
      {timeZone === RIYADH ? children : null}
    </>
  );
}

function renderInRiyadh(ui: ReactNode) {
  return renderWithProviders(<InRiyadh>{ui}</InRiyadh>, {
    identity: {
      authStatus: 'authenticated',
      capabilities: ['all'],
      scope: { tenant: { id: 'org_rashed', rank: 2 } },
    },
  });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: AFTER_MIDNIGHT });
  clearToasts();
  vi.spyOn(supabase, 'rpc').mockResolvedValue(null);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('calendar days at 01:00 in Riyadh', () => {
  it('reads the day in the given zone, not in UTC', () => {
    expect(dateInputValueInZone(AFTER_MIDNIGHT, RIYADH)).toBe('2026-05-08');
    expect(dateInputValueInZone(AFTER_MIDNIGHT, 'UTC')).toBe('2026-05-07');
    expect(calendarDateInstant('2026-05-08')).toBe('2026-05-08T12:00:00Z');
  });

  it('counts a shipment as late only after its whole promised day', () => {
    const shipment = { status: 'out_for_delivery', promised_delivery_date: '2026-05-08' };
    expect(isShipmentRisk(shipment, RIYADH)).toBe(false);
    expect(isShipmentRisk({ ...shipment, promised_delivery_date: '2026-05-07' }, RIYADH)).toBe(true);
    vi.setSystemTime(new Date('2026-05-08T09:00:00Z'));
    expect(isShipmentRisk(shipment, RIYADH)).toBe(false);
  });

  it('starts a new shipment on today', async () => {
    renderInRiyadh(
      <CreateShipmentDialog
        tenantId="org_rashed"
        clientParam={null}
        senderParam={null}
        requireVisibleReadback={async () => null}
        onCreated={() => {}}
        onClose={() => {}}
      />,
    );
    await waitFor(() =>
      expect(document.querySelector('#shipment-create-promised-date')).toHaveValue('2026-05-08'),
    );
  });

  it('offers reschedule days for a pickup from today, written as dates', async () => {
    const user = userEvent.setup();
    renderInRiyadh(<PickupsModule />);
    const [actions] = await screen.findAllByRole('button', { name: /Row actions/i });
    await user.click(actions!);
    const item = await waitFor(() => {
      const found = [...document.querySelectorAll<HTMLElement>('.palette__item-label')].find((el) =>
        /Reschedule/i.test(el.textContent ?? ''),
      );
      expect(found).toBeTruthy();
      return found!;
    });
    await user.click(item);
    const select = await screen.findByLabelText('New pickup date');
    const first = within(select).getAllByRole('option')[0]!;
    expect(first).toHaveValue('2026-05-09');
    expect(first).toHaveTextContent('Sat, May 9, 2026');
  });

  it('offers slot days for a returned parcel from today', async () => {
    const user = userEvent.setup();
    renderInRiyadh(<ReturnedToBranchModule />);
    const [actions] = await screen.findAllByRole('button', { name: /Row actions/i });
    await user.click(actions!);
    const item = await waitFor(() => {
      const found = [...document.querySelectorAll<HTMLElement>('.palette__item-label')].find((el) =>
        /^Reschedule/i.test(el.textContent ?? ''),
      );
      expect(found).toBeTruthy();
      return found!;
    });
    await user.click(item);
    const select = await waitFor(() => {
      const found = document.querySelector<HTMLSelectElement>('.modal select');
      expect(found?.options.length).toBeGreaterThan(0);
      return found!;
    });
    expect(select.options[0]).toHaveValue('2026-05-09');
    expect(select.options[0]).toHaveTextContent('Sat, May 9, 2026');
  });
});

describe('route plans', () => {
  beforeEach(() => {
    vi.spyOn(ds, 'ui_list_resource_v1').mockImplementation(async (key, opts) => {
      if (key === 'route_plan_delivery_wave_candidates') {
        return {
          rows: [
            {
              id: SHIPMENT,
              shipment_id: SHIPMENT,
              client_id: 'c1',
              branch_id: 'hub_jed',
              zone_id: ZONE,
              service_level: 'same_day',
              promised_delivery_date: '2026-05-08',
              promised_window_start_at: '2026-05-08T06:00:00Z',
              promised_window_end_at: '2026-05-08T09:00:00Z',
              sequence_order: 1,
            },
          ],
          total: 1,
        } as never;
      }
      if (key === 'zones') return { rows: [{ id: ZONE, name: 'Al Olaya' }], total: 1 } as never;
      return routePlanningListResource(key, opts, LIST_RESOURCE);
    });
  });

  it('starts a new plan on today and names what it shows and creates', async () => {
    const user = userEvent.setup();
    const create = vi
      .spyOn(ds, 'ui_create_route_plan_v1')
      .mockResolvedValue({ ok: true, plan_id: SHIPMENT, status: 'draft' } as never);
    renderInRiyadh(<RoutePlansModule />);
    await user.click(await screen.findByRole('button', { name: /New plan/ }));
    expect(await screen.findByLabelText('Plan date')).toHaveValue('2026-05-08');

    const row = (await screen.findByLabelText('Select candidate Shipment #55ABCD')).closest('tr')!;
    await waitFor(() => expect(row).toHaveTextContent('Same day · zone Al Olaya'));
    expect(row).toHaveTextContent('Fri, May 8, 2026');
    expect(row).toHaveTextContent(/9:00\sAM\s–\s12:00\sPM/);
    expect(document.querySelector('.modal')!.outerHTML).not.toMatch(RAW);

    await user.click(within(row).getByRole('checkbox'));
    await user.click(screen.getByRole('button', { name: 'Create' }));
    await waitFor(() =>
      expect(create).toHaveBeenCalledWith(expect.objectContaining({ planned_date: '2026-05-08' })),
    );
    await waitFor(() =>
      expect(getToasts().map((toast) => toast.message)).toContain(
        'Plan created · Morning, JED Main Hub, Fri, May 8, 2026',
      ),
    );
  });

  it('names the plan when it is published', async () => {
    const user = userEvent.setup();
    vi.spyOn(ds, 'ui_publish_route_plan_v1').mockResolvedValue({
      ok: true,
      plan_id: 'rpl_fixture_alpha',
      status: 'published',
      execution_pack_hash: 'sha256:00ff',
    } as never);
    renderInRiyadh(<RoutePlansModule />);
    await user.click(await screen.findByText('RPL-FIX-A'));
    const publish = await waitFor(() => {
      const found = [...document.querySelectorAll<HTMLButtonElement>('.drawer__footer button')].find(
        (button) => button.textContent === 'Publish',
      );
      expect(found).toBeTruthy();
      return found!;
    });
    await user.click(publish);
    await waitFor(() => expect(getToasts().map((toast) => toast.message)).toContain('Published - RPL-FIX-A'));
  });
});

describe('names instead of ids', () => {
  it('tells an internal id from a readable value', () => {
    expect([SHIPMENT, 'usr_dr_khalid'].every(isInternalId)).toBe(true);
    expect(['RUH-N', 'Khalid Al-Otaibi', 'SHP-9381200', ''].some(isInternalId)).toBe(false);
    expect(nameOrWord(SHIPMENT, 'Unnamed hub')).toBe('Unnamed hub');
    expect(nameOrWord('RUH-N', 'Unnamed hub')).toBe('RUH-N');
  });

  it('shows a driver without a code by name and phone, and one without a name as a plain word', async () => {
    const user = userEvent.setup();
    const complete = ds.ui_list_resource_complete;
    const drivers = [
      {
        id: SHIPMENT,
        organization_id: 'org_rashed',
        name: 'Omar Demo',
        phone: '+966500000000',
        status: 'active',
      },
      { id: ZONE, organization_id: 'org_rashed', status: 'active' },
    ];
    vi.spyOn(ds, 'ui_list_resource_complete').mockImplementation(async (key, opts) =>
      key === 'drivers' ? ({ rows: drivers, total: 2 } as never) : complete(key, opts),
    );
    const list = ds.ui_list_resource_v1;
    vi.spyOn(ds, 'ui_list_resource_v1').mockImplementation(async (key, opts) =>
      key === 'drivers' ? ({ rows: drivers, total: 2 } as never) : list(key, opts),
    );
    renderInRiyadh(<DispatchModule />);
    const [assign] = await screen.findAllByRole('button', { name: /Assign driver/ });
    await user.click(assign!);
    const picker = await waitFor(() => {
      const found = document.querySelector('.palette');
      expect(found).toHaveTextContent('Omar Demo');
      return found!;
    });
    expect(picker).toHaveTextContent('+966500000000');
    expect(picker).toHaveTextContent('Unnamed driver');
    expect(picker.textContent).not.toMatch(RAW);
  });

  it('opens a sample shipment from every pickup row', () => {
    const known = new Set((ds.seed.shipments as Array<{ id: string }>).map((row) => row.id));
    const rows = [...ds.pickupRequestsSeed(), ...ds.pickupFailuresSeed()];
    expect(rows.filter((row) => !known.has(String(row.shipment_id)))).toEqual([]);
  });
});
