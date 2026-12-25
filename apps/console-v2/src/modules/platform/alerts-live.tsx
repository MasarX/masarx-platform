// alerts-live.tsx: the open alerts list, the alert history list, and the
// acknowledge and solve buttons used by the Alerts screen.
import { useMemo, type ReactNode } from 'react';
import { Button } from '@/components/Button';
import { Chip, type ChipKind } from '@/components/Chip';
import { DataTable, type DataTableColumn } from '@/components/DataTable';
import { pushToast } from '@/components/toastStore';
import { lookupRow } from '@/lib/api';
import { CAP } from '@/lib/capabilities';
import { useI18n } from '@/lib/i18n';
import { useAcknowledgeOpsAlert, useResolveOpsAlert } from '@/lib/queries';
import { ALERT_LOOKUPS, alertCodeLabel, type AlertCodeKind } from './alert-codes';
import { ToolFacts } from './tool-tabs';

export function AlertCodeChip({ kind, value }: { kind: AlertCodeKind; value: unknown }) {
  const { t } = useI18n();
  const tone = lookupRow(ALERT_LOOKUPS[kind], String(value ?? ''))?.tone as ChipKind | undefined;
  // An unknown severity is shown loudly; other unknown codes stay neutral.
  return (
    <Chip
      label={alertCodeLabel(kind, value, t)}
      kind={tone ?? (kind === 'severity' ? 'danger' : 'neutral')}
      size="xs"
    />
  );
}

export type OpsAlertState = 'open' | 'acknowledged' | 'resolved';

/** One ops alert, ready to show. `name` is what the table uses for accessible row labels. */
export interface LiveAlertRow extends Record<string, unknown> {
  id: string;
  name: string;
  severity: string;
  openedAt: string | null;
  state: OpsAlertState;
  /** The rule name, or a plain form of the source when no rule sent it. */
  from: string;
  ruleId: string | null;
}

export interface AlertHistoryRow extends Record<string, unknown> {
  id: string;
  name: string;
  at: string | null;
  status: string;
  ruleId: string | null;
  alert: LiveAlertRow | null;
}

const STATE_TONE: Record<OpsAlertState, ChipKind> = {
  open: 'danger',
  acknowledged: 'warn',
  resolved: 'good',
};

export function OpsAlertStateChip({ state }: { state: OpsAlertState }) {
  const { t } = useI18n();
  return <Chip label={t(`platformAlerts.alertsModule.${state}`)} kind={STATE_TONE[state]} size="xs" />;
}

export function OpsAlertActions({
  id,
  state,
  onDone,
}: {
  id: string;
  state: OpsAlertState;
  onDone?: () => void;
}) {
  const { t } = useI18n();
  const acknowledge = useAcknowledgeOpsAlert();
  const resolve = useResolveOpsAlert();
  if (state === 'resolved') return null;

  const run = (mutation: typeof acknowledge | typeof resolve, done: string, failed: string) =>
    mutation.mutate(
      { ops_alert_id: id },
      {
        onSuccess: () => {
          pushToast(t(done), 'good');
          onDone?.();
        },
        onError: (err: unknown) => pushToast(err instanceof Error ? err.message : t(failed), 'danger'),
      },
    );

  return (
    <span style={{ display: 'inline-flex', flexWrap: 'wrap', gap: 6 }}>
      {state === 'open' ? (
        <Button
          label={t('platformAlerts.alertsModule.ack')}
          kind="ghost"
          size="sm"
          capability={CAP.ALERTS_WRITE}
          disabled={acknowledge.isPending}
          onClick={(event) => {
            event.stopPropagation();
            run(
              acknowledge,
              'platformAlerts.alertsModule.opsAlertAcknowledged',
              'platformAlerts.helpers.acknowledgeFailed',
            );
          }}
        />
      ) : null}
      <Button
        label={t('platformAlerts.alertsModule.resolve')}
        kind="ghost"
        size="sm"
        capability={CAP.ALERTS_WRITE}
        disabled={resolve.isPending}
        onClick={(event) => {
          event.stopPropagation();
          run(
            resolve,
            'platformAlerts.alertsModule.opsAlertResolved',
            'platformAlerts.helpers.resolveFailed',
          );
        }}
      />
    </span>
  );
}

