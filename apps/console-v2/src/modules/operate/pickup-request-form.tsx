// pickup-request-form.tsx: create a pickup request with ordinary address fields.
// The payload is the one create_pickup_request_v1 already takes: `origin_address`
// stays an object with the same keys, built from the fields below.
import { useId, useRef, useState, type FormEvent } from 'react';
import { OrganizationTimeNote } from '@/components/OrganizationTimeNote';
import { Button } from '@/components/Button';
import { StateView } from '@/components/StateView';
import { pushToast } from '@/components/toastStore';
import { CAP } from '@/lib/capabilities';
import { dateTimeInputValueInZone, zonedDateTimeInputToUtc } from '@/lib/date-input';
import { fill, useI18n } from '@/lib/i18n';
import { useCompleteResourceList, useResourceRowsByIds } from '@/lib/queries';
import { createPickupRequestStrict, nonEmptyString } from './pickup-commands';
import './pickup-request-form.css';

export interface PickupRequestReadback {
  shipmentId: string;
  trackingNumber?: string;
  clientReferenceNumber?: string;
  rpc: string;
  refreshedAt: string;
}

/** The parts of a listed request that can start a new one. */
export interface KnownPickup extends Record<string, unknown> {
  client_id: string;
  sender_id: string;
}

interface PartyRow extends Record<string, unknown> {
  id: string;
  name?: string | null;
  display_name?: string | null;
}

interface SenderRow extends PartyRow {
  client_id?: string | null;
  warehouse_address_id?: string | null;
  effective_warehouse_id?: string | null;
}

const ADDRESS_FIELDS = [
  'line1',
  'line2',
  'building_number',
  'district',
  'city',
  'province',
  'postal_code',
  'country',
  'additional_directions',
] as const;
type AddressField = (typeof ADDRESS_FIELDS)[number];
type OriginAddress = Partial<Record<AddressField | 'raw_input', string>>;

function pickAddress(row: Record<string, unknown> | undefined, prefix = ''): OriginAddress | null {
  if (!row) return null;
  const address: OriginAddress = {};
  for (const field of ADDRESS_FIELDS) {
    const value = nonEmptyString(row[`${prefix}${field}`]);
    if (value) address[field] = value.trim();
  }
  if (!address.line1 && !address.city) return null;
  const raw = nonEmptyString(row[`${prefix}raw_input`]);
  if (raw) address.raw_input = raw.trim();
  return address;
}

function partyLabel(row: PartyRow): string {
  return String(row.display_name ?? row.name ?? row.id).trim();
}

