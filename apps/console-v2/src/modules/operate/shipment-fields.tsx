// Shipment fields a person edits in place. A field opens for editing only when the read registry marks its column
// editable. Fields that the shipment change policy also owns stay closed while that policy blocks changes, for
// example once the shipment is on the road or its route is final. References, service, cash, dates, recipient and
// address have their own actions and are not listed here.
import { useEffect, useId, useRef, useState } from 'react';
import { Button } from '@/components/Button';
import { pushToast } from '@/components/toastStore';
import { useLatestCallback } from '@/hooks/useLatestCallback';
import { getLookups, getReadRegistry } from '@/lib/api';
import { CAP } from '@/lib/capabilities';
import { editableColumns } from '@/lib/data-source/resource-update';
import { fill, useI18n } from '@/lib/i18n';
import { useIdentity } from '@/lib/identity';
import { localizedLookupLabel } from '@/lib/lookup-label';
import { useShipmentOperationOptions } from '@/lib/queries';
import { useUpdateShipmentFields } from '@/lib/shipment-tools-queries';
import { isPermissionDeniedError } from './shipment-display';
import type { Shipment } from './shipments';
import './shipment-tools.css';

type FieldType = 'text' | 'number' | 'lookup';

const FIELDS: Array<{ key: string; type: FieldType; min?: number }> = [
  { key: 'special_instructions', type: 'text' },
  { key: 'service_level', type: 'lookup' },
  { key: 'priority_score', type: 'number' },
  { key: 'declared_value', type: 'number', min: 0 },
];

type LookupOption = { value: string; label: string };
const isEmpty = (value: unknown) => value == null || value === '';

/** The value to store, or null for an invalid number. An emptied field is stored as nothing. */
export function parseFieldValue(
  type: FieldType,
  raw: string,
  min?: number,
): { value: string | number | null } | null {
  const text = raw.trim();
  if (!text) return { value: null };
  if (type !== 'number') return { value: text };
  const number = Number(text);
  return Number.isFinite(number) && (min == null || number >= min) ? { value: number } : null;
}

const sameValue = (type: FieldType, a: unknown, b: unknown) =>
  isEmpty(a) || isEmpty(b) ? isEmpty(a) && isEmpty(b) : type === 'number' ? Number(a) === Number(b) : a === b;

