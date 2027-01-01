// SystemWork.tsx: how much work waits in each queue and, for platform staff, whether the scheduled jobs run.
import { useMemo, useState } from 'react';
import { Chip, type ChipKind } from '@/components/Chip';
import { Button } from '@/components/Button';
import { DataTable, type DataTableColumn } from '@/components/DataTable';
import { StateView } from '@/components/StateView';
import {
  useBackgroundWork,
  useRunSystemWorkAction,
  newActionIdempotencyKey,
} from '@/lib/background-work-queries';
import { CAP } from '@/lib/capabilities';
import type { DlqRow, JobRow, QueueRow, QueueFilter } from '@/lib/data-source/background-work';
import { catalogLabel } from '@/lib/decision-labels';
import { fill, useI18n } from '@/lib/i18n';
import { useIdentity } from '@/lib/identity';
import { isReadDenied } from '@/lib/requests-jobs-queries';
import { useConsoleNavigator } from '@/lib/useConsoleNavigator';
import { SystemWorkControls } from './SystemWorkControls';

/** The server stops counting here. */
const COUNT_CAP = 1000;

const JOB_TONE: Record<string, ChipKind> = { ok: 'good', late: 'warn', failed: 'danger' };

/** Where the rows of a queue are listed. */
const QUEUE_LINKS: Record<string, { to: string; capability: string }> = {
  requests: { to: '/workflows/requests', capability: CAP.REQUESTS_READ },
  events_received: { to: '/integrations/health?tab=events', capability: CAP.WEBHOOKS_READ },
  messages_and_calls: { to: '/integrations/health?tab=messages', capability: CAP.SHIPMENTS_READ },
  labels: { to: '/integrations/health?tab=labels', capability: CAP.LABELS_READ },
  linked_runs: { to: '/integrations/health?tab=linked-runs', capability: CAP.WORKFLOWS_READ },
};

/** How often a job runs, from its interval or the usual forms of a cron schedule. */
export function scheduleWords({
  interval_seconds,
  schedule,
}: Pick<JobRow, 'interval_seconds' | 'schedule'>): {
  key: 'minute' | 'minutes' | 'hour' | 'day' | 'week' | 'month';
  n?: number;
} | null {
  const seconds = Number(interval_seconds) || 0;
  if (seconds === 86400) return { key: 'day' };
  if (seconds === 3600) return { key: 'hour' };
  if (seconds >= 60 && seconds < 3600) {
    return seconds < 120 ? { key: 'minute' } : { key: 'minutes', n: Math.round(seconds / 60) };
  }
  const [minute, hour, day, month, weekday] = String(schedule ?? '')
    .trim()
    .split(/\s+/);
  if (!weekday || month !== '*') return null;
  if (hour === '*') {
    if (minute === '*') return { key: 'minute' };
    const every = Number(minute.split('/')[1]);
    if (every) return every === 1 ? { key: 'minute' } : { key: 'minutes', n: every };
    return /^\d+$/.test(minute) ? { key: 'hour' } : null;
  }
  if (!/^\d+$/.test(hour)) return null;
  if (weekday !== '*') return { key: 'week' };
  return { key: day === '*' ? 'day' : 'month' };
}

