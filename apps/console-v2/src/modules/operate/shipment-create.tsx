// Create shipment: one wide dialog with three groups (full screen on a phone) that sends one intake request.
import { Suspense, lazy, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Button } from '@/components/Button';
import { Chip } from '@/components/Chip';
import { KvGrid } from '@/components/KvGrid';
import { Modal } from '@/components/Modal';
import { StateView } from '@/components/StateView';
import { sanitizeOperatorMessage } from '@/components/operatorMessages';
import type { MapBounds } from '@/components/OpenStreetMapTileLayer';
import { pushToast } from '@/components/toastStore';
import { getLookups } from '@/lib/api';
import { CAP } from '@/lib/capabilities';
import { dateInputValueInZone } from '@/lib/date-input';
import { englishT, fill, useI18n, type Translate } from '@/lib/i18n';
import { e164PhoneError, isE164PhoneNumber, normalizePhoneForMatch } from '@/lib/phone';
import { useCompleteResourceList, useCreateShipment, useResolveSettings } from '@/lib/queries';
import { reportError } from '@/lib/telemetry';
import type { LocationPoint, MapTileProvider } from './shipment-location-map';
import type { Shipment } from './shipments';
import './shipment-create.css';

const ShipmentLocationMap = lazy(() => import('./shipment-location-map'));

const RECIPIENT_LANGUAGE_LOOKUP_CATEGORY = 'language_code';
const ERROR_ID = 'shipment-create-error';
const LATITUDE_ID = 'shipment-create-address-latitude';
const LONGITUDE_ID = 'shipment-create-address-longitude';

function lookupDefaultValue(category: string): string | null {
  const list = (getLookups(category) ?? []) as Array<{ value: string; is_default?: boolean }>;
  return list.find((r) => r.is_default)?.value ?? null;
}

function operatorShipmentCreateErrorMessage(error: unknown, t: Translate = englishT): string {
  const message = error instanceof Error ? error.message : String(error ?? '');
  if (/shipment_status_not_allowed|status/i.test(message)) {
    return t('shipments.create.shipmentCreationIsBlockedBy');
  }
  if (/address amendment failed|geocode|address/i.test(message)) {
    return t('shipments.create.addressVerificationFailedCheckThe');
  }
  return sanitizeOperatorMessage(message, t('shipments.create.shipmentCouldNotBeCreated'));
}

/** The point on the map, once both typed coordinates are usable. */
function pointFrom(latitude: string, longitude: string): LocationPoint | null {
  if (!latitude.trim() || !longitude.trim()) return null;
  const lat = Number(latitude);
  const lng = Number(longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180)
    return null;
  return { lat, lng };
}

function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="shipment-create__group">
      <h3 className="shipment-create__group-title">{title}</h3>
      <div className="shipment-create__group-body">{children}</div>
    </section>
  );
}

function Field({
  id,
  label,
  required,
  span,
  children,
}: {
  id: string;
  label: string;
  required?: boolean;
  span?: 'half' | 'full';
  children: ReactNode;
}) {
  return (
    <div className={`shipment-create__field${span ? ` shipment-create__field--${span}` : ''}`}>
      <div className="shipment-create__label">
        <label htmlFor={id}>{label}</label>
        {required ? <span aria-hidden="true">*</span> : null}
      </div>
      {children}
    </div>
  );
}

export interface CreatedShipment {
  focus: string;
  readback: Shipment | null;
  reused: boolean;
}

export interface CreateShipmentDialogProps {
  tenantId: string | null;
  clientParam: string | null;
  senderParam: string | null;
  /** Reads the new shipment back from the lists; throws when it is not there yet. */
  requireVisibleReadback: (focus: string | null | undefined) => Promise<Shipment | null>;
  onCreated: (created: CreatedShipment) => void;
  onClose: () => void;
}

