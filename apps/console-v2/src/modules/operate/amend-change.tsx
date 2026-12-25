// amend-change.tsx: what an amend request changes, as "now" and "new".
//
// "New" is what the request asks for (`tasks.metadata.requested_payload`).
// "Now" is what the shipment holds: the shipment directory row in the list, and
// the server's own `current_values` once the panel has checked the change.
// A value nobody sent is left out, never guessed.
import { useMemo } from 'react';
import { Icon } from '@/components/Icon';
import { useI18n, type Translate } from '@/lib/i18n';
import { useResourceList } from '@/lib/queries';
import { statusLabel } from './tracking-map-status';

export type CurrentValues = Record<string, unknown>;

export interface AmendChange {
  key: string;
  label: string;
  now: string | null;
  next: string;
}

interface Format {
  t: Translate;
  fmtDate: (value: string) => string;
  fmtMoney: (amount: number, currency: string | null) => string;
}

const ADDRESS_FIELDS: Array<{ requested: string[]; current: string[] }> = [
  { requested: ['address_line1', 'line1', 'street', 'raw_address', 'address'], current: ['address_line1'] },
  { requested: ['address_line2', 'line2'], current: ['address_line2'] },
  { requested: ['building_number', 'address_building_number'], current: ['address_building_number'] },
  {
    requested: ['district', 'address_district', 'destination_district'],
    current: ['address_district', 'destination_district'],
  },
  { requested: ['city', 'address_city', 'destination_city'], current: ['address_city', 'destination_city'] },
  { requested: ['province', 'address_province'], current: ['address_province'] },
  { requested: ['postal_code', 'address_postal_code'], current: ['address_postal_code'] },
  { requested: ['country', 'address_country'], current: ['address_country'] },
  {
    requested: ['additional_directions', 'address_additional_directions'],
    current: ['address_additional_directions'],
  },
];
const DATE_FIELDS = ['slot_date', 'promised_delivery_date'];
// Not part of the change itself.
const IGNORED_FIELDS = new Set([
  'source',
  'reason',
  'cod_currency',
  'currency',
  'surface',
  'idempotency_key',
]);

