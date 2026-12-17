// Public tracking contact (#412): support cases that a verified tracking session opens to reach
// support or to send a masked in-app message to the active courier. The server marks them with
// `request_source = 'public_tracking_contact'` and `request_type_key` = `contact_support` or
// `courier_message` (supabase/migrations/20261217065430_public_tracking_contact_v1.sql).
import type { ReactNode } from 'react';
import { Chip } from '@/components/Chip';
import { KvGrid, type KvRow } from '@/components/KvGrid';
import { useI18n, type Translate } from '@/lib/i18n';

export const PUBLIC_TRACKING_CONTACT_SOURCE = 'public_tracking_contact';
/** `support_messages.actor_system` of customer messages from tracking; the message directory uses it as the author label. */
export const PUBLIC_TRACKING_ACTOR = 'public_tracking';

export type PublicTrackingContactKind = 'support' | 'courier';

export interface PublicTrackingContactInfo {
  kind: PublicTrackingContactKind;
  trackingNumber: string | null;
}

interface ContactCaseLike {
  subject?: unknown;
  request_source?: unknown;
  request_type_key?: unknown;
  tracking_number?: unknown;
  metadata?: unknown;
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function metadataOf(row: ContactCaseLike): Record<string, unknown> {
  const meta = row.metadata;
  return meta && typeof meta === 'object' && !Array.isArray(meta) ? (meta as Record<string, unknown>) : {};
}

const KIND_BY_REQUEST_TYPE: Record<string, PublicTrackingContactKind> = {
  contact_support: 'support',
  courier_message: 'courier',
};

/** Reads the contact kind from the generated columns, falling back to the metadata they derive from. */
export function publicTrackingContactInfo(
  row: ContactCaseLike | null | undefined,
): PublicTrackingContactInfo | null {
  if (!row) return null;
  const meta = metadataOf(row);
  const source = text(row.request_source) ?? text(meta.source);
  if (source !== PUBLIC_TRACKING_CONTACT_SOURCE) return null;
  const requestType = text(row.request_type_key) ?? text(meta.request_type);
  const kind = requestType ? KIND_BY_REQUEST_TYPE[requestType] : undefined;
  if (!kind) return null;
  return { kind, trackingNumber: text(row.tracking_number) ?? text(meta.tracking_number) };
}

export function publicTrackingContactKindLabel(kind: PublicTrackingContactKind, t: Translate): string {
  return kind === 'courier'
    ? t('supportCases.publicTrackingContact.kindCourier')
    : t('supportCases.publicTrackingContact.kindSupport');
}

/** Courier messages (and support messages sent without one) have no subject, so the case is named by its kind. */
export function supportCaseSubject(row: ContactCaseLike, t: Translate): string {
  const subject = text(row.subject);
  if (subject) return subject;
  const contact = publicTrackingContactInfo(row);
  if (!contact) return '';
  return contact.kind === 'courier'
    ? t('supportCases.publicTrackingContact.subjectCourier')
    : t('supportCases.publicTrackingContact.subjectSupport');
}

/** The message directory falls back to the raw `actor_system` key; show tracking customers by role instead. */
export function supportMessageAuthorName(label: string, t: Translate): string {
  return label === PUBLIC_TRACKING_ACTOR ? t('supportCases.publicTrackingContact.customerAuthor') : label;
}

export function PublicTrackingContactChip({ contact }: { contact: PublicTrackingContactInfo }) {
  const { t } = useI18n();
  return <Chip label={publicTrackingContactKindLabel(contact.kind, t)} kind="info" size="xs" />;
}

export function PublicTrackingContactPanel({
  contact,
  compact = false,
}: {
  contact: PublicTrackingContactInfo;
  compact?: boolean;
}) {
  const { t } = useI18n();
  const tracking: ReactNode = contact.trackingNumber ? (
    <bdi className="mono">{contact.trackingNumber}</bdi>
  ) : null;
  const rows: KvRow[] = [
    { key: 'tracking', label: t('supportCases.publicTrackingContact.tracking'), value: tracking },
    {
      key: 'request',
      label: t('supportCases.publicTrackingContact.request'),
      value: publicTrackingContactKindLabel(contact.kind, t),
    },
    {
      key: 'delivery',
      label: t('supportCases.publicTrackingContact.delivery'),
      value:
        contact.kind === 'courier'
          ? t('supportCases.publicTrackingContact.deliveryCourier')
          : t('supportCases.publicTrackingContact.deliverySupport'),
    },
  ];
  return (
    <div
      className="insight-card"
      data-testid="public-tracking-contact-panel"
      data-contact-kind={contact.kind}
      style={{ display: 'grid', gap: 8, margin: compact ? '0 14px 10px' : '0 0 14px' }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <span className="insight-card__label">{t('supportCases.publicTrackingContact.title')}</span>
        <PublicTrackingContactChip contact={contact} />
      </div>
      <KvGrid rows={rows} />
    </div>
  );
}
