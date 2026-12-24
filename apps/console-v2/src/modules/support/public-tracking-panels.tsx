// public-tracking-panels.tsx — panels that only show on public tracking support cases, loaded on
// demand from cases.tsx so the support cases chunk stays within its bundle budget: the change
// request review panel and the customer contact panel (#412).
import type { ReactNode } from 'react';
import { Button } from '@/components/Button';
import { Chip } from '@/components/Chip';
import { KvGrid, type KvRow } from '@/components/KvGrid';
import { CAP } from '@/lib/capabilities';
import { fill, useI18n } from '@/lib/i18n';
import { publicTrackingContactKindLabel, type PublicTrackingContactInfo } from './public-tracking-contact';
import {
  formatPayloadValue,
  humanizeKey,
  shortReference,
  type PublicTrackingReviewDecision,
  type PublicTrackingReviewInfo,
} from './support-case-format';

interface PublicTrackingReviewPanelProps {
  review: PublicTrackingReviewInfo;
  compact?: boolean;
  canAct: boolean;
  reason?: string;
  onReasonChange?: (value: string) => void;
  onReview?: (decision: PublicTrackingReviewDecision) => Promise<boolean | void> | boolean | void;
}

export function PublicTrackingReviewPanel({
  review,
  compact = false,
  canAct,
  reason = '',
  onReasonChange,
  onReview,
}: PublicTrackingReviewPanelProps) {
  const { t, fmtList, tCount } = useI18n();
  const rows: KvRow[] = [
    {
      key: 'tracking',
      label: t('supportCases.publicTrackingReviewPanel.tracking'),
      value: review.trackingNumber,
      mono: true,
    },
    {
      key: 'type',
      label: t('supportCases.publicTrackingReviewPanel.request'),
      value: review.requestType ? humanizeKey(review.requestType) : null,
    },
    {
      key: 'channel',
      label: t('supportCases.publicTrackingReviewPanel.channel'),
      value: review.channel ? humanizeKey(review.channel) : null,
    },
    {
      key: 'outcome',
      label: t('supportCases.publicTrackingReviewPanel.outcome'),
      value: review.outcome ? humanizeKey(review.outcome) : null,
    },
    {
      key: 'shipment_status',
      label: t('supportCases.publicTrackingReviewPanel.shipment'),
      value: review.shipmentStatus ? humanizeKey(review.shipmentStatus) : null,
    },
    {
      key: 'changed',
      label: t('supportCases.publicTrackingReviewPanel.changed'),
      value: review.changedFields.length ? fmtList(review.changedFields.map(humanizeKey)) : null,
    },
  ];
  const snapshotRows = [
    { label: t('supportCases.publicTrackingReviewPanel.before'), value: review.beforeSnapshot },
    { label: t('supportCases.publicTrackingReviewPanel.requested'), value: review.requestedSnapshot },
    { label: t('supportCases.publicTrackingReviewPanel.current'), value: review.currentSnapshot },
  ].filter((row) => row.value);
  return (
    <div
      className="insight-card"
      data-testid="public-tracking-review-panel"
      style={{
        display: 'grid',
        gap: 8,
        margin: compact ? '0 14px 10px' : '0 0 14px',
        borderColor: review.outcome === 'pending_review' ? 'var(--warn)' : 'var(--line)',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <span className="insight-card__label">
          {t('supportCases.publicTrackingReviewPanel.publicTrackingReview')}
        </span>
        <Chip
          label={
            review.outcome
              ? humanizeKey(review.outcome)
              : t('supportCases.publicTrackingReviewPanel.publicTracking')
          }
          kind={review.outcome === 'pending_review' ? 'warn' : 'good'}
          size="xs"
        />
        {review.reviewTaskId ? (
          <Chip
            label={fill(t('supportCases.publicTrackingReviewPanel.taskValue'), {
              value: String(shortReference(review.reviewTaskId)),
            })}
            kind="info"
            size="xs"
          />
        ) : null}
      </div>
      {review.changeSummary ? (
        <div data-testid="public-tracking-review-summary" style={{ fontSize: 12 }}>
          {review.changeSummary}
        </div>
      ) : null}
      <KvGrid rows={rows} />
      {!compact && snapshotRows.length > 0 ? (
        <div data-testid="public-tracking-review-snapshots" style={{ display: 'grid', gap: 6, fontSize: 11 }}>
          {snapshotRows.map((row) => (
            <div key={row.label}>
              <div className="eyebrow">{row.label}</div>
              <div className="mono" style={{ whiteSpace: 'pre-wrap' }}>
                {formatPayloadValue(row.label, row.value, t, tCount)}
              </div>
            </div>
          ))}
        </div>
      ) : null}
      {canAct ? (
        <div style={{ display: 'grid', gap: 8 }} data-testid="public-tracking-review-actions">
          <label style={{ display: 'grid', gap: 4, fontSize: 11 }}>
            <span className="eyebrow">{t('supportCases.publicTrackingReviewPanel.reviewReason')}</span>
            <textarea
              value={reason}
              onChange={(event) => onReasonChange?.(event.target.value)}
              placeholder={t('supportCases.publicTrackingReviewPanel.optionalReviewerNote')}
              rows={compact ? 2 : 3}
              style={{
                resize: 'vertical',
                minHeight: compact ? 48 : 64,
                border: '1px solid var(--line)',
                borderRadius: 6,
                background: 'var(--paper-2)',
                color: 'var(--ink)',
                padding: '6px 8px',
              }}
            />
          </label>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <Button
              label={t('supportCases.publicTrackingReviewPanel.approveChange')}
              iconName="check"
              kind="primary"
              size="sm"
              capability={CAP.MANUAL_REVIEW_RESOLVE}
              onClick={() => {
                void Promise.resolve(onReview?.('approved')).catch(() => undefined);
              }}
            />
            <Button
              label={t('supportCases.publicTrackingReviewPanel.rejectChange')}
              iconName="x"
              kind="danger"
              size="sm"
              capability={CAP.MANUAL_REVIEW_RESOLVE}
              onClick={() => {
                void Promise.resolve(onReview?.('rejected')).catch(() => undefined);
              }}
            />
          </div>
        </div>
      ) : null}
    </div>
  );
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
        <Chip label={publicTrackingContactKindLabel(contact.kind, t)} kind="info" size="xs" />
      </div>
      <KvGrid rows={rows} />
    </div>
  );
}
