// requests.tsx: what people and systems asked for, and what became of each request.
//
// Reads the `requests` resource. A waiting request can be cancelled and a failed one tried
// again. There is no approve or reject contract, so the panel links to the open task on the
// record, where a decision can be made.
import { useMemo, useState } from 'react';
import { Button } from '@/components/Button';
import { Chip, type ChipKind } from '@/components/Chip';
import { DataTable, type DataTableColumn } from '@/components/DataTable';
import { Drawer } from '@/components/Drawer';
import { KvGrid } from '@/components/KvGrid';
import { PageHeader } from '@/components/PageHeader';
import { StateView } from '@/components/StateView';
import { lookupRow } from '@/lib/api';
import { useWorkAction } from '@/lib/background-work-queries';
import { CAP } from '@/lib/capabilities';
import {
  CANCELLED_BY_PERSON,
  cancelRequest,
  isDecidedElsewhere,
  retryRequest,
} from '@/lib/data-source/background-work';
import {
  REQUEST_KINDS,
  type RequestKind,
  type RequestRow,
  type RequestStatus,
} from '@/lib/data-source/requests-jobs';
import { catalogLabel } from '@/lib/decision-labels';
import { useI18n, type Translate } from '@/lib/i18n';
import { useCapability, useIdentity } from '@/lib/identity';
import { useResourceList } from '@/lib/queries';
import { useRequests } from '@/lib/requests-jobs-queries';
import { useConsoleNavigator } from '@/lib/useConsoleNavigator';
import { eventName, resourceName, statusName } from '@/modules/insights/_names';
import { CountTabs } from '@/modules/integrations/CountTabs';
import { PagedList } from './_shared/PagedList';

const STATUSES = [
  'pending',
  'processing',
  'failed',
  'completed',
  'skipped',
] as const satisfies readonly RequestStatus[];
const KINDS = [...(Object.keys(REQUEST_KINDS) as Array<keyof typeof REQUEST_KINDS>), 'all'] as const;

/** Screens that can open the record a request is about. */
const RECORD_LINKS: Record<string, (id: string) => string> = {
  shipment: (id) => `/operate/shipments?focus=${id}`,
  settings_version: () => '/platform/config',
  capability_grant_request: () => '/platform/access',
  support_case: (id) => `/support/cases?focus=${id}`,
  webhook_inbox: (id) => `/integrations/intake?inbox_id=${id}`,
  import_job: () => '/platform/imports',
  workflow_template: (id) => `/workflows/templates?template=${id}`,
};

function requestName(row: RequestRow, t: Translate, locale: string): string {
  return catalogLabel(t, 'requestsJobs.names', row.event_type) ?? eventName(row.event_type, t, locale);
}

function problemText(value: unknown, t: Translate): string | null {
  if (value === CANCELLED_BY_PERSON) return t('backgroundWork.request.cancelledByPerson');
  return typeof value === 'string' && value ? value : null;
}

function StatusChip({ value }: { value: unknown }) {
  const { t, locale } = useI18n();
  if (!value) return '—';
  const kind = lookupRow('trace_event_status', String(value))?.tone as ChipKind | undefined;
  return <Chip label={statusName(value, t, locale)} kind={kind ?? 'neutral'} size="xs" />;
}

interface OpenTask extends Record<string, unknown> {
  id: string;
  status?: string | null;
}

