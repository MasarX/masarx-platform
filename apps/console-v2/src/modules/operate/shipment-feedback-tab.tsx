// Shipment drawer Feedback tab (#408): the recipient's post-delivery rating, read from the
// tenant-scoped `feedback_events` registry resource that public tracking writes once per shipment.
// A low rating offers the support-case follow-up (#2582) when the caller may open cases.
import { Button } from '@/components/Button';
import { KvGrid, type KvRow } from '@/components/KvGrid';
import { StateView } from '@/components/StateView';
import { CAP } from '@/lib/capabilities';
import { fill, useI18n } from '@/lib/i18n';
import { useCapability } from '@/lib/identity';
import { useResourceList } from '@/lib/queries';
import { supportCaseFollowUpHref } from '@/lib/support-case-prefill';
import { useConsoleNavigator } from '@/lib/useConsoleNavigator';
import { isPermissionDeniedError } from './shipment-display';
import type { Shipment } from './shipments';
import {
  FEEDBACK_MAX_RATING,
  isLowRating,
  ratingStars,
  wholeStarRating,
  type DeliveryFeedbackRow,
} from './shipment-ratings';

export function FeedbackTab({
  shipment,
}: {
  shipment: Pick<Shipment, 'id'> & Partial<Pick<Shipment, 'tracking_number'>>;
}) {
  const { t, fmtNumber, fmtDateTime } = useI18n();
  const go = useConsoleNavigator();
  const canReadCases = useCapability(CAP.SUPPORT_READ);
  const canOpenCase = useCapability(CAP.SUPPORT_WRITE) && canReadCases;
  const query = useResourceList<DeliveryFeedbackRow>('feedback_events', {
    filter: { shipment_id: shipment.id },
    sort: { key: 'submitted_at', dir: 'desc' },
    page_size: 1,
  });

  if (query.isLoading) return <StateView kind="loading" title={t('shipments.feedback.loading')} />;
  if (query.error) {
    if (isPermissionDeniedError(query.error)) {
      return (
        <StateView
          kind="denied"
          title={t('shipments.feedback.unavailable')}
          hint={t('shipments.feedback.requiresShipmentRead')}
        />
      );
    }
    return (
      <StateView
        kind="error"
        title={t('shipments.feedback.unavailable')}
        onRetry={() => void query.refetch()}
      />
    );
  }

  const feedbackRows = Array.isArray(query.data?.rows) ? query.data.rows : [];
  const row = feedbackRows.find((item) => wholeStarRating(item.rating) != null);
  const rating = wholeStarRating(row?.rating);
  if (!row || rating == null) {
    return (
      <StateView kind="empty" title={t('shipments.feedback.none')} hint={t('shipments.feedback.noneHint')} />
    );
  }

  const comment = typeof row.comment === 'string' ? row.comment.trim() : '';
  const submittedAt = row.submitted_at || row.created_at || '';
  const rows: KvRow[] = [
    {
      key: 'rating',
      label: t('shipments.feedback.rating'),
      editable: false,
      value: (
        <span className="feedback-rating" data-rating={rating}>
          {/* Filled and outlined stars differ in shape; the text that follows carries the value. */}
          <span aria-hidden="true" style={{ color: 'var(--accent-ink)', marginInlineEnd: 6 }}>
            {ratingStars(rating)}
          </span>
          <bdi>
            {fill(t('shipments.feedback.ratingValue'), {
              rating: fmtNumber(rating),
              max: fmtNumber(FEEDBACK_MAX_RATING),
            })}
          </bdi>
        </span>
      ),
    },
    {
      key: 'comment',
      label: t('shipments.feedback.comment'),
      editable: false,
      value: comment ? (
        <bdi style={{ whiteSpace: 'pre-line', overflowWrap: 'anywhere' }}>{comment}</bdi>
      ) : (
        <span style={{ color: 'var(--ink-3)' }}>{t('shipments.feedback.noComment')}</span>
      ),
    },
    {
      key: 'submitted_at',
      label: t('shipments.feedback.submitted'),
      editable: false,
      value: submittedAt ? <bdi>{fmtDateTime(submittedAt)}</bdi> : null,
    },
    {
      key: 'channel',
      label: t('shipments.feedback.source'),
      editable: false,
      value: t(row.channel === 'web' ? 'shipments.feedback.channelWeb' : 'shipments.feedback.channelOther'),
    },
  ];

  return (
    <div className="rail-body">
      <KvGrid rows={rows} />
      {canOpenCase && isLowRating(rating) ? (
        <Button
          label={t('shipments.ratings.openCase')}
          kind="primary"
          size="sm"
          iconName="message"
          testId="feedback-open-support-case"
          onClick={() =>
            go(
              supportCaseFollowUpHref({
                shipmentId: shipment.id,
                tracking: shipment.tracking_number ?? null,
                rating,
              }),
            )
          }
        />
      ) : null}
    </div>
  );
}
