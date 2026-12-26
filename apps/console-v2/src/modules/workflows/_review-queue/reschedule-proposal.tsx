// reschedule-proposal.tsx: accept the delivery date a driver proposed for a stop.
import { useState } from 'react';
import { Button } from '@/components/Button';
import { pushToast } from '@/components/toastStore';
import { CAP } from '@/lib/capabilities';
import { calendarDateInstant } from '@/lib/date-input';
import { useAcceptRouteStopReschedule } from '@/lib/field-operations-queries';
import { fill, fillNodes, useI18n } from '@/lib/i18n';

const DAY: Intl.DateTimeFormatOptions = { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' };

function refusalKey(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  if (/accept_conflict|action_conflict/.test(message)) return 'conflict';
  return /forbidden|permission|capability/i.test(message) ? 'denied' : 'failed';
}

/** Shows only for an open task that ui_accept_route_stop_reschedule_v1 accepts. */
export function RescheduleProposal({ task }: { task: { id: string; metadata?: Record<string, unknown> } }) {
  const { t, fmtDateTime } = useI18n();
  const accept = useAcceptRouteStopReschedule();
  const [error, setError] = useState<string | null>(null);
  const slotDate = task.metadata?.proposed_slot_date;
  if (task.metadata?.proposal_kind !== 'route_stop_reschedule_v1' || typeof slotDate !== 'string')
    return null;
  const day = (value: string) => fmtDateTime(calendarDateInstant(value), DAY);

  async function run() {
    setError(null);
    try {
      const result = await accept.mutateAsync(task.id);
      pushToast(fill(t('fieldOperations.proposal.accepted'), { date: day(result.slotDate) }), 'good');
    } catch (cause) {
      setError(t(`fieldOperations.proposal.errors.${refusalKey(cause)}`));
    }
  }

  return (
    <section aria-label={t('fieldOperations.proposal.title')}>
      <div className="wf-insp__section-eyebrow">{t('fieldOperations.proposal.title')}</div>
      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          gap: 'var(--s-2)',
          padding: '0 14px 12px',
        }}
      >
        <span>{fillNodes(t('fieldOperations.proposal.date'), { date: <bdi>{day(slotDate)}</bdi> })}</span>
        <Button
          size="sm"
          label={t('fieldOperations.proposal.accept')}
          iconName="check"
          capabilities={[CAP.TASKS_READ, CAP.SHIPMENTS_WRITE]}
          disabled={accept.isPending}
          onClick={() => void run()}
        />
      </div>
      {error ? (
        <p
          role="alert"
          className="state__hint"
          style={{ padding: '0 14px 12px', color: 'var(--danger-ink)' }}
        >
          {error}
        </p>
      ) : null}
    </section>
  );
}
