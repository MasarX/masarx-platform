// What the run recorded while it worked, newest first.
import { Button } from '@/components/Button';
import { Chip } from '@/components/Chip';
import { StateView } from '@/components/StateView';
import { CAP } from '@/lib/capabilities';
import { useCapability } from '@/lib/identity';
import { fill, useI18n } from '@/lib/i18n';
import { useResourceList } from '@/lib/queries';
import { isFailedEvent } from '@/modules/insights/_event-status';
import { eventName, statusName } from '@/modules/insights/_names';

const PAGE_SIZE = 50;

interface RunEvent extends Record<string, unknown> {
  id: string;
  event_type?: string | null;
  status?: string | null;
  error_reason?: string | null;
  created_at: string;
}

export function RunEvents({ runId, onOpenTrail }: { runId: string; onOpenTrail?: () => void }) {
  const { t, locale, fmtDateTime, fmtNumber } = useI18n();
  const canRead = useCapability(CAP.OBSERVABILITY_READ);
  const text = (key: string) => t(`workflowGaps.events.${key}`);
  const events = useResourceList<RunEvent>(
    'domain_events',
    { filter: { workflow_run_id: runId }, page_size: PAGE_SIZE },
    { enabled: canRead },
  );
  if (!canRead) return <StateView kind="denied" capability={CAP.OBSERVABILITY_READ} />;
  if (events.isPending) return <StateView kind="loading" />;
  if (events.isError) {
    return <StateView kind="error" title={text('loadFailed')} onRetry={() => void events.refetch()} />;
  }
  const { rows, total } = events.data;
  if (!rows.length) return <StateView kind="empty" title={text('empty')} hint={text('emptyHint')} />;
  return (
    <div data-testid="workflow-run-events" style={{ padding: '12px 14px' }}>
      <ul style={{ listStyle: 'none', margin: 0, padding: 0 }}>
        {rows.map((event) => (
          <li
            key={event.id}
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              alignItems: 'center',
              gap: '4px 10px',
              padding: '8px 0',
              borderBlockEnd: '1px solid var(--line)',
            }}
          >
            <span style={{ flex: '1 1 180px', minWidth: 0 }}>{eventName(event.event_type, t, locale)}</span>
            {event.status ? (
              <Chip
                label={statusName(event.status, t, locale)}
                kind={isFailedEvent(event) ? 'danger' : 'neutral'}
                size="xs"
              />
            ) : null}
            <bdi style={{ color: 'var(--ink-3)', fontSize: '12px' }}>{fmtDateTime(event.created_at)}</bdi>
          </li>
        ))}
      </ul>
      {total > rows.length ? (
        <p className="state__hint">
          {fill(text('newest'), { shown: fmtNumber(rows.length), total: fmtNumber(total) })}
        </p>
      ) : null}
      {onOpenTrail ? <Button label={text('trail')} kind="ghost" size="sm" onClick={onOpenTrail} /> : null}
    </div>
  );
}