export function SystemWork() {
  const { t, fmtNumber } = useI18n();
  const go = useConsoleNavigator();
  const identity = useIdentity();
  const [filters, setFilters] = useState<QueueFilter>({});
  const platform = identity.isPlatformUser() && !identity.supportSession;
  const canChooseTenant = platform && identity.hasCapability(CAP.ORGANIZATIONS_READ);
  const filter = canChooseTenant ? filters : { queue_key: filters.queue_key, status: filters.status };
  const query = useBackgroundWork(filter);
  const action = useRunSystemWorkAction();
  const controls = (
    <SystemWorkControls
      filter={filter}
      change={setFilters}
      canChooseTenant={canChooseTenant}
      queueKeys={Object.keys(QUEUE_LINKS)}
      data={query.data}
      canEdit={
        !query.isError &&
        platform &&
        query.data?.scope === 'platform' &&
        identity.hasCapability(CAP.SYSTEM_WRITE)
      }
    />
  );
  const unavailable = (row: DlqRow) =>
    action.isPending ||
    !['domain_event', 'outbound_call', 'label_job', 'webhook_inbox'].includes(row.source_kind ?? '');
  const requestAction = (kind: 'retry' | 'cancel' | 'quarantine', row: DlqRow) => {
    const reason = window.prompt(t('backgroundWork.system.reasonPrompt'));
    if (!reason?.trim()) return;
    action.mutate({
      action: kind,
      args: {
        item_id: row.id,
        ...(platform && row.organization_id ? { organization_id: row.organization_id } : {}),
        queue_key: row.queue_key,
        ...(row.source_kind && row.source_id
          ? { source_kind: row.source_kind, source_id: row.source_id }
          : {}),
        reason: reason.trim(),
        idempotency_key: newActionIdempotencyKey(kind, row.source_id ?? row.id),
      },
    });
  };

  const queueColumns = useMemo<Array<DataTableColumn<QueueRow & { id: string }>>>(() => {
    const queue = (row: QueueRow) =>
      catalogLabel(t, 'backgroundWork.queue', row.key) ?? t('backgroundWork.queue.other');
    const count = (raw: unknown) => {
      const value = Number(raw) || 0;
      return value >= COUNT_CAP
        ? fill(t('backgroundWork.more'), { count: fmtNumber(COUNT_CAP) })
        : fmtNumber(value);
    };
    return [
      {
        key: 'key',
        label: t('backgroundWork.col.queue'),
        phone: 'name',
        searchText: queue,
        render: (_raw, row) => queue(row),
      },
      {
        key: 'waiting',
        label: t('backgroundWork.col.waiting'),
        align: 'right',
        sortable: true,
        phone: 'detail',
        render: count,
      },
      {
        key: 'oldest_waiting_at',
        label: t('backgroundWork.col.oldest'),
        format: 'datetime',
        sortable: true,
      },
      {
        key: 'failed',
        label: t('backgroundWork.failed'),
        align: 'right',
        sortable: true,
        phone: 'status',
        render: (raw) => (Number(raw) ? <Chip label={count(raw)} kind="danger" size="xs" /> : count(raw)),
      },
      {
        key: 'set_aside',
        label: t('backgroundWork.col.setAside'),
        align: 'right',
        sortable: true,
        render: count,
      },
    ];
  }, [t, fmtNumber]);

  const jobColumns = useMemo<Array<DataTableColumn<JobRow>>>(() => {
    const job = (row: JobRow) =>
      catalogLabel(t, 'backgroundWork.job', row.id) ?? t('backgroundWork.system.otherJob');
    const status = (raw: unknown) =>
      catalogLabel(t, 'backgroundWork.jobStatus', raw) ?? t('backgroundWork.jobStatus.unknown');
    const schedule = (row: JobRow) => {
      const words = scheduleWords(row);
      return words ? fill(t(`backgroundWork.system.${words.key}`), { n: fmtNumber(words.n ?? 1) }) : '—';
    };
    return [
      {
        key: 'id',
        label: t('backgroundWork.col.job'),
        phone: 'name',
        searchText: job,
        render: (_raw, row) => job(row),
      },
      {
        key: 'status',
        label: t('backgroundWork.col.status'),
        phone: 'status',
        sortable: true,
        filterable: true,
        searchText: (row) => status(row.status),
        render: (raw) => <Chip label={status(raw)} kind={JOB_TONE[String(raw)] ?? 'neutral'} size="xs" />,
      },
      {
        key: 'schedule',
        label: t('backgroundWork.col.every'),
        searchText: schedule,
        render: (_raw, row) => schedule(row),
      },
      {
        key: 'last_run_at',
        label: t('backgroundWork.col.lastRun'),
        phone: 'detail',
        format: 'datetime',
        sortable: true,
      },
      {
        key: 'last_duration_ms',
        label: t('backgroundWork.col.duration'),
        align: 'right',
        sortable: true,
        render: (raw) =>
          raw == null ? '—' : fill(t('backgroundWork.system.seconds'), { n: fmtNumber(Number(raw) / 1000) }),
      },
    ];
  }, [t, fmtNumber]);

  if (query.isLoading)
    return (
      <>
        {controls}
        <StateView kind="loading" />
      </>
    );
  if (!query.data || query.isError) {
    return isReadDenied(query.error) ? (
      <StateView kind="denied" capability={CAP.OBSERVABILITY_READ} hint={t('backgroundWork.system.denied')} />
    ) : (
      <>
        {controls}
        <StateView kind="error" onRetry={() => void query.refetch()} />
      </>
    );
  }
  const { queues, jobs } = query.data;
  const itemsTitle = t(
    filter.status === 'queued' ? 'backgroundWork.system.queued' : 'backgroundWork.system.dlq',
  );
  return (
    <>
      {controls}
      <DataTable<QueueRow & { id: string }>
        columns={queueColumns}
        rows={queues.map((row) => ({ ...row, id: row.key }))}
        viewKey="background_queues"
        onRowClick={(row) => {
          const link = QUEUE_LINKS[row.key];
          if (link && identity.hasCapability(link.capability)) go(link.to);
        }}
        allowSelection={false}
      />
      {platform && query.data.scope === 'platform' && jobs ? (
        <section aria-label={t('backgroundWork.system.jobs')}>
          <h2 className="eyebrow">{t('backgroundWork.system.jobs')}</h2>
          <DataTable<JobRow>
            columns={jobColumns}
            rows={jobs}
            viewKey="background_jobs"
            allowSelection={false}
            emptyText={t('backgroundWork.system.noJobs')}
          />
        </section>
      ) : null}
      {(query.data.dlq?.length ?? 0) > 0 ? (
        <section aria-label={itemsTitle} style={{ marginBlockStart: 'var(--s-6)' }}>
          <h2 className="eyebrow">{itemsTitle}</h2>
          <p className="state__hint">{t('backgroundWork.system.redacted')}</p>
          <DataTable<DlqRow>
            columns={[
              {
                key: 'queue_key',
                label: t('backgroundWork.col.queue'),
                render: (raw) =>
                  catalogLabel(t, 'backgroundWork.queue', raw) ?? t('backgroundWork.queue.other'),
              },
              {
                key: 'status',
                label: t('backgroundWork.col.status'),
                render: (raw) =>
                  catalogLabel(t, 'backgroundWork.status', raw) ?? t('backgroundWork.status.other'),
              },
              {
                key: 'worker_name',
                label: t('backgroundWork.system.worker'),
                render: (raw) =>
                  catalogLabel(t, 'backgroundWork.job', raw) ?? t('backgroundWork.system.otherJob'),
              },
              {
                key: 'reason_code',
                label: t('backgroundWork.col.reason'),
                render: (raw) =>
                  catalogLabel(t, 'backgroundWork.reason', raw) ?? <bdi>{String(raw ?? '—')}</bdi>,
              },
              { key: 'attempts', label: t('backgroundWork.col.attempts'), align: 'right' },
              { key: 'created_at', label: t('backgroundWork.col.created'), format: 'datetime' },
            ]}
            rows={query.data.dlq ?? []}
            viewKey="background_dlq"
            allowSelection={false}
            rowActions={[
              {
                label: t('backgroundWork.system.retry'),
                capability: CAP.SYSTEM_WRITE,
                disabled: (row) =>
                  unavailable(row) ||
                  !['failed', 'dlq', 'quarantined'].includes(row.status) ||
                  (row.source_kind === 'outbound_call' && row.can_retry !== true),
                onClick: (row) => requestAction('retry', row),
              },
              {
                label: t('backgroundWork.system.cancel'),
                capability: CAP.SYSTEM_WRITE,
                kind: 'danger',
                disabled: (row) =>
                  action.isPending ||
                  filter.status !== 'queued' ||
                  row.source_kind !== 'domain_event' ||
                  row.status !== 'queued',
                onClick: (row) => requestAction('cancel', row),
              },
              {
                label: t('backgroundWork.system.quarantine'),
                capability: CAP.SYSTEM_WRITE,
                disabled: (row) => unavailable(row) || !['failed', 'dlq'].includes(row.status),
                onClick: (row) => requestAction('quarantine', row),
              },
            ]}
          />
        </section>
      ) : null}
      {platform && query.data.scope === 'platform' && (query.data.workers?.length ?? 0) > 0 ? (
        <section aria-label={t('backgroundWork.system.workers')} style={{ marginBlockStart: 'var(--s-6)' }}>
          <h2 className="eyebrow">{t('backgroundWork.system.workers')}</h2>
          <div style={{ display: 'grid', gap: 'var(--s-2)' }}>
            {query.data.workers?.map((worker) => (
              <div
                key={worker.worker_name}
                style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 'var(--s-3)' }}
              >
                <span>
                  {catalogLabel(t, 'backgroundWork.job', worker.worker_name) ??
                    t('backgroundWork.system.otherJob')}
                </span>
                <Chip
                  label={
                    worker.paused ? t('backgroundWork.system.paused') : t('backgroundWork.system.running')
                  }
                  kind={worker.paused ? 'warn' : 'good'}
                  size="xs"
                />
                <Button
                  label={worker.paused ? t('backgroundWork.system.resume') : t('backgroundWork.system.pause')}
                  capability={CAP.SYSTEM_WRITE}
                  size="sm"
                  disabled={action.isPending}
                  onClick={() => {
                    const reason = window.prompt(t('backgroundWork.system.reasonPrompt'));
                    if (reason?.trim())
                      action.mutate({
                        action: worker.paused ? 'resume_worker' : 'pause_worker',
                        args: {
                          worker_name: worker.worker_name,
                          reason: reason.trim(),
                          idempotency_key: newActionIdempotencyKey(
                            worker.paused ? 'resume_worker' : 'pause_worker',
                            worker.worker_name,
                          ),
                        },
                      });
                  }}
                />
              </div>
            ))}
          </div>
        </section>
      ) : null}
    </>
  );
}