export function CreatePickupRequestBody({
  orgId,
  existingRequests,
  onCreated,
  onCancel,
}: {
  orgId: string | null;
  existingRequests: KnownPickup[];
  onCreated: (readback: PickupRequestReadback) => Promise<void>;
  onCancel: () => void;
}) {
  const fieldId = useId();
  const { t, timeZone } = useI18n();
  const formRef = useRef<HTMLFormElement>(null);
  const clients = useCompleteResourceList<PartyRow>('clients').data?.rows ?? [];
  const allSenders = useCompleteResourceList<SenderRow>('senders').data?.rows ?? [];

  const [pickedClient, setPickedClient] = useState<string | null>(null);
  const [pickedSender, setPickedSender] = useState<string | null>(null);
  const clientId = pickedClient ?? clients[0]?.id ?? existingRequests[0]?.client_id ?? '';
  const senders = allSenders.filter((sender) => !sender.client_id || sender.client_id === clientId);
  const fallbackSenderId = allSenders.length ? '' : (existingRequests[0]?.sender_id ?? '');
  const senderId = pickedSender ?? senders[0]?.id ?? fallbackSenderId;

  // The window is typed and shown in the tenant's zone. Null until edited, so the default follows that zone once it loads.
  const [openedAt] = useState(() => Date.now());
  const minutesAfterOpening = (minutes: number) =>
    dateTimeInputValueInZone(new Date(openedAt + minutes * 60_000), timeZone);
  const [typedStart, setWindowStart] = useState<string | null>(null);
  const [typedEnd, setWindowEnd] = useState<string | null>(null);
  const windowStart = typedStart ?? minutesAfterOpening(60);
  const windowEnd = typedEnd ?? minutesAfterOpening(180);
  const [boxCount, setBoxCount] = useState('1');
  const [clientReferenceNumber, setClientReferenceNumber] = useState(() => `PICKUP-CONSOLE-${Date.now()}`);
  const [trackingNumber, setTrackingNumber] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [tried, setTried] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // The sender's own address comes first, then the address of its latest listed pickup.
  const sender = allSenders.find((row) => row.id === senderId);
  const addressId = sender?.effective_warehouse_id ?? sender?.warehouse_address_id ?? '';
  const addressQuery = useResourceRowsByIds('addresses', addressId ? [addressId] : []);
  const senderAddress =
    pickAddress(addressQuery.data?.rows[0]) ??
    pickAddress(
      existingRequests.find(
        (row) => senderId && row.sender_id === senderId && nonEmptyString(row.origin_line1),
      ),
      'origin_',
    );
  // Null until the person types: the address then follows the chosen sender.
  const [typedAddress, setTypedAddress] = useState<OriginAddress | null>(null);
  const address = typedAddress ?? senderAddress ?? { country: 'SA' };

  function setAddressField(field: AddressField, value: string) {
    // The one-line address no longer matches once a part of it changes.
    const { raw_input: _stale, ...parts } = address;
    setTypedAddress({ ...parts, [field]: value });
  }

  const missing = {
    client: !clientId,
    line1: !address.line1?.trim(),
    city: !address.city?.trim(),
    window: !windowStart || !windowEnd || windowEnd <= windowStart,
  };

  async function submit(event: FormEvent) {
    event.preventDefault();
    setTried(true);
    if (!orgId) {
      setError(t('pickups.form.noTenant'));
      return;
    }
    if (Object.values(missing).some(Boolean)) {
      requestAnimationFrame(() =>
        formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus(),
      );
      return;
    }
    const start = zonedDateTimeInputToUtc(windowStart, timeZone);
    const end = zonedDateTimeInputToUtc(windowEnd, timeZone);
    if (!start || !end) {
      setError(t('modules.pickups.invalidWindowTime'));
      return;
    }
    const parts = Object.fromEntries(
      ADDRESS_FIELDS.map((field) => [field, address[field]?.trim() ?? '']).filter(([, value]) => value),
    ) as OriginAddress;
    setSubmitting(true);
    setError(null);
    try {
      const res = await createPickupRequestStrict({
        organization_id: orgId,
        client_id: clientId,
        sender_id: senderId || null,
        requested_window_start_at: start,
        requested_window_end_at: end,
        box_count: Number.parseInt(boxCount, 10) || 1,
        tracking_number: trackingNumber || null,
        client_reference_number: clientReferenceNumber || null,
        origin_address: {
          raw_input:
            address.raw_input ?? [parts.line1, parts.district, parts.city].filter(Boolean).join(', '),
          ...parts,
        },
        metadata: {
          source: 'console-v2.operate.pickups.create_request',
        },
      });
      await onCreated({
        shipmentId: res.shipment_id,
        trackingNumber: nonEmptyString(res.tracking_number) ?? undefined,
        clientReferenceNumber: clientReferenceNumber || undefined,
        rpc: 'create_pickup_request_v1',
        refreshedAt: new Date().toISOString(),
      });
      pushToast(
        res.tracking_number
          ? fill(t('pickups.toast.requestCreatedTracking'), { tracking: res.tracking_number })
          : t('pickups.toast.requestCreated'),
        'good',
      );
    } catch {
      setError(t('pickups.form.failed'));
      pushToast(t('pickups.toast.requestFailed'), 'danger');
    } finally {
      setSubmitting(false);
    }
  }

  function invalidProps(name: keyof typeof missing) {
    return tried && missing[name]
      ? { 'aria-invalid': true, 'aria-describedby': `${fieldId}-${name}-error` }
      : {};
  }
  function fieldError(name: keyof typeof missing) {
    return tried && missing[name] ? (
      <span id={`${fieldId}-${name}-error`} className="pickup-form__error">
        {t(`pickups.form.missing.${name}`)}
      </span>
    ) : null;
  }
  function addressInput(field: AddressField, wide = false) {
    const required = field === 'line1' || field === 'city';
    return (
      <div key={field} className={`field${wide ? ' pickup-form__wide' : ''}`}>
        <label htmlFor={`${fieldId}-${field}`} className="field__label">
          {t(`pickups.form.address.${field}`)}
        </label>
        <input
          id={`${fieldId}-${field}`}
          data-testid={`pickup-create-request-${field}`}
          value={address[field] ?? ''}
          onChange={(e) => setAddressField(field, e.target.value)}
          aria-required={required || undefined}
          {...(required ? invalidProps(field) : {})}
        />
        {required ? fieldError(field) : null}
      </div>
    );
  }

  return (
    <form ref={formRef} className="pickup-form" noValidate onSubmit={(event) => void submit(event)}>
      <div className="pickup-form__grid pickup-form__grid--stack">
        <div className="field">
          <label htmlFor={`${fieldId}-client`} className="field__label">
            {t('pickups.form.client')}
          </label>
          <select
            id={`${fieldId}-client`}
            data-testid="pickup-create-request-client"
            value={clientId}
            onChange={(e) => {
              setPickedClient(e.target.value);
              setPickedSender(null);
            }}
            {...invalidProps('client')}
          >
            {clientId && !clients.some((client) => client.id === clientId) ? (
              <option value={clientId}>{clientId}</option>
            ) : null}
            {clients.map((client) => (
              <option key={client.id} value={client.id}>
                {partyLabel(client)}
              </option>
            ))}
          </select>
          {fieldError('client')}
        </div>
        <div className="field">
          <label htmlFor={`${fieldId}-sender`} className="field__label">
            {t('pickups.form.sender')}
          </label>
          <select
            id={`${fieldId}-sender`}
            data-testid="pickup-create-request-sender"
            value={senderId}
            onChange={(e) => setPickedSender(e.target.value)}
          >
            <option value="">{t('pickups.form.noSender')}</option>
            {senderId && !senders.some((row) => row.id === senderId) ? (
              <option value={senderId}>{senderId}</option>
            ) : null}
            {senders.map((row) => (
              <option key={row.id} value={row.id}>
                {partyLabel(row)}
              </option>
            ))}
          </select>
        </div>
      </div>

      <fieldset className="pickup-form__address">
        <legend className="eyebrow">{t('pickups.form.originAddress')}</legend>
        {senderAddress ? (
          <div className="pickup-form__source">
            <span>{typedAddress ? t('pickups.form.addressTyped') : t('pickups.form.addressFromSender')}</span>
            {typedAddress ? (
              <Button
                size="sm"
                kind="ghost"
                label={t('pickups.form.useSenderAddress')}
                onClick={() => setTypedAddress(null)}
              />
            ) : null}
          </div>
        ) : null}
        {addressInput('line1', true)}
        <div className="pickup-form__grid">
          {addressInput('building_number')}
          {addressInput('district')}
          {addressInput('city')}
          {addressInput('postal_code')}
        </div>
        <details>
          <summary>{t('pickups.form.moreAddress')}</summary>
          <div className="pickup-form__grid">
            {addressInput('line2')}
            {addressInput('province')}
            {addressInput('country')}
            {addressInput('additional_directions')}
          </div>
        </details>
      </fieldset>

      <div className="pickup-form__grid pickup-form__grid--stack">
        <div className="field">
          <label htmlFor={`${fieldId}-window-start`} className="field__label">
            {t('pickups.form.windowStart')}
          </label>
          <input
            id={`${fieldId}-window-start`}
            data-testid="pickup-create-request-window-start"
            type="datetime-local"
            value={windowStart}
            onChange={(e) => setWindowStart(e.target.value)}
          />
        </div>
        <div className="field">
          <label htmlFor={`${fieldId}-window-end`} className="field__label">
            {t('pickups.form.windowEnd')}
          </label>
          <input
            id={`${fieldId}-window-end`}
            data-testid="pickup-create-request-window-end"
            type="datetime-local"
            value={windowEnd}
            onChange={(e) => setWindowEnd(e.target.value)}
            {...invalidProps('window')}
          />
          {fieldError('window')}
          <OrganizationTimeNote />
        </div>
        <div className="field">
          <label htmlFor={`${fieldId}-boxes`} className="field__label">
            {t('pickups.form.boxes')}
          </label>
          <input
            id={`${fieldId}-boxes`}
            data-testid="pickup-create-request-box-count"
            type="number"
            min={1}
            value={boxCount}
            onChange={(e) => setBoxCount(e.target.value)}
          />
        </div>
        <div className="field">
          <label htmlFor={`${fieldId}-tracking-number`} className="field__label">
            {t('pickups.form.trackingNumber')}
          </label>
          <input
            id={`${fieldId}-tracking-number`}
            data-testid="pickup-create-request-tracking"
            value={trackingNumber}
            onChange={(e) => setTrackingNumber(e.target.value)}
            placeholder={t('pickups.form.optional')}
          />
        </div>
        <div className="field pickup-form__wide">
          <label htmlFor={`${fieldId}-client-reference`} className="field__label">
            {t('pickups.form.clientReference')}
          </label>
          <input
            id={`${fieldId}-client-reference`}
            data-testid="pickup-create-request-client-reference"
            value={clientReferenceNumber}
            onChange={(e) => setClientReferenceNumber(e.target.value)}
            placeholder={t('pickups.form.optional')}
          />
        </div>
      </div>
      {error ? <StateView kind="error" title={t('pickups.form.failedTitle')} hint={error} /> : null}
      <div className="pickup-form__actions">
        <Button label={t('common.cancel')} kind="ghost" onClick={onCancel} />
        <Button
          type="submit"
          label={t('pickups.createRequestTitle')}
          kind="primary"
          capability={CAP.SHIPMENTS_WRITE}
          disabled={submitting}
          testId="pickup-create-request-submit"
        />
      </div>
    </form>
  );
}
