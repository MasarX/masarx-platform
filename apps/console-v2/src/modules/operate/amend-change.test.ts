// amend-change.test.ts: the old and new value of an amend request.
import { describe, expect, it } from 'vitest';
import { englishT } from '@/lib/i18n';
import { amendChanges } from './amend-change';

const format = {
  t: englishT,
  fmtDate: (value: string) => `date ${value}`,
  fmtMoney: (value: number, currency: string | null) => `${currency ?? ''} ${value}`.trim(),
};
const changes = (
  op: string | null,
  payload: Record<string, unknown>,
  current: Record<string, unknown> = {},
) => amendChanges(op, payload, current, format).map(({ label, now, next }) => ({ label, now, next }));

describe('amendChanges', () => {
  it('joins an address and compares only the parts the request touches', () => {
    expect(
      changes(
        'amend_address',
        { address: { district: 'Al Malqa', postal_code: '2290' }, reason: 'moved', source: 'portal' },
        { address_district: 'Al Olaya', address_postal_code: 7821, address_city: 'Riyadh' },
      ),
    ).toEqual([{ label: 'Address', now: 'Al Olaya, 7821', next: 'Al Malqa, 2290' }]);
  });

  it('reads a new date and a new cash amount, bare or wrapped', () => {
    expect(
      changes('reschedule', { slot_date: '2026-05-12' }, { promised_delivery_date: '2026-05-10' }),
    ).toEqual([{ label: 'Delivery date', now: 'date 2026-05-10', next: 'date 2026-05-12' }]);
    expect(
      changes('amend_cod', { changes: { cod_amount: 0 } }, { cod_amount: '120', cod_currency: 'SAR' }),
    ).toEqual([{ label: 'Cash to collect', now: 'SAR 120', next: 'SAR 0' }]);
  });

  it('shows the status a cancel ends', () => {
    expect(changes('cancel', { reason: 'duplicate' }, { status: 'awaiting_pickup' })).toEqual([
      { label: 'Status', now: 'Awaiting pickup', next: 'Cancelled' },
    ]);
  });

  it('leaves the old value empty when nobody sent it, and keeps fields it has no word for', () => {
    expect(changes('amend_cod', { special_instructions: 'Call first' })).toEqual([
      { label: 'special instructions', now: null, next: 'Call first' },
    ]);
    expect(changes('amend_address', {})).toEqual([]);
    expect(changes(null, { slot_date: '2026-05-12' })).toEqual([]);
  });
});
