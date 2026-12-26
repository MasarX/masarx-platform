// A personal zone changes the clock times a person sees. Days, periods and typed times stay in the organization's zone.
import type { ReactNode } from 'react';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderWithProviders } from '@/test/render';
import { findUntranslated } from '@/test/helpers/untranslated';
import * as api from '@/lib/api';
import * as zoneSource from '@/lib/data-source/my-time-zone';
import * as accountSource from '@/lib/data-source/self-service';
import { TenantTimeZoneSync, useI18n } from '@/lib/i18n';
import { CreatePickupRequestBody } from '@/modules/operate/pickup-request-form';
import { MyAccountDrawer } from '@/shell/MyAccountDrawer';

const RIYADH = 'Asia/Riyadh';
const NEW_YORK = 'America/New_York';
const resolveSettings = api.resolveSettings;
// 00:30 on 16 July in Riyadh, 17:30 on 15 July in New York.
const LATE = '2026-07-15T21:30:00Z';

function Ready({ display, children }: { display: string; children: ReactNode }) {
  const { timeZone, displayTimeZone } = useI18n();
  return (
    <>
      <TenantTimeZoneSync />
      {timeZone === RIYADH && displayTimeZone === display ? children : null}
    </>
  );
}

function renderFor(own: string | null, ui: ReactNode, locale: 'en' | 'ar' = 'en') {
  vi.spyOn(zoneSource, 'readMyTimeZone').mockResolvedValue(own);
  return renderWithProviders(<Ready display={own === NEW_YORK ? NEW_YORK : RIYADH}>{ui}</Ready>, {
    locale,
    identity: {
      authStatus: 'authenticated',
      capabilities: ['all'],
      scope: { tenant: { id: 'org_rashed', rank: 2 } },
    },
  });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-07-15T12:00:00Z') });
  vi.spyOn(api, 'resolveSettings').mockImplementation(async (category, scope) =>
    category === 'tenant_default_timezone'
      ? ({ value: { iana: RIYADH } } as never)
      : resolveSettings(category, scope),
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function Times() {
  const { fmtDateTime, fmtTime, fmtTimeRange, timeZone } = useI18n();
  const clock = { hour: 'numeric', minute: '2-digit' } as const;
  return (
    <ul>
      {[
        fmtDateTime(LATE, { day: 'numeric', ...clock }),
        fmtTime(LATE, clock),
        fmtTimeRange(LATE, '2026-07-15T22:30:00Z'),
        fmtDateTime(LATE, { month: 'short', day: 'numeric' }),
        fmtDateTime(LATE, { dateStyle: 'medium' }),
        fmtDateTime('2026-07-16', { month: 'short', day: 'numeric' }),
        fmtDateTime(LATE, { ...clock, timeZone }),
      ].map((text, index) => (
        <li key={index}>{text}</li>
      ))}
    </ul>
  );
}
const shown = async () =>
  (await screen.findAllByRole('listitem')).map((item) => item.textContent?.replace(/\u202f/g, ' '));

describe('what is shown', () => {
  it('uses the own zone for clock times, and keeps days in the zone of the organization', async () => {
    renderFor(NEW_YORK, <Times />);
    const [dateTime, time, range, ...organization] = await shown();
    expect(dateTime).toMatch(/15.*5:30 PM/);
    expect(time).toBe('5:30 PM');
    expect(range).toMatch(/5:30.*6:30/);
    expect(organization).toEqual(['Jul 16', 'Jul 16, 2026', 'Jul 16', '12:30 AM']);
  });

  it.each([null, 'Not/A_Zone'])('follows the organization when the own zone is %s', async (own) => {
    renderFor(own, <Times />);
    const [dateTime, time] = await shown();
    expect(dateTime).toMatch(/16.*12:30 AM/);
    expect(time).toBe('12:30 AM');
  });
});

describe('what is typed', () => {
  it.each([
    [null, 0],
    [NEW_YORK, 1],
  ])('means the zone of the organization when the own zone is %s', async (own, notes) => {
    const user = userEvent.setup();
    const create = vi
      .spyOn(api, 'create_pickup_request_v1')
      .mockResolvedValue({ ok: true, shipment_id: 'shp_1' } as never);
    renderFor(
      own,
      <CreatePickupRequestBody
        orgId="org_rashed"
        existingRequests={[]}
        onCreated={async () => {}}
        onCancel={() => {}}
      />,
    );
    const start = await screen.findByTestId('pickup-create-request-window-start');
    expect(start).toHaveValue('2026-07-15T16:00');
    expect(screen.queryAllByText('Times here are in Saudi Arabia Time.')).toHaveLength(notes);
    fireEvent.change(start, { target: { value: '2026-07-16T10:00' } });
    fireEvent.change(screen.getByTestId('pickup-create-request-window-end'), {
      target: { value: '2026-07-16T12:00' },
    });
    await waitFor(() => expect(screen.getByTestId('pickup-create-request-client')).not.toHaveValue(''));
    fireEvent.change(screen.getByTestId('pickup-create-request-line1'), {
      target: { value: 'Industrial Road' },
    });
    fireEvent.change(screen.getByTestId('pickup-create-request-city'), { target: { value: 'Riyadh' } });
    await user.click(screen.getByTestId('pickup-create-request-submit'));
    await waitFor(() =>
      expect(create).toHaveBeenCalledWith(
        expect.objectContaining({
          requested_window_start_at: '2026-07-16T07:00:00.000Z',
          requested_window_end_at: '2026-07-16T09:00:00.000Z',
        }),
      ),
    );
  });
});

describe('the choice', () => {
  beforeEach(() => {
    vi.spyOn(accountSource, 'readMyAccount').mockResolvedValue({
      email: null,
      full_name: 'Mona',
      phone_number: null,
      phone_confirmed: false,
      language: 'ar',
      notices: {},
      events: [],
      channels: [],
    });
  });

  it('starts as the organization zone, and a new choice is saved and used at once', async () => {
    const save = vi.spyOn(zoneSource, 'saveMyTimeZone').mockResolvedValue();
    function Zone() {
      return <output>{useI18n().displayTimeZone}</output>;
    }
    vi.spyOn(zoneSource, 'readMyTimeZone').mockResolvedValue(null);
    renderWithProviders(
      <>
        <TenantTimeZoneSync />
        <Zone />
        <MyAccountDrawer open onClose={vi.fn()} />
      </>,
      {
        locale: 'en',
        identity: {
          authStatus: 'authenticated',
          capabilities: [],
          scope: { tenant: { id: 'org_rashed', rank: 2 } },
        },
      },
    );
    const field = await screen.findByLabelText('Time zone');
    await waitFor(() => expect(field).toHaveDisplayValue('Same as organization (Saudi Arabia Time)'));
    fireEvent.change(field, { target: { value: NEW_YORK } });
    await waitFor(() => expect(screen.getByRole('status', { hidden: true })).toHaveTextContent(NEW_YORK));
    expect(save.mock.calls[0]![0]).toBe(NEW_YORK);
    fireEvent.change(field, { target: { value: '' } });
    await waitFor(() => expect(save.mock.calls[1]?.[0]).toBeNull());
  });

  it('says in Arabic that it was not saved, and keeps the old zone', async () => {
    vi.spyOn(zoneSource, 'saveMyTimeZone').mockRejectedValue(new Error('my_account:invalid_timezone'));
    renderFor(null, <MyAccountDrawer open onClose={vi.fn()} />, 'ar');
    const field = await screen.findByLabelText('المنطقة الزمنية');
    fireEvent.change(field, { target: { value: NEW_YORK } });
    expect(await screen.findByRole('alert')).toHaveTextContent('لم تُحفظ المنطقة الزمنية');
    await act(async () => {});
    expect(field).toHaveValue('');
    expect(findUntranslated(document.querySelector('.drawer')!)).toEqual([]);
  });
});