function text(value: unknown): string | null {
  if (typeof value === 'string') return value.trim() || null;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

function firstText(source: CurrentValues, keys: string[]): string | null {
  for (const key of keys) {
    const found = text(source[key]);
    if (found) return found;
  }
  return null;
}

function amount(value: unknown): number | null {
  const raw = text(value);
  if (raw == null) return null;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

/** The server accepts the change bare, or wrapped in `changes` / `address` / `destination_address`. */
function requestedFields(payload: Record<string, unknown>): Record<string, unknown> {
  for (const key of ['changes', 'address', 'destination_address']) {
    const inner = payload[key];
    if (inner && typeof inner === 'object' && !Array.isArray(inner)) return inner as Record<string, unknown>;
  }
  return payload;
}

export function amendChanges(
  op: string | null,
  payload: Record<string, unknown>,
  current: CurrentValues,
  { t, fmtDate, fmtMoney }: Format,
): AmendChange[] {
  if (!op) return [];
  if (op === 'cancel') {
    const status = text(current.status);
    return [
      {
        key: 'status',
        label: t('amendCancel.fields.status'),
        now: status ? statusLabel(status) : null,
        next: t('amendCancel.values.cancelled'),
      },
    ];
  }

  const fields = requestedFields(payload);
  const used = new Set<string>();
  const changes: AmendChange[] = [];

  if (op === 'amend_address') {
    const next: string[] = [];
    const now: string[] = [];
    for (const { requested, current: held } of ADDRESS_FIELDS) {
      requested.forEach((key) => used.add(key));
      const value = firstText(fields, requested);
      if (!value) continue;
      next.push(value);
      // Compare like with like: only the parts of the address the request touches.
      const before = firstText(current, held);
      if (before) now.push(before);
    }
    if (next.length > 0) {
      changes.push({
        key: 'address',
        label: t('amendCancel.fields.address'),
        now: now.length > 0 ? now.join(', ') : null,
        next: next.join(', '),
      });
    }
  }

  for (const [key, raw] of Object.entries(fields)) {
    if (used.has(key) || IGNORED_FIELDS.has(key)) continue;
    if (DATE_FIELDS.includes(key)) {
      const next = text(raw);
      const before = text(current.promised_delivery_date);
      if (next)
        changes.push({
          key,
          label: t('amendCancel.fields.date'),
          now: before ? fmtDate(before) : null,
          next: fmtDate(next),
        });
      continue;
    }
    if (key === 'cod_amount') {
      const next = amount(raw);
      const before = amount(current.cod_amount);
      const currency = text(current.cod_currency) ?? text(fields.cod_currency) ?? text(fields.currency);
      if (next != null) {
        changes.push({
          key,
          label: t('amendCancel.fields.cash'),
          now: before == null ? null : fmtMoney(before, currency),
          next: fmtMoney(next, text(fields.cod_currency) ?? text(fields.currency) ?? currency),
        });
      }
      continue;
    }
    const next = text(raw);
    if (next) changes.push({ key, label: key.replace(/[_-]+/g, ' '), now: text(current[key]), next });
  }
  return changes;
}

export function useAmendFormat(): Format {
  const { t, fmtDateTime, fmtCurrency, fmtNumber } = useI18n();
  return useMemo(
    () => ({
      t,
      fmtDate: (value) => {
        // A bare date has no time zone; noon keeps it on the day it names.
        const iso = /^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T12:00:00` : value;
        return Number.isNaN(Date.parse(iso))
          ? value
          : fmtDateTime(iso, { day: 'numeric', month: 'short', year: 'numeric' });
      },
      fmtMoney: (value, currency) => (currency ? fmtCurrency(value, currency) : fmtNumber(value)),
    }),
    [t, fmtDateTime, fmtCurrency, fmtNumber],
  );
}

/** The shipments behind the queue, read in one request by id. */
export function useCurrentValues(shipmentIds: string[], enabled: boolean): Map<string, CurrentValues> {
  const ids = useMemo(() => [...new Set(shipmentIds.filter(Boolean))].sort(), [shipmentIds]);
  const { data } = useResourceList<CurrentValues>(
    'shipment_directory',
    { filter: { id: ids }, page_size: 200 },
    { enabled: enabled && ids.length > 0 },
  );
  return useMemo(() => new Map((data?.rows ?? []).map((row) => [String(row.id), row])), [data]);
}

/** One side of the change in a table cell. Several fields stack, each with its name. */
export function AmendCell({ changes, side }: { changes: AmendChange[]; side: 'now' | 'next' }) {
  if (changes.length === 0) return <span className="state__hint">-</span>;
  return (
    <span className={`amend-cell amend-cell--${side}`}>
      {changes.map((change) => (
        <span key={change.key} className="amend-cell__line">
          {changes.length > 1 ? (
            <span className="amend-cell__label">
              <bdi>{change.label}</bdi>
            </span>
          ) : null}
          <bdi>{change[side] ?? '-'}</bdi>
        </span>
      ))}
    </span>
  );
}

export function AmendChangeCards({ changes }: { changes: AmendChange[] }) {
  const { t } = useI18n();
  if (changes.length === 0) return <p className="state__hint">{t('amendCancel.drawer.noValues')}</p>;
  return (
    <ul className="amend-change">
      {changes.map((change) => (
        <li key={change.key}>
          <span className="amend-change__label">
            <bdi>{change.label}</bdi>
          </span>
          <dl className="amend-change__pair">
            <div className="amend-change__side">
              <dt>{t('amendCancel.columns.now')}</dt>
              <dd>
                <bdi>{change.now ?? t('amendCancel.values.notKnown')}</bdi>
              </dd>
            </div>
            <div className="amend-change__side amend-change__side--next">
              <dt>
                <span className="amend-change__arrow" aria-hidden="true">
                  <Icon name="right" size={16} />
                </span>
                {t('amendCancel.columns.next')}
              </dt>
              <dd>
                <bdi>{change.next}</bdi>
              </dd>
            </div>
          </dl>
        </li>
      ))}
    </ul>
  );
}