export function ShipmentFields({ shipment }: { shipment: Shipment }) {
  const { t, locale, fmtNumber, fmtCurrency } = useI18n();
  const { hasCapability } = useIdentity();
  const canWrite = hasCapability(CAP.SHIPMENTS_WRITE);
  const columns = editableColumns(getReadRegistry(), 'shipments');
  const save = useUpdateShipmentFields(shipment.id);
  const optionsQuery = useShipmentOperationOptions(canWrite && columns.length ? shipment.id : undefined);
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [error, setError] = useState<string | null>(null);
  const editButtons = useRef(new Map<string, HTMLSpanElement | null>());
  const baseId = useId();

  const onEscape = useLatestCallback((event: KeyboardEvent) => {
    if (event.key !== 'Escape' || !editing) return;
    // Caught on window so Escape leaves the field first, not the drawer around it.
    event.preventDefault();
    event.stopPropagation();
    if (!save.isPending) close(editing);
  });
  useEffect(() => {
    if (!editing) return undefined;
    window.addEventListener('keydown', onEscape, true);
    return () => window.removeEventListener('keydown', onEscape, true);
  }, [editing, onEscape]);

  const lookups = (key: string) => (getLookups(key) ?? []) as LookupOption[];
  const label = (key: string) => t(`shipmentFields.labels.${key}`);

  const policyFields = optionsQuery.data?.policy?.modify_allowed_fields;
  const modify = optionsQuery.data?.operations?.modify;
  const policyOwned = (key: string) => !Array.isArray(policyFields) || policyFields.includes(key);

  const rows = FIELDS.map((field) => {
    const column = columns.find((item) => item.key === field.key);
    const permitted = canWrite && column != null && hasCapability(column.edit_permission);
    const usable = permitted && (field.type !== 'lookup' || lookups(field.key).length > 0);
    return {
      ...field,
      value: shipment[field.key],
      editable: usable,
      // Until the policy is known, nothing opens.
      locked: usable && (!optionsQuery.data || (policyOwned(field.key) && modify?.allowed !== true)),
    };
  }).filter((row) => row.editable || !isEmpty(row.value));
  if (!rows.length) return null;

  function display(key: string, type: FieldType, value: unknown): string {
    if (isEmpty(value)) return '—';
    if (key === 'declared_value') return fmtCurrency(Number(value), shipment.cod_currency);
    if (type === 'number') return fmtNumber(Number(value));
    const option = type === 'lookup' ? lookups(key).find((item) => item.value === value) : undefined;
    return option ? localizedLookupLabel(key, option, locale) : String(value);
  }

  function lockText(): string | null {
    if (!rows.some((row) => row.locked) || optionsQuery.isLoading) return null;
    if (!modify) return t('shipments.policy.shipmentPolicyUnavailable');
    if (modify.reason === 'shipment_route_frozen') return t('shipments.policy.routeFrozen');
    if (!modify.reason?.endsWith('status_not_allowed')) return t('shipments.policy.policyCheckDidNotApprove');
    const status = lookups('shipment_status').find((item) => item.value === modify.status);
    return status
      ? fill(t('shipmentFields.lockedByStatus'), {
          status: localizedLookupLabel('shipment_status', status, locale),
        })
      : t('shipmentFields.locked');
  }

  function close(key: string) {
    setEditing(null);
    setError(null);
    window.requestAnimationFrame(() => editButtons.current.get(key)?.querySelector('button')?.focus());
  }

  async function submit(row: (typeof rows)[number]) {
    if (save.isPending) return;
    const parsed = parseFieldValue(row.type, draft, row.min);
    if (!parsed) {
      setError(t('shipmentFields.invalidNumber'));
      return;
    }
    if (sameValue(row.type, parsed.value, row.value)) {
      close(row.key);
      return;
    }
    setError(null);
    try {
      const stored = await save.mutateAsync({ [row.key]: parsed.value });
      if (!sameValue(row.type, stored[row.key], parsed.value)) {
        setError(t('shipmentFields.notKept'));
        return;
      }
      pushToast(fill(t('shipmentFields.saved'), { field: label(row.key) }), 'good');
      close(row.key);
    } catch (cause) {
      setError(t(isPermissionDeniedError(cause) ? 'shipmentFields.denied' : 'shipmentFields.failed'));
    }
  }

  const locked = lockText();
  return (
    <section className="shipment-tools" aria-label={t('shipmentFields.title')} data-testid="shipment-fields">
      <ul className="shipment-tools__list">
        {rows.map((row) => {
          const id = `${baseId}-${row.key}`;
          const open = editing === row.key;
          const control = {
            id,
            autoFocus: true,
            className: 'shipment-create__control',
            value: draft,
            disabled: save.isPending,
            'aria-invalid': error ? true : undefined,
            'aria-describedby': error ? `${id}-error` : undefined,
          };
          return (
            <li key={row.key} className="shipment-tools__row">
              {open ? (
                <form
                  className="shipment-tools__form"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void submit(row);
                  }}
                >
                  <label htmlFor={id}>{label(row.key)}</label>
                  {row.type === 'lookup' ? (
                    <select {...control} onChange={(event) => setDraft(event.target.value)}>
                      <option value="">—</option>
                      {lookups(row.key).map((option) => (
                        <option key={option.value} value={option.value}>
                          {localizedLookupLabel(row.key, option, locale)}
                        </option>
                      ))}
                    </select>
                  ) : row.type === 'number' ? (
                    <input
                      {...control}
                      type="number"
                      step="any"
                      min={row.min}
                      onChange={(event) => setDraft(event.target.value)}
                    />
                  ) : (
                    <textarea
                      {...control}
                      rows={3}
                      dir="auto"
                      onChange={(event) => setDraft(event.target.value)}
                    />
                  )}
                  {error ? (
                    <p id={`${id}-error`} role="alert" className="shipment-tools__error">
                      {error}
                    </p>
                  ) : null}
                  <span className="shipment-tools__actions">
                    <Button
                      label={t(save.isPending ? 'shipmentFields.saving' : 'shipmentFields.save')}
                      kind="primary"
                      size="sm"
                      type="submit"
                      disabled={save.isPending}
                    />
                    <Button
                      label={t('common.cancel')}
                      kind="ghost"
                      size="sm"
                      disabled={save.isPending}
                      onClick={() => close(row.key)}
                    />
                  </span>
                </form>
              ) : (
                <>
                  <span className="shipment-tools__value">
                    <small>{label(row.key)}</small>
                    <bdi>{display(row.key, row.type, row.value)}</bdi>
                    {row.locked && locked ? <small>{locked}</small> : null}
                  </span>
                  {row.editable ? (
                    <span
                      className="shipment-tools__actions"
                      ref={(node) => {
                        editButtons.current.set(row.key, node);
                      }}
                    >
                      <Button
                        label={t('shipmentFields.edit')}
                        ariaLabel={`${t('shipmentFields.edit')} ${label(row.key)}`}
                        iconName="edit"
                        kind="ghost"
                        size="sm"
                        disabled={row.locked || save.isPending}
                        onClick={() => {
                          setError(null);
                          setDraft(isEmpty(row.value) ? '' : String(row.value));
                          setEditing(row.key);
                        }}
                      />
                    </span>
                  ) : null}
                </>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