function RequestPanel({ row, onClose }: { row: RequestRow; onClose: () => void }) {
  const { t, locale, fmtDateTime } = useI18n();
  const go = useConsoleNavigator();
  const canReadTasks = useCapability(CAP.TASKS_READ);
  const canReadRuns = useCapability(CAP.WORKFLOWS_READ);
  const canReadHistory = useCapability(CAP.OBSERVABILITY_READ);
  // The server changes a request only for organization and platform accounts.
  const identity = useIdentity();
  const canWrite = identity.hasCapability(CAP.REQUESTS_WRITE) && !identity.isPortalUser();
  const canCancel = canWrite && row.status === 'pending' && !isDecidedElsewhere(row.event_type);
  // Once its work has started, a request cannot be tried again: the server never restarts an ended run.
  const workEnded = row.status === 'failed' && Boolean(row.workflow_run_id);
  const canRetry = canWrite && row.status === 'failed' && !workEnded;
  const [confirming, setConfirming] = useState(false);
  const [cancelReason, setCancelReason] = useState('');
  const cancel = useWorkAction(() => cancelRequest(row.id, cancelReason), onClose);
  const retry = useWorkAction(() => retryRequest(row.id), onClose);
  const tasks = useResourceList<OpenTask>(
    'tasks',
    { filter: { resource_type: row.resource_type, resource_id: row.resource_id }, page_size: 50 },
    { enabled: canReadTasks && Boolean(row.resource_type && row.resource_id) },
  );
  const openTask = tasks.data?.rows.find(
    (task) => lookupRow('task_status', String(task.status ?? ''))?.metadata?.is_terminal === false,
  );
  const recordLink = row.resource_id ? RECORD_LINKS[String(row.resource_type)] : undefined;
  const code = (value: unknown) => (value ? <bdi className="mono">{String(value)}</bdi> : '—');
  const text = (value: unknown) => (typeof value === 'string' && value ? <bdi>{value}</bdi> : null);
  const reason = text(row.payload?.reason);
  const error = text(problemText(row.error_reason, t));

  return (
    <Drawer
      open
      title={requestName(row, t, locale)}
      onClose={onClose}
      footer={
        confirming ? (
          <>
            <Button
              label={t('backgroundWork.request.keep')}
              kind="ghost"
              disabled={cancel.isPending}
              onClick={() => setConfirming(false)}
            />
            <Button
              label={t('backgroundWork.request.confirm')}
              kind="danger"
              disabled={cancel.isPending}
              onClick={() => cancel.mutate()}
            />
          </>
        ) : (
          <>
            {recordLink ? (
              <Button
                label={t('requestsJobs.requests.openRecord')}
                kind="ghost"
                onClick={() => go(recordLink(encodeURIComponent(String(row.resource_id))))}
              />
            ) : null}
            {row.workflow_run_id && canReadRuns ? (
              <Button
                label={t('requestsJobs.openRun')}
                kind="ghost"
                onClick={() => go(`/workflows/runs?focus=${encodeURIComponent(String(row.workflow_run_id))}`)}
              />
            ) : null}
            {row.correlation_id && canReadHistory ? (
              <Button
                label={t('requestsJobs.requests.history')}
                kind="ghost"
                onClick={() => go(`/insights/traces?cor=${encodeURIComponent(String(row.correlation_id))}`)}
              />
            ) : null}
            {canCancel ? (
              <Button
                label={t('backgroundWork.request.cancel')}
                kind="ghost"
                onClick={() => setConfirming(true)}
              />
            ) : null}
            {canRetry ? (
              <Button
                label={t('backgroundWork.tryAgain')}
                kind={openTask ? 'ghost' : 'primary'}
                disabled={retry.isPending}
                onClick={() => retry.mutate()}
              />
            ) : null}
            {openTask ? (
              <Button
                label={t('requestsJobs.requests.openTask')}
                kind="primary"
                onClick={() => go(`/workflows/review-queue?focus=${encodeURIComponent(openTask.id)}`)}
              />
            ) : null}
          </>
        )
      }
    >
      <KvGrid
        rows={[
          { key: 'status', label: t('requestsJobs.col.status'), value: <StatusChip value={row.status} /> },
          {
            key: 'record',
            label: t('requestsJobs.col.record'),
            value: resourceName(row.resource_type, t, locale),
          },
          { key: 'asked', label: t('requestsJobs.col.asked'), value: fmtDateTime(row.created_at) },
          {
            key: 'finished',
            label: t('requestsJobs.col.finished'),
            value: row.processed_at ? fmtDateTime(row.processed_at) : '—',
          },
          ...(reason ? [{ key: 'reason', label: t('requestsJobs.col.reason'), value: reason }] : []),
          ...(error ? [{ key: 'error', label: t('requestsJobs.col.error'), value: error }] : []),
          { key: 'recordId', label: t('requestsJobs.col.recordId'), value: code(row.resource_id) },
          { key: 'reference', label: t('requestsJobs.col.reference'), value: code(row.correlation_id) },
        ]}
      />
      {confirming ? (
        <>
          <p className="state__hint">{t('backgroundWork.request.hint')}</p>
          <label className="field">
            <span className="field__label">{t('backgroundWork.request.reason')}</span>
            <textarea
              rows={3}
              maxLength={500}
              value={cancelReason}
              onChange={(event) => setCancelReason(event.target.value)}
              style={{ width: '100%' }}
            />
          </label>
        </>
      ) : (
        <p className="state__hint">
          {t(
            openTask
              ? 'requestsJobs.requests.taskOpen'
              : tasks.isError
                ? 'requestsJobs.requests.taskUnknown'
                : canCancel
                  ? 'backgroundWork.request.canCancel'
                  : canRetry
                    ? 'backgroundWork.request.canRetry'
                    : workEnded
                      ? 'backgroundWork.request.workEnded'
                      : 'backgroundWork.request.history',
          )}
        </p>
      )}
    </Drawer>
  );
}