export function OpenAlertsTable({
  rows,
  onOpen,
}: {
  rows: LiveAlertRow[];
  onOpen: (row: LiveAlertRow) => void;
}) {
  const { t, fmtDateTime, fmtRelative } = useI18n();
  const columns = useMemo<Array<DataTableColumn<LiveAlertRow>>>(
    () => [
      {
        key: 'name',
        label: t('platformAlerts.live.alert'),
        sortable: true,
        filterable: true,
        render: (raw) => <bdi style={{ fontWeight: 500 }}>{String(raw)}</bdi>,
      },
      {
        key: 'severity',
        label: t('platformAlerts.alertsModule.severity'),
        sortable: true,
        filterable: true,
        render: (raw) => <AlertCodeChip kind="severity" value={raw} />,
        searchText: (row) => alertCodeLabel('severity', row.severity, t),
      },
      {
        key: 'openedAt',
        label: t('platformAlerts.live.since'),
        sortable: true,
        render: (raw) => (
          <bdi style={{ whiteSpace: 'nowrap' }} title={raw ? fmtDateTime(String(raw)) : undefined}>
            {fmtRelative(raw == null ? null : String(raw))}
          </bdi>
        ),
      },
      {
        key: 'state',
        label: t('platformAlerts.live.state'),
        sortable: true,
        filterable: true,
        render: (_raw, row) => <OpsAlertStateChip state={row.state} />,
        searchText: (row) => t(`platformAlerts.alertsModule.${row.state}`),
      },
      {
        key: 'from',
        label: t('platformAlerts.live.from'),
        sortable: true,
        filterable: true,
        render: (raw) => <bdi>{String(raw)}</bdi>,
      },
      {
        key: 'id',
        label: t('platformAlerts.live.actions'),
        render: (_raw, row) => <OpsAlertActions id={row.id} state={row.state} />,
      },
    ],
    [t, fmtDateTime, fmtRelative],
  );
  return (
    <DataTable<LiveAlertRow>
      columns={columns}
      rows={rows}
      viewKey="ops_alerts_open"
      entityKind="ops_alert"
      searchKeys={['name', 'severity', 'state', 'from']}
      emptyText={t('platformAlerts.alertsModule.noActiveOperationsAlerts')}
      allowSelection={false}
      onRowClick={onOpen}
    />
  );
}

export function AlertHistoryTable({
  rows,
  onOpen,
}: {
  rows: AlertHistoryRow[];
  onOpen: (row: AlertHistoryRow) => void;
}) {
  const { t, fmtDateTime } = useI18n();
  const columns = useMemo<Array<DataTableColumn<AlertHistoryRow>>>(
    () => [
      {
        key: 'name',
        label: t('platformAlerts.live.alert'),
        sortable: true,
        filterable: true,
        render: (raw) => <bdi>{String(raw)}</bdi>,
      },
      {
        key: 'at',
        label: t('platformAlerts.live.when'),
        sortable: true,
        render: (raw) => <bdi>{raw ? fmtDateTime(String(raw)) : '—'}</bdi>,
      },
      {
        key: 'status',
        label: t('platformAlerts.live.state'),
        sortable: true,
        filterable: true,
        render: (raw) => <AlertCodeChip kind="triggerStatus" value={raw} />,
        searchText: (row) => alertCodeLabel('triggerStatus', row.status, t),
      },
    ],
    [t, fmtDateTime],
  );
  return (
    <DataTable<AlertHistoryRow>
      columns={columns}
      rows={rows}
      viewKey="ops_alerts_history"
      entityKind="ops_alert"
      emptyText={t('platformAlerts.live.noHistory')}
      allowSelection={false}
      onRowClick={onOpen}
    />
  );
}

export function AlertDetail({ row, ruleAction }: { row: LiveAlertRow; ruleAction?: ReactNode }) {
  const { t, fmtDateTime, fmtRelative } = useI18n();
  return (
    <div data-testid="alerts-alert-drawer" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <ToolFacts
        rows={[
          [
            t('platformAlerts.alertsModule.severity'),
            <AlertCodeChip key="severity" kind="severity" value={row.severity} />,
          ],
          [t('platformAlerts.live.state'), <OpsAlertStateChip key="state" state={row.state} />],
          [
            t('platformAlerts.live.since'),
            <bdi key="since">
              {row.openedAt ? `${fmtDateTime(row.openedAt)} · ${fmtRelative(row.openedAt)}` : '—'}
            </bdi>,
          ],
          [t('platformAlerts.live.from'), <bdi key="from">{row.from}</bdi>],
          [
            t('platformAlerts.live.reference'),
            <bdi key="id" className="mono">
              {row.id}
            </bdi>,
          ],
        ]}
      />
      {ruleAction}
    </div>
  );
}
