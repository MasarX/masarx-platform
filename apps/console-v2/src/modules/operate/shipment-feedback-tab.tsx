// Shipment drawer Feedback tab (#408): the recipient's post-delivery rating, read from the
// tenant-scoped `feedback_events` registry resource that public tracking writes once per shipment.
import { KvGrid, type KvRow } from '@/components/KvGrid';
import { StateView } from '@/components/StateView';
import { fill, useI18n } from '@/lib/i18n';
import { useResourceList } from '@/lib/queries';
import { isPermissionDeniedError, type Shipment } from './shipments';

export const FEEDBACK_MAX_RATING = 5;

export interface DeliveryFeedbackRow {
  id: string;
  shipment_id: string;
  driver_user_id?: string | null;
  channel?: string | null;
  rating?: number | null;
  comment?: string | null;
  submitted_at?: string | null;
  created_at?: string | null;
}

// Ratings are whole stars from 1 to 5; anything else is treated as no rating.
function wholeStarRating(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= FEEDBACK_MAX_RATING
    ? value
    : null;
}

export function FeedbackTab({ shipment }: { shipment: Pick<Shipment, 'id'> }) {
  const { t, fmtNumber, fmtDateTime } = useI18n();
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
            {'★'.repeat(rating) + '☆'.repeat(FEEDBACK_MAX_RATING - rating)}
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
    </div>
  );
}