export function CreateShipmentDialog({
  tenantId,
  clientParam,
  senderParam,
  requireVisibleReadback,
  onCreated,
  onClose,
}: CreateShipmentDialogProps) {
  const { t, fmtNumber, timeZone } = useI18n();
  // AGENTS.md §2/§3: tenant currency for new shipment COD draft
  // resolves strictly from canonical `tenant_currency.iso_code`
  // (W30/G1). NO 'SAR' literal default.
  const tenantCurrencyPolicy = useResolveSettings('tenant_currency', undefined);
  const tenantCurrencyIso =
    (tenantCurrencyPolicy.data?.value as { iso_code?: string } | undefined)?.iso_code ?? '';
  const mapPolicy = useResolveSettings('map_policy', tenantId ? { organization_id: tenantId } : undefined);
  const mapPolicyValue = mapPolicy.data?.value as
    { tile_provider?: MapTileProvider; default_viewport?: MapBounds } | undefined;
  const phoneCountryPolicy = useResolveSettings(
    'tenant_phone_country_code',
    tenantId ? { organization_id: tenantId } : undefined,
  );
  const phoneCountryValue = phoneCountryPolicy.data?.value as { e164_prefix?: string } | undefined;
  const recipientPhonePlaceholder = phoneCountryValue?.e164_prefix
    ? `${phoneCountryValue.e164_prefix}5XXXXXXXX`
    : '+E.164';
  // Canonical UI shipment creation RPC. Manual intake sends one backend
  // envelope so recipient, shipment, destination address, and label
  // queueing stay one workflow-backed operator action.
  const createShipment = useCreateShipment();
  const defaultRecipientLanguage = lookupDefaultValue(RECIPIENT_LANGUAGE_LOOKUP_CATEGORY) ?? '';
  const defaultRecipientChannel = lookupDefaultValue('communication_channel') ?? '';
  const recipientLanguageOptions = useMemo(
    () => (getLookups(RECIPIENT_LANGUAGE_LOOKUP_CATEGORY) ?? []) as Array<{ value: string; label: string }>,
    [],
  );
  const recipientChannelOptions = useMemo(
    () => (getLookups('communication_channel') ?? []) as Array<{ value: string; label: string }>,
    [],
  );
  const [formState, setFormState] = useState({
    client_id: '',
    sender_id: '',
    recipient_id: '',
    // service_offering_id holds the selected catalog row. The backend
    // resolves the shipment service type from the selected offering and
    // row-driven policy, so the composer does not submit a literal default.
    service_offering_id: '',
    cod_amount: 0,
    cod_currency: tenantCurrencyIso,
    client_reference_number: '',
    promised_delivery_date: dateInputValueInZone(new Date(), timeZone),
  });
  const [codAmountText, setCodAmountText] = useState('0');
  const [recipientMode, setRecipientMode] = useState<'existing' | 'new'>('existing');
  const [recipientDraft, setRecipientDraft] = useState({
    name: '',
    phone_number: '',
    email: '',
    external_id: '',
    preferred_language: defaultRecipientLanguage,
    preferred_comm_channel: defaultRecipientChannel,
    quiet_hours_start: '',
    quiet_hours_end: '',
  });
  const [recipientSearch, setRecipientSearch] = useState('');
  const [addressDraft, setAddressDraft] = useState({
    line1: '',
    line2: '',
    district: '',
    city: '',
    postal_code: '',
    country: '',
    sa_short_code: '',
    latitude: '',
    longitude: '',
    building_number: '',
    additional_directions: '',
  });
  const clientFilter = useMemo(() => {
    const filter: Record<string, string> = {};
    if (tenantId) filter.organization_id = tenantId;
    if (clientParam) filter.id = clientParam;
    return Object.keys(filter).length ? { filter } : undefined;
  }, [tenantId, clientParam]);
  const senderFilter = useMemo(() => {
    const filter: Record<string, string> = {};
    if (tenantId) filter.organization_id_resolved = tenantId;
    if (clientParam) filter.client_id = clientParam;
    if (senderParam) filter.sender_id = senderParam;
    return Object.keys(filter).length ? { filter } : undefined;
  }, [tenantId, clientParam, senderParam]);
  const recipientFilter = useMemo(() => {
    const filter: Record<string, string> = {};
    if (tenantId) filter.organization_id = tenantId;
    if (clientParam) filter.client_id = clientParam;
    return Object.keys(filter).length ? { filter } : undefined;
  }, [tenantId, clientParam]);
  const offeringFilter = useMemo(
    () => (tenantId ? { filter: { organization_id: tenantId } } : undefined),
    [tenantId],
  );
  // CLAIM-CATALOG-OFFERINGS (Wave 2, Phase B). The service offering select used
  // to be a hardcoded ['standard','express','same_day'] tuple. It now reads
  // from the canonical service offering directory projection so live
  // backends expose the active/listable status without app-side joins or a
  // brittle dependency on a separately hydrated lookup cache.
  const offeringsQuery = useCompleteResourceList<{
    id: string;
    is_active: boolean;
    service_level_id?: string | null;
    level_name?: string | null;
    branch_name?: string | null;
    display_name?: string | null;
    base_price?: number | null;
    currency?: string | null;
    is_active_window?: boolean | null;
    is_archived?: boolean | null;
    is_draft?: boolean | null;
    metadata?: {
      display?: { name?: string; status?: string };
      base_price?: number;
      currency?: string;
    };
  }>('service_offering_directory', offeringFilter);
  const offeringRows = (offeringsQuery.data?.rows ?? []).filter((o) => {
    if (!o.is_active) return false;
    if (o.is_active_window === false) return false;
    if (o.is_archived || o.is_draft) return false;
    return true;
  });
  // W56-B-2 closure (F6) — `api.seed.{clients,senders,recipients}()`
  // migrated to canonical `useResourceList<T>('<resource_key>')`. The
  // registry entries already exist (clients/senders/recipients) so the
  // production cutover remains a single getSupabaseClient() branch flip
  // in `ui_list_resource_v1`.
  const clientsQuery = useCompleteResourceList<{ id: string; name: string }>('clients', clientFilter);
  const sendersQuery = useCompleteResourceList<{
    id: string;
    name: string;
    sender_id?: string;
    client_id?: string | null;
    status?: string | null;
  }>(senderFilter ? 'sender_summary' : 'senders', senderFilter);
  const recipientsQuery = useCompleteResourceList<{
    id: string;
    name: string;
    client_id?: string | null;
    phone_number?: string | null;
    phone?: string | null;
    external_id?: string | null;
  }>('recipients', recipientFilter);
  const seedRows = useMemo<{
    clients: Array<{ id: string; name: string }>;
    senders: Array<{ id: string; name: string; client_id?: string | null; status?: string | null }>;
    recipients: Array<{
      id: string;
      name: string;
      client_id?: string | null;
      phone_number?: string | null;
      phone?: string | null;
      external_id?: string | null;
    }>;
  } | null>(() => {
    if (clientsQuery.isLoading || sendersQuery.isLoading || recipientsQuery.isLoading) {
      return null;
    }
    return {
      clients: clientsQuery.data?.rows ?? [],
      senders: (sendersQuery.data?.rows ?? []).map((sender) => ({
        ...sender,
        id: sender.sender_id ?? sender.id,
      })),
      recipients: recipientsQuery.data?.rows ?? [],
    };
  }, [
    clientsQuery.isLoading,
    clientsQuery.data,
    sendersQuery.isLoading,
    sendersQuery.data,
    recipientsQuery.isLoading,
    recipientsQuery.data,
  ]);
  const shipmentDefaultsError =
    offeringsQuery.error ?? clientsQuery.error ?? sendersQuery.error ?? recipientsQuery.error;
  const [err, setErrState] = useState<{ message: string; field?: string } | null>(null);
  const setErr = (message: string, field?: string) => setErrState(message ? { message, field } : null);
  // Names the field an error belongs to; the effect below moves focus there.
  const fail = (field: string, message: string) => setErr(message, field);
  const [coordinatesOpen, setCoordinatesOpen] = useState(false);
  const [dryRunPreview, setDryRunPreview] = useState<Record<string, unknown> | null>(null);
  const [submitting, setSubmitting] = useState<boolean>(false);
  const selectedClientId = formState.client_id || clientParam || '';
  const activeSenderStatus = lookupDefaultValue('sender_status');
  const newRecipientReady =
    recipientDraft.name.trim().length > 0 && recipientDraft.phone_number.trim().length > 0;
  const availableSenders = useMemo(() => {
    const rows = seedRows?.senders ?? [];
    const clientRows =
      !selectedClientId || !rows.some((sender) => sender.client_id)
        ? rows
        : rows.filter((sender) => sender.client_id === selectedClientId);
    if (!activeSenderStatus) return clientRows;
    const activeValue = activeSenderStatus.toLowerCase();
    return clientRows.filter((sender) => {
      if (sender.status == null || sender.status === '') return true;
      return String(sender.status).toLowerCase() === activeValue;
    });
  }, [activeSenderStatus, seedRows, selectedClientId]);
  const availableRecipients = useMemo(() => {
    const rows = seedRows?.recipients ?? [];
    if (!selectedClientId) return rows;
    if (!rows.some((recipient) => recipient.client_id)) return rows;
    return rows.filter((recipient) => recipient.client_id === selectedClientId);
  }, [seedRows, selectedClientId]);
  const duplicateRecipient = useMemo(() => {
    if (recipientMode !== 'new') return null;
    const phone = normalizePhoneForMatch(recipientDraft.phone_number);
    const externalId = recipientDraft.external_id.trim().toLowerCase();
    if (!phone && !externalId) return null;
    return (
      availableRecipients.find((recipient) => {
        const recipientPhone = normalizePhoneForMatch(recipient.phone_number ?? recipient.phone ?? '');
        const recipientExternalId = String(recipient.external_id ?? '')
          .trim()
          .toLowerCase();
        return Boolean(
          (phone && recipientPhone && recipientPhone === phone) ||
          (externalId && recipientExternalId && recipientExternalId === externalId),
        );
      }) ?? null
    );
  }, [availableRecipients, recipientDraft.external_id, recipientDraft.phone_number, recipientMode]);
  const visibleRecipientOptions = useMemo(() => {
    const needle = recipientSearch.trim().toLowerCase();
    if (!needle) return availableRecipients;
    return availableRecipients.filter((recipient) =>
      [recipient.name, recipient.phone_number, recipient.phone, recipient.external_id].some((value) =>
        String(value ?? '')
          .toLowerCase()
          .includes(needle),
      ),
    );
  }, [availableRecipients, recipientSearch]);
  const recipientOptions = useMemo(() => {
    if (!formState.recipient_id) return visibleRecipientOptions;
    if (visibleRecipientOptions.some((recipient) => recipient.id === formState.recipient_id)) {
      return visibleRecipientOptions;
    }
    const selected = availableRecipients.find((recipient) => recipient.id === formState.recipient_id);
    return selected ? [selected, ...visibleRecipientOptions] : visibleRecipientOptions;
  }, [availableRecipients, formState.recipient_id, visibleRecipientOptions]);
  const recipientReady = recipientMode === 'new' ? newRecipientReady : !!formState.recipient_id;

  function selectExistingRecipient(recipientId: string) {
    setDryRunPreview(null);
    setRecipientMode('existing');
    setFormState((prev) => ({ ...prev, recipient_id: recipientId }));
    setRecipientSearch('');
    setErr('');
  }

  // Default the picker selection to the first available row once the
  // canonical reads resolve. Row-driven defaults — no hardcoded fallback
  // tenant ids; if any list resolves empty the form must surface the
  // gap upstream rather than masking it.
  useEffect(() => {
    if (!seedRows) return;
    setFormState((s) => {
      const client_id =
        s.client_id && seedRows.clients.some((client) => client.id === s.client_id)
          ? s.client_id
          : seedRows.clients[0]?.id || '';
      const sender_id =
        s.sender_id && availableSenders.some((sender) => sender.id === s.sender_id)
          ? s.sender_id
          : availableSenders[0]?.id || '';
      const recipient_id =
        s.recipient_id && availableRecipients.some((recipient) => recipient.id === s.recipient_id)
          ? s.recipient_id
          : availableRecipients[0]?.id || '';
      if (s.client_id === client_id && s.sender_id === sender_id && s.recipient_id === recipient_id) {
        return s;
      }
      return { ...s, client_id, sender_id, recipient_id };
    });
  }, [seedRows, availableSenders, availableRecipients]);

  useEffect(() => {
    if (!seedRows) return;
    if (availableRecipients.length === 0) {
      setRecipientMode('new');
    }
  }, [seedRows, availableRecipients.length]);

  // Pick the first active offering once the catalog resolves so the form
  // never submits an empty offering reference. Row-driven default — no
  // hardcoded fallback. If the catalog is empty the select stays empty
  // and the operator must address that upstream.
  useEffect(() => {
    if (!formState.service_offering_id && offeringRows.length > 0) {
      const first = offeringRows[0];
      if (first) setFormState((s) => ({ ...s, service_offering_id: first.id }));
    }
  }, [offeringRows, formState.service_offering_id]);

  function update<K extends keyof typeof formState>(key: K, value: (typeof formState)[K]) {
    setErr('');
    setDryRunPreview(null);
    setFormState((prev) => ({ ...prev, [key]: value }));
  }

  function updateRecipientDraft<K extends keyof typeof recipientDraft>(
    key: K,
    value: (typeof recipientDraft)[K],
  ) {
    setErr('');
    setDryRunPreview(null);
    setRecipientDraft((prev) => ({ ...prev, [key]: value }));
  }

  function updateAddressDraft<K extends keyof typeof addressDraft>(key: K, value: (typeof addressDraft)[K]) {
    setErr('');
    setDryRunPreview(null);
    setAddressDraft((prev) => ({ ...prev, [key]: value }));
  }

  function updateCodAmount(value: string) {
    setErr('');
    setDryRunPreview(null);
    setCodAmountText(value);
    const parsed = value.trim() ? Number(value) : 0;
    if (Number.isFinite(parsed)) {
      setFormState((prev) => ({ ...prev, cod_amount: parsed }));
    }
  }

  function updateClient(client_id: string) {
    setErr('');
    setDryRunPreview(null);
    setRecipientSearch('');
    setFormState((prev) => ({
      ...prev,
      client_id,
      sender_id: '',
      recipient_id: '',
    }));
  }

  async function submit(dryRun: boolean) {
    setErr('');
    setDryRunPreview(null);
    if (!formState.client_id) {
      fail('shipment-create-client', t('shipments.create.clientIsRequired'));
      return;
    }
    if (!formState.sender_id) {
      fail(
        'shipment-create-sender',
        availableSenders.length === 0
          ? t('shipments.create.noActiveSenderIsAvailable')
          : t('shipments.create.senderIsRequired'),
      );
      return;
    }
    if (!availableSenders.some((sender) => sender.id === formState.sender_id)) {
      fail('shipment-create-sender', t('shipments.create.senderMustBelongToThe'));
      return;
    }
    if (!formState.recipient_id) {
      if (recipientMode !== 'new') {
        fail('shipment-create-recipient', t('shipments.create.recipientIsRequired'));
        return;
      }
    }
    if (recipientMode === 'existing') {
      if (!availableRecipients.some((recipient) => recipient.id === formState.recipient_id)) {
        fail('shipment-create-recipient', t('shipments.create.recipientMustBelongToThe'));
        return;
      }
    } else {
      if (!recipientDraft.name.trim()) {
        fail('shipment-new-recipient-name', t('shipments.create.recipientNameIsRequired'));
        return;
      }
      if (!recipientDraft.phone_number.trim()) {
        fail('shipment-new-recipient-phone', t('shipments.create.recipientPhoneIsRequired'));
        return;
      }
      if (!isE164PhoneNumber(recipientDraft.phone_number)) {
        fail('shipment-new-recipient-phone', e164PhoneError(t('shipments.create.recipientPhone')));
        return;
      }
      if (duplicateRecipient) {
        fail(
          'shipment-new-recipient-phone',
          fill(t('shipments.create.recipientAlreadyExistsForThis'), {
            name: String(duplicateRecipient.name),
          }),
        );
        return;
      }
    }
    if (!formState.service_offering_id) {
      fail('shipment-create-service-offering', t('shipments.create.serviceOfferingIsRequired'));
      return;
    }
    if (!formState.client_reference_number) {
      fail('shipment-create-client-reference', t('shipments.create.clientReferenceIsRequired'));
      return;
    }
    if (!formState.promised_delivery_date) {
      fail('shipment-create-promised-date', t('shipments.create.promisedDateIsRequired'));
      return;
    }
    const codAmount = codAmountText.trim() ? Number(codAmountText) : 0;
    if (!Number.isFinite(codAmount) || codAmount < 0) {
      fail('shipment-create-cod-amount', t('shipments.create.codAmountMustBeZero'));
      return;
    }
    if (!addressDraft.line1.trim()) {
      fail('shipment-create-address-line1', t('shipments.create.addressLineIsRequired'));
      return;
    }
    if (!addressDraft.city.trim()) {
      fail('shipment-create-address-city', t('shipments.create.addressCityIsRequired'));
      return;
    }
    const latitudeText = addressDraft.latitude.trim();
    const longitudeText = addressDraft.longitude.trim();
    const hasLatitude = latitudeText.length > 0;
    const hasLongitude = longitudeText.length > 0;
    const latitude = hasLatitude ? Number(latitudeText) : null;
    const longitude = hasLongitude ? Number(longitudeText) : null;
    if (hasLatitude !== hasLongitude) {
      fail(hasLatitude ? LONGITUDE_ID : LATITUDE_ID, t('shipments.create.latitudeAndLongitudeMustBe'));
      return;
    }
    if (
      (hasLatitude && (!Number.isFinite(latitude) || latitude == null || latitude < -90 || latitude > 90)) ||
      (hasLongitude &&
        (!Number.isFinite(longitude) || longitude == null || longitude < -180 || longitude > 180))
    ) {
      fail(LATITUDE_ID, t('shipments.create.coordinatesMustBeValidLatitude'));
      return;
    }
    const shortNationalAddress = addressDraft.sa_short_code.trim().toUpperCase();
    const destinationAddress = {
      line1: addressDraft.line1.trim(),
      ...(addressDraft.line2.trim() ? { line2: addressDraft.line2.trim() } : {}),
      ...(addressDraft.district.trim() ? { district: addressDraft.district.trim() } : {}),
      city: addressDraft.city.trim(),
      ...(addressDraft.postal_code.trim() ? { postal_code: addressDraft.postal_code.trim() } : {}),
      ...(addressDraft.country.trim() ? { country: addressDraft.country.trim() } : {}),
      ...(shortNationalAddress ? { sa_short_code: shortNationalAddress } : {}),
      ...(latitude != null && longitude != null
        ? {
            latitude,
            longitude,
            coordinates: { latitude, longitude },
          }
        : {}),
      ...(addressDraft.building_number.trim()
        ? { building_number: addressDraft.building_number.trim() }
        : {}),
      ...(addressDraft.additional_directions.trim()
        ? { additional_directions: addressDraft.additional_directions.trim() }
        : {}),
    };
    const newRecipient =
      recipientMode === 'new'
        ? {
            name: recipientDraft.name.trim(),
            phone_number: recipientDraft.phone_number.trim(),
            ...(recipientDraft.email.trim() ? { email: recipientDraft.email.trim() } : {}),
            ...(recipientDraft.external_id.trim() ? { external_id: recipientDraft.external_id.trim() } : {}),
            ...(recipientDraft.preferred_language
              ? { preferred_language: recipientDraft.preferred_language }
              : {}),
            ...(recipientDraft.preferred_comm_channel
              ? { preferred_comm_channel: recipientDraft.preferred_comm_channel }
              : {}),
            ...(recipientDraft.quiet_hours_start
              ? { quiet_hours_start: recipientDraft.quiet_hours_start }
              : {}),
            ...(recipientDraft.quiet_hours_end ? { quiet_hours_end: recipientDraft.quiet_hours_end } : {}),
            communication_preferences: {
              source: 'console_v2.shipment_create_inline_recipient',
            },
          }
        : null;
    setSubmitting(true);
    try {
      const result = await createShipment.mutateAsync({
        organization_id: tenantId,
        client_id: formState.client_id,
        sender_id: formState.sender_id,
        recipient_id: recipientMode === 'existing' ? formState.recipient_id : undefined,
        new_recipient: newRecipient,
        destination_address: destinationAddress,
        service_offering_id: formState.service_offering_id,
        client_reference_number: formState.client_reference_number,
        cod_amount: codAmount,
        cod_currency: formState.cod_currency,
        promised_delivery_date: formState.promised_delivery_date,
        dry_run: dryRun,
      });
      if (dryRun) {
        setDryRunPreview(result as Record<string, unknown>);
        pushToast(t('shipments.create.shipmentRecipientAddressAndLabel'), 'info');
        return;
      }
      if (!result.shipment_id) {
        throw new Error('Shipment creation did not return a shipment id.');
      }
      const createdShipmentFocus =
        result.shipment_id ?? result.tracking_number ?? formState.client_reference_number;
      const createOperation = String(result.operation ?? '').toLowerCase();
      const reusedExistingShipment =
        result.status === 'manual_shipment_intake_reused' || createOperation.startsWith('reused');
      const createdShipmentReadback = await requireVisibleReadback(createdShipmentFocus);
      onClose();
      pushToast(
        [
          reusedExistingShipment
            ? t('shipments.create.existingShipmentOpened')
            : recipientMode === 'new'
              ? t('shipments.create.recipientShipmentAndAddressCreated')
              : t('shipments.create.shipmentAndAddressCreated'),
          reusedExistingShipment
            ? createOperation === 'reused_client_reference'
              ? t('shipments.create.duplicateClientReference')
              : t('shipments.create.duplicateReference')
            : result.label_job_id
              ? t('shipments.create.labelQueued')
              : null,
          result.tracking_number ?? formState.client_reference_number,
        ]
          .filter(Boolean)
          .join(' · '),
        'good',
      );
      if (createdShipmentFocus)
        onCreated({
          focus: createdShipmentFocus,
          readback: createdShipmentReadback,
          reused: reusedExistingShipment,
        });
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error ?? 'Shipment creation failed'));
      reportError(err, {
        surface: 'operate.shipments.create',
        operation: 'manual_shipment_final_create',
        organization_id: tenantId,
        client_id: formState.client_id,
        sender_id: formState.sender_id,
        service_offering_id: formState.service_offering_id,
        recipient_mode: recipientMode,
        has_destination_address: true,
        dry_run: false,
      });
      setErr(operatorShipmentCreateErrorMessage(err, t));
    } finally {
      setSubmitting(false);
    }
  }

  const errorField = err?.field;
  const coordinateError = errorField === LATITUDE_ID || errorField === LONGITUDE_ID;
  useEffect(() => {
    if (!errorField) return;
    if (coordinateError) setCoordinatesOpen(true);
    const id = window.requestAnimationFrame(() => document.getElementById(errorField)?.focus());
    return () => window.cancelAnimationFrame(id);
  }, [err, errorField, coordinateError]);

  // The result sits below the fields, so bring it into view when it arrives.
  const previewRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (dryRunPreview) previewRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [dryRunPreview]);

  const control = (id: string, required = false) => ({
    id,
    className: 'shipment-create__control',
    'aria-required': required || undefined,
    'aria-invalid': errorField === id || undefined,
    'aria-describedby': errorField === id ? ERROR_ID : undefined,
  });
  const chooseRecipientMode = (mode: 'existing' | 'new') => {
    setErr('');
    setDryRunPreview(null);
    setRecipientMode(mode);
  };
  const point = pointFrom(addressDraft.latitude, addressDraft.longitude);
  const setPoint = (next: LocationPoint | null) => {
    setErr('');
    setDryRunPreview(null);
    setAddressDraft((prev) => ({
      ...prev,
      latitude: next ? String(next.lat) : '',
      longitude: next ? String(next.lng) : '',
    }));
  };
  const submitCapabilities =
    recipientMode === 'new' ? [CAP.SHIPMENTS_WRITE, CAP.RECIPIENTS_WRITE] : [CAP.SHIPMENTS_WRITE];

  let body: ReactNode;
  if (shipmentDefaultsError) {
    body = (
      <StateView
        kind="error"
        title={t('shipments.create.shipmentDefaultsUnavailable')}
        hint={(shipmentDefaultsError as Error).message}
      />
    );
  } else if (!seedRows) {
    body = <StateView kind="loading" hint={t('shipments.create.loadingShipmentDefaults')} />;
  } else {
    body = (
      <>
        <Group title={t('shipments.create.groupSender')}>
          <div className="shipment-create__fields">
            <Field id="shipment-create-client" label={t('shipments.common.client')} required span="half">
              <select
                {...control('shipment-create-client', true)}
                value={formState.client_id}
                onChange={(e) => updateClient(e.target.value)}
              >
                {seedRows.clients.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </Field>
            <Field id="shipment-create-sender" label={t('shipments.common.sender')} required span="half">
              <select
                {...control('shipment-create-sender', true)}
                value={formState.sender_id}
                onChange={(e) => update('sender_id', e.target.value)}
              >
                {availableSenders.length === 0 ? (
                  <option value="" disabled>
                    {t('shipments.create.noActiveSenderConfigured')}
                  </option>
                ) : (
                  availableSenders.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))
                )}
              </select>
              {availableSenders.length === 0 ? (
                <p className="shipment-create__hint shipment-create__hint--warn">
                  {t('shipments.create.reactivateOrCreateASender')}
                </p>
              ) : null}
            </Field>
            <Field
              id="shipment-create-client-reference"
              label={t('shipments.common.clientReference')}
              required
              span="half"
            >
              <input
                {...control('shipment-create-client-reference', true)}
                type="text"
                placeholder={t('shipments.create.eGExamplemarket99281')}
                value={formState.client_reference_number}
                onChange={(e) => update('client_reference_number', e.target.value)}
              />
            </Field>
            <Field
              id="shipment-create-service-offering"
              label={t('shipments.create.serviceOffering')}
              required
              span="half"
            >
              <select
                {...control('shipment-create-service-offering', true)}
                data-testid="shipments-create-service-type"
                value={formState.service_offering_id}
                onChange={(e) => update('service_offering_id', e.target.value)}
              >
                {offeringRows.length === 0 ? (
                  <option value="" disabled>
                    {offeringsQuery.isLoading
                      ? t('shipments.create.loadingOfferings')
                      : t('shipments.create.noActiveServiceOfferingsConfigured')}
                  </option>
                ) : (
                  offeringRows.map((o) => {
                    const display =
                      (o.display_name ??
                        o.metadata?.display?.name ??
                        [o.level_name, o.branch_name].filter(Boolean).join(' · ')) ||
                      t('shipments.create.serviceOfferingDisplayPending');
                    const price = o.base_price ?? o.metadata?.base_price;
                    const ccy = o.currency ?? o.metadata?.currency ?? tenantCurrencyIso ?? '—';
                    return (
                      <option key={o.id} value={o.id}>
                        {price != null ? `${display} · ${price} ${ccy}` : display}
                      </option>
                    );
                  })
                )}
              </select>
            </Field>
          </div>
        </Group>

        <Group title={t('shipments.create.groupRecipient')}>
          <div
            role="group"
            aria-label={t('shipments.create.recipientMode')}
            className="shipment-create__modes"
          >
            <Button
              label={t('shipments.create.existing')}
              className={recipientMode === 'existing' ? 'is-selected' : undefined}
              onClick={() => chooseRecipientMode('existing')}
              disabled={availableRecipients.length === 0}
            />
            <Button
              label={t('shipments.create.newRecipient')}
              className={recipientMode === 'new' ? 'is-selected' : undefined}
              capability={CAP.RECIPIENTS_WRITE}
              onClick={() => chooseRecipientMode('new')}
            />
          </div>
          {recipientMode === 'existing' ? (
            <div className="shipment-create__fields">
              <Field id="shipment-create-recipient-search" label={t('shipments.create.find')} span="half">
                <input
                  {...control('shipment-create-recipient-search')}
                  aria-label={t('shipments.create.findRecipient')}
                  placeholder={t('shipments.create.namePhoneOrExternalId')}
                  value={recipientSearch}
                  onChange={(e) => {
                    setErr('');
                    setDryRunPreview(null);
                    setRecipientSearch(e.target.value);
                  }}
                />
                {recipientSearch.trim() && visibleRecipientOptions.length === 0 ? (
                  <div className="shipment-create__hint shipment-create__hint--row">
                    <span>{t('shipments.create.noMatchingRecipientForThis')}</span>
                    <Button
                      label={t('shipments.create.createNew')}
                      kind="ghost"
                      size="sm"
                      capability={CAP.RECIPIENTS_WRITE}
                      onClick={() => chooseRecipientMode('new')}
                    />
                  </div>
                ) : null}
              </Field>
              <Field
                id="shipment-create-recipient"
                label={t('shipments.common.recipient')}
                required
                span="half"
              >
                <select
                  {...control('shipment-create-recipient', true)}
                  value={formState.recipient_id}
                  onChange={(e) => update('recipient_id', e.target.value)}
                >
                  {recipientOptions.map((r) => (
                    <option key={r.id} value={r.id}>
                      {[r.name, r.phone_number ?? r.phone, r.external_id].filter(Boolean).join(' · ')}
                    </option>
                  ))}
                </select>
              </Field>
            </div>
          ) : (
            <div className="shipment-create__fields">
              <Field
                id="shipment-new-recipient-name"
                label={t('shipments.create.recipientName')}
                required
                span="half"
              >
                <input
                  {...control('shipment-new-recipient-name', true)}
                  value={recipientDraft.name}
                  onChange={(e) => updateRecipientDraft('name', e.target.value)}
                />
              </Field>
              <Field
                id="shipment-new-recipient-phone"
                label={t('shipments.create.recipientPhone')}
                required
                span="half"
              >
                <input
                  {...control('shipment-new-recipient-phone', true)}
                  type="tel"
                  placeholder={recipientPhonePlaceholder}
                  value={recipientDraft.phone_number}
                  onChange={(e) => updateRecipientDraft('phone_number', e.target.value)}
                />
              </Field>
              <Field
                id="shipment-new-recipient-email"
                label={t('shipments.create.recipientEmail')}
                span="half"
              >
                <input
                  {...control('shipment-new-recipient-email')}
                  type="email"
                  value={recipientDraft.email}
                  onChange={(e) => updateRecipientDraft('email', e.target.value)}
                />
              </Field>
              <Field
                id="shipment-new-recipient-external"
                label={t('shipments.create.recipientExternalId')}
                span="half"
              >
                <input
                  {...control('shipment-new-recipient-external')}
                  value={recipientDraft.external_id}
                  onChange={(e) => updateRecipientDraft('external_id', e.target.value)}
                />
              </Field>
              <Field id="shipment-new-recipient-lang" label={t('shipments.common.language')} span="half">
                <select
                  {...control('shipment-new-recipient-lang')}
                  value={recipientDraft.preferred_language}
                  onChange={(e) => updateRecipientDraft('preferred_language', e.target.value)}
                >
                  {recipientLanguageOptions.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </Field>
              <Field id="shipment-new-recipient-channel" label={t('shipments.common.channel')} span="half">
                <select
                  {...control('shipment-new-recipient-channel')}
                  value={recipientDraft.preferred_comm_channel}
                  onChange={(e) => updateRecipientDraft('preferred_comm_channel', e.target.value)}
                >
                  {recipientChannelOptions.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </Field>
              <Field
                id="shipment-new-recipient-quiet-from"
                label={t('shipments.common.quietFrom')}
                span="half"
              >
                <input
                  {...control('shipment-new-recipient-quiet-from')}
                  type="time"
                  value={recipientDraft.quiet_hours_start}
                  onChange={(e) => updateRecipientDraft('quiet_hours_start', e.target.value)}
                />
              </Field>
              <Field id="shipment-new-recipient-quiet-to" label={t('shipments.common.quietTo')} span="half">
                <input
                  {...control('shipment-new-recipient-quiet-to')}
                  type="time"
                  value={recipientDraft.quiet_hours_end}
                  onChange={(e) => updateRecipientDraft('quiet_hours_end', e.target.value)}
                />
              </Field>
              {duplicateRecipient ? (
                <div className="shipment-create__field--full shipment-create__hint shipment-create__hint--row shipment-create__hint--warn">
                  <span>
                    {t('shipments.create.existingRecipientMatch')} {duplicateRecipient.name}
                  </span>
                  <Button
                    label={t('shipments.create.useExisting')}
                    kind="ghost"
                    size="sm"
                    onClick={() => selectExistingRecipient(duplicateRecipient.id)}
                  />
                </div>
              ) : null}
            </div>
          )}

          <div className="shipment-create__address">
            <div className="shipment-create__fields">
              <Field
                id="shipment-create-address-line1"
                label={t('shipments.create.addressLine')}
                required
                span="full"
              >
                <input
                  {...control('shipment-create-address-line1', true)}
                  placeholder={t('shipments.create.buildingStreetLandmark')}
                  value={addressDraft.line1}
                  onChange={(e) => updateAddressDraft('line1', e.target.value)}
                />
              </Field>
              <Field
                id="shipment-create-address-line2"
                label={t('shipments.create.addressLine2')}
                span="full"
              >
                <input
                  {...control('shipment-create-address-line2')}
                  placeholder={t('shipments.create.apartmentFloorSuite')}
                  value={addressDraft.line2}
                  onChange={(e) => updateAddressDraft('line2', e.target.value)}
                />
              </Field>
              <Field id="shipment-create-address-district" label={t('shipments.common.district')} span="half">
                <input
                  {...control('shipment-create-address-district')}
                  value={addressDraft.district}
                  onChange={(e) => updateAddressDraft('district', e.target.value)}
                />
              </Field>
              <Field
                id="shipment-create-address-city"
                label={t('shipments.common.city')}
                required
                span="half"
              >
                <input
                  {...control('shipment-create-address-city', true)}
                  value={addressDraft.city}
                  onChange={(e) => updateAddressDraft('city', e.target.value)}
                />
              </Field>
              <Field
                id="shipment-create-address-building"
                label={t('shipments.create.buildingNo')}
                span="half"
              >
                <input
                  {...control('shipment-create-address-building')}
                  value={addressDraft.building_number}
                  onChange={(e) => updateAddressDraft('building_number', e.target.value)}
                />
              </Field>
              <Field id="shipment-create-address-postal" label={t('shipments.create.postalCode')} span="half">
                <input
                  {...control('shipment-create-address-postal')}
                  value={addressDraft.postal_code}
                  onChange={(e) => updateAddressDraft('postal_code', e.target.value)}
                />
              </Field>
              <Field
                id="shipment-create-address-short-code"
                label={t('shipments.create.saudiShortNationalAddress')}
                span="half"
              >
                <input
                  {...control('shipment-create-address-short-code')}
                  placeholder={t('shipments.create.eGRnqa7082')}
                  value={addressDraft.sa_short_code}
                  onChange={(e) => updateAddressDraft('sa_short_code', e.target.value)}
                />
              </Field>
              <Field id="shipment-create-address-country" label={t('shipments.common.country')} span="half">
                <input
                  {...control('shipment-create-address-country')}
                  placeholder={t('shipments.create.policyDefaultWhenBlank')}
                  value={addressDraft.country}
                  onChange={(e) => updateAddressDraft('country', e.target.value)}
                />
              </Field>
            </div>
            <div className="shipment-create__location">
              {mapPolicyValue?.default_viewport && mapPolicyValue.tile_provider ? (
                <Suspense fallback={<div className="shipment-create__map-placeholder" />}>
                  <ShipmentLocationMap
                    point={point}
                    onChange={setPoint}
                    viewport={mapPolicyValue.default_viewport}
                    tileProvider={mapPolicyValue.tile_provider}
                  />
                </Suspense>
              ) : null}
              <div className="shipment-create__hint shipment-create__hint--row" role="status">
                {point ? (
                  <>
                    <span>
                      {t('shipments.create.pinSet')}{' '}
                      <bdi className="mono">
                        {[point.lat, point.lng]
                          .map((value) => fmtNumber(value, { maximumFractionDigits: 6 }))
                          .join(', ')}
                      </bdi>
                    </span>
                    <Button
                      label={t('shipments.create.pinRemove')}
                      kind="ghost"
                      size="sm"
                      onClick={() => setPoint(null)}
                    />
                  </>
                ) : null}
              </div>
              <details
                className="shipment-create__coordinates"
                open={coordinatesOpen}
                onToggle={(e) => setCoordinatesOpen(e.currentTarget.open)}
              >
                <summary>{t('shipments.create.enterCoordinates')}</summary>
                <div className="shipment-create__fields">
                  <Field id={LATITUDE_ID} label={t('shipments.create.latitude')} span="half">
                    <input
                      {...control(LATITUDE_ID)}
                      type="text"
                      inputMode="decimal"
                      value={addressDraft.latitude}
                      onChange={(e) => updateAddressDraft('latitude', e.target.value)}
                    />
                  </Field>
                  <Field id={LONGITUDE_ID} label={t('shipments.create.longitude')} span="half">
                    <input
                      {...control(LONGITUDE_ID)}
                      type="text"
                      inputMode="decimal"
                      value={addressDraft.longitude}
                      onChange={(e) => updateAddressDraft('longitude', e.target.value)}
                    />
                  </Field>
                </div>
              </details>
            </div>
          </div>
        </Group>

        <Group title={t('shipments.create.groupDelivery')}>
          <div className="shipment-create__fields">
            <Field
              id="shipment-create-promised-date"
              label={t('shipments.create.promisedDate')}
              required
              span="half"
            >
              <input
                {...control('shipment-create-promised-date', true)}
                type="date"
                value={formState.promised_delivery_date}
                onInput={(e) => update('promised_delivery_date', e.currentTarget.value)}
                onChange={(e) => update('promised_delivery_date', e.target.value)}
              />
            </Field>
            <Field
              id="shipment-create-cod-amount"
              label={fill(t('shipments.create.codAmountWithCurrency'), {
                currency: tenantCurrencyIso || '—',
              })}
              span="half"
            >
              <input
                {...control('shipment-create-cod-amount')}
                type="text"
                inputMode="decimal"
                pattern="[0-9]*[.]?[0-9]*"
                value={codAmountText}
                onChange={(e) => updateCodAmount(e.target.value)}
              />
            </Field>
            <Field id="shipment-create-address-notes" label={t('shipments.create.deliveryNotes')} span="full">
              <input
                {...control('shipment-create-address-notes')}
                value={addressDraft.additional_directions}
                onChange={(e) => updateAddressDraft('additional_directions', e.target.value)}
              />
            </Field>
          </div>
        </Group>

        {dryRunPreview ? (
          <div
            ref={previewRef}
            data-testid="shipment-create-preview-status"
            className="shipment-create__preview"
          >
            <div className="shipment-create__preview-head">
              <strong>{t('common.preview')}</strong>
              <Chip kind="info" label={t('shipments.create.noShipmentCreatedYet')} />
            </div>
            <KvGrid
              rows={[
                {
                  key: 'status',
                  label: t('shipments.common.status'),
                  value: String(
                    dryRunPreview.status ??
                      dryRunPreview.workflow_status ??
                      t('shipments.create.previewedStatus'),
                  ),
                },
                {
                  key: 'workflow_run',
                  label: t('shipments.common.workflow'),
                  value: dryRunPreview.workflow_run_id
                    ? t('shipments.common.ready')
                    : t('shipments.common.pending'),
                },
                {
                  key: 'correlation',
                  label: t('shipments.common.activity'),
                  value: dryRunPreview.correlation_id
                    ? t('shipments.create.prepared')
                    : t('shipments.common.pending'),
                },
                {
                  key: 'recipient_mode',
                  label: t('shipments.create.recipientMode'),
                  value:
                    recipientMode === 'new'
                      ? t('shipments.create.inlineNewRecipient')
                      : t('shipments.create.existingRecipient'),
                },
                {
                  key: 'label_job',
                  label: t('shipments.create.label'),
                  value: dryRunPreview.label_job_id
                    ? t('shipments.create.readyAfterCreation')
                    : t('shipments.create.notQueuedInPreview'),
                },
              ]}
            />
          </div>
        ) : null}
      </>
    );
  }

  const ready = !shipmentDefaultsError && seedRows;

  return (
    <Modal
      open
      title={t('shipments.create.newShipment')}
      className="shipment-create"
      onClose={onClose}
      footer={
        <>
          {err ? (
            <p id={ERROR_ID} role="alert" className="shipment-create__error">
              {err.message}
            </p>
          ) : ready ? (
            <p className="shipment-create__note">{t('shipments.create.requiredHint')}</p>
          ) : null}
          <Button label={t('common.cancel', 'Cancel')} kind="ghost" onClick={onClose} disabled={submitting} />
          {ready ? (
            <>
              <Button
                label={t('shipments.create.previewCreation')}
                capabilities={submitCapabilities}
                onClick={() => submit(true)}
                disabled={submitting}
              />
              <Button
                label={submitting ? t('shipments.create.creating') : t('common.create')}
                kind="primary"
                capabilities={submitCapabilities}
                onClick={() => submit(false)}
                disabled={
                  submitting ||
                  !formState.client_id ||
                  !formState.sender_id ||
                  !recipientReady ||
                  !formState.service_offering_id
                }
              />
            </>
          ) : null}
        </>
      }
    >
      {body}
    </Modal>
  );
}
