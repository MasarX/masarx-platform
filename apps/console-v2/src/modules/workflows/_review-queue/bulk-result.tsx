// bulk-result.tsx: what the server confirmed after one action on several tasks.
import { Chip } from '@/components/Chip';
import { fill, useI18n } from '@/lib/i18n';
import { useReviewWords } from './words';

export function BulkResult({
  result,
  complete,
  action,
  raised,
  who,
  onDismiss,
}: {
  result: {
    total: number;
    confirmedTaskIds: string[];
    taskEventIds: string[];
    expectedAssignedTo?: string | null;
    expectedStatus?: string | null;
    expectedSnoozeUntil?: string | null;
    confirmedSnoozeUntil?: string | null;
  };
  complete: boolean;
  action: string;
  /** Sits above the bar that shows while tasks are selected. */
  raised: boolean;
  who: (id: unknown) => string;
  onDismiss: () => void;
}) {
  const { t, fmtDateTime } = useI18n();
  const words = useReviewWords();
  return (
    <section
      className="wf-rq-bulkbar"
      data-testid="wf-rq-bulk-readback"
      aria-label={t('workflowReviewQueue.reviewQueueModule.bulkTaskActionSaved')}
      style={{
        bottom: raised ? '58px' : '16px',
        alignItems: 'flex-start',
        flexDirection: 'column',
        gap: '6px',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', width: '100%' }}>
        <Chip label={t('workflowReviewQueue.reviewQueueModule.bulkActionResult')} kind="info" size="xs" />
        <Chip
          label={
            complete
              ? t('workflowReviewQueue.reviewQueueModule.confirmedFromSavedData')
              : t('workflowReviewQueue.reviewQueueModule.waitingForSavedData')
          }
          kind={complete ? 'good' : 'warn'}
          size="xs"
        />
        <span className="mono" style={{ fontWeight: 700 }}>
          {action}
        </span>
        <span className="mono" style={{ color: 'var(--ink-3)' }}>
          {fill(t('workflowReviewQueue.reviewQueueModule.confirmedActivity'), {
            length: String(result.confirmedTaskIds.length),
            total: String(result.total),
            length2: String(result.taskEventIds.length),
            total2: String(result.total),
          })}
        </span>
        <div style={{ flex: 1 }} />
        <button type="button" className="btn btn--sm btn--ghost" onClick={onDismiss}>
          {t('workflowReviewQueue.reviewQueueModule.dismiss')}
        </button>
      </div>
      <div className="mono" style={{ color: 'var(--ink-2)', fontSize: '11px' }}>
        {t('workflowReviewQueue.reviewQueueModule.tasksConfirmed')}
      </div>
      {result.taskEventIds.length > 0 ? (
        <div className="mono" style={{ color: 'var(--ink-2)', fontSize: '11px' }}>
          {t('workflowReviewQueue.reviewQueueModule.activityRecorded')}
        </div>
      ) : null}
      {result.expectedAssignedTo ? (
        <div className="mono" style={{ color: 'var(--ink-2)', fontSize: '11px' }}>
          {fill(t('workflowReviewQueue.reviewQueueModule.assignmentConfirmed'), {
            expectedAssignedTo: who(result.expectedAssignedTo),
          })}
        </div>
      ) : null}
      {result.expectedStatus ? (
        <div className="mono" style={{ color: 'var(--ink-2)', fontSize: '11px' }}>
          {fill(t('workflowReviewQueue.reviewQueueModule.statusConfirmed'), {
            expectedStatus: words.label('task_status', result.expectedStatus),
          })}
        </div>
      ) : null}
      {result.expectedSnoozeUntil ? (
        <div className="mono" style={{ color: 'var(--ink-2)', fontSize: '11px' }}>
          {fill(t('workflowReviewQueue.reviewQueueModule.wakeTimeConfirmed'), {
            value: result.confirmedSnoozeUntil
              ? fmtDateTime(result.confirmedSnoozeUntil)
              : t('workflowReviewQueue.reviewQueueModule.pending'),
          })}
        </div>
      ) : null}
    </section>
  );
}