export function RequestsModule() {
  const { t, locale } = useI18n();
  const canRead = useCapability(CAP.REQUESTS_READ);
  const [status, setStatus] = useState<RequestStatus | 'any'>('any');
  const [kind, setKind] = useState<RequestKind>('asked');
  const [selected, setSelected] = useState<RequestRow | null>(null);
  const query = useRequests({ status: status === 'any' ? undefined : status, kind }, canRead);

  const columns = useMemo<Array<DataTableColumn<RequestRow>>>(
    () => [
      {
        key: 'event_type',
        label: t('requestsJobs.col.request'),
        phone: 'name',
        sortable: true,
        searchText: (row) => requestName(row, t, locale),
        render: (_raw, row) => requestName(row, t, locale),
      },
      {
        key: 'resource_type',
        label: t('requestsJobs.col.record'),
        phone: 'detail',
        sortable: true,
        filterable: true,
        searchText: (row) => resourceName(row.resource_type, t, locale),
        render: (raw) => resourceName(raw, t, locale),
      },
      {
        key: 'status',
        label: t('requestsJobs.col.status'),
        phone: 'status',
        sortable: true,
        searchText: (row) => statusName(row.status, t, locale),
        render: (raw) => <StatusChip value={raw} />,
      },
      { key: 'created_at', label: t('requestsJobs.col.asked'), format: 'datetime', sortable: true },
      { key: 'processed_at', label: t('requestsJobs.col.finished'), format: 'datetime', sortable: true },
      {
        key: 'error_reason',
        label: t('requestsJobs.col.error'),
        hidden: true,
        searchText: (row) => problemText(row.error_reason, t) ?? '',
        render: (raw) => problemText(raw, t) ?? '—',
      },
      { key: 'correlation_id', label: t('requestsJobs.col.reference'), mono: true, hidden: true },
    ],
    [t, locale],
  );

  return (
    <div className="page">
      <PageHeader
        eyebrow={t('requestsJobs.workflows')}
        titlePlain={t('requestsJobs.requests.title')}
        actions={[
          <Button
            key="refresh"
            label={t('common.refresh')}
            iconName="refresh"
            kind="ghost"
            disabled={!canRead || query.isFetching}
            onClick={() => void query.refetch()}
          />,
        ]}
      />
      {canRead ? (
        <>
          <CountTabs
            label={t('requestsJobs.col.status')}
            value={status}
            onChange={setStatus}
            tabs={[
              { id: 'any' as const, label: t('common.all') },
              ...STATUSES.map((id) => ({ id, label: statusName(id, t, locale) })),
            ]}
          />
          <div className="view-bar">
            <label className="view-bar__group">
              {t('requestsJobs.requests.kind')}
              <select
                className="dt-inline-input"
                value={kind}
                onChange={(event) => setKind(event.target.value as RequestKind)}
              >
                {KINDS.map((id) => (
                  <option key={id} value={id}>
                    {t(`requestsJobs.kinds.${id}`)}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <PagedList
            query={query}
            capability={CAP.REQUESTS_READ}
            deniedHint={t('requestsJobs.requests.denied')}
            empty={
              <StateView
                kind="empty"
                title={t('requestsJobs.requests.empty')}
                hint={t('requestsJobs.requests.emptyHint')}
                action={
                  kind !== 'all' || status !== 'any' ? (
                    <Button
                      label={t('requestsJobs.requests.showAll')}
                      kind="ghost"
                      onClick={() => {
                        setKind('all');
                        setStatus('any');
                      }}
                    />
                  ) : null
                }
              />
            }
          >
            {(rows) => (
              <DataTable<RequestRow>
                columns={columns}
                rows={rows}
                viewKey="requests"
                entityKind="request"
                onRowClick={setSelected}
                getRowClass={(row) => (row.status === 'failed' ? 'is-risk' : undefined)}
                emptyText={t('requestsJobs.requests.empty')}
              />
            )}
          </PagedList>
        </>
      ) : (
        <StateView kind="denied" capability={CAP.REQUESTS_READ} hint={t('requestsJobs.requests.denied')} />
      )}
      {selected ? <RequestPanel row={selected} onClose={() => setSelected(null)} /> : null}
    </div>
  );
}
