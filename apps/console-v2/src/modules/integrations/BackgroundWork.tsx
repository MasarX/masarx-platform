// BackgroundWork.tsx: sent messages and workflow runs started by other runs, with what failed and why.
import { useMemo, useState } from 'react';
import { Button } from '@/components/Button';
import { Chip, type ChipKind } from '@/components/Chip';
import { DataTable, type DataTableColumn } from '@/components/DataTable';
import { Drawer } from '@/components/Drawer';
import { KvGrid } from '@/components/KvGrid';
import { StateView } from '@/components/StateView';
import { lookupRow } from '@/lib/api';
import { CAP } from '@/lib/capabilities';
import { catalogLabel } from '@/lib/decision-labels';
import { useI18n } from '@/lib/i18n';
import { useIdentity } from '@/lib/identity';
import { useResourceList } from '@/lib/queries';
import { useResourcePages } from '@/lib/requests-jobs-queries';
import { useConsoleNavigator } from '@/lib/useConsoleNavigator';
import { CountTabs } from './CountTabs';
import { PagedList } from '@/modules/workflows/_shared/PagedList';

type View = 'all' | 'failed';

function ViewTabs({ value, onChange }: { value: View; onChange: (view: View) => void }) {
  const { t } = useI18n();
  return (
    <CountTabs
      label={t('requestsJobs.col.status')}
      value={value}
      onChange={onChange}
      tabs={[
        { id: 'all', label: t('common.all') },
        { id: 'failed', label: t('requestsJobs.failed') },
      ]}
    />
  );
}

interface MessageRow extends Record<string, unknown> {
  id: string;
  shipment_id?: string | null;
  attempt_number?: number | null;
  status?: string | null;
  channel?: string | null;
  template?: string | null;
  provider_message_id?: string | null;
  error_code?: string | null;
  error_message?: string | null;
  occurred_at?: string | null;
}

export function MessagesList() {
  const { t, fmtDateTime, fmtNumber } = useI18n();
  const go = useConsoleNavigator();
  const identity = useIdentity();
  const [view, setView] = useState<View>('all');
  const [selected, setSelected] = useState<MessageRow | null>(null);
  const query = useResourcePages<MessageRow>(
    'comms_attempts',
    view === 'failed' ? { status: 'failed' } : {},
    'occurred_at',
    true,
  );

  const columns = useMemo<Array<DataTableColumn<MessageRow>>>(() => {
    const channel = (raw: unknown) =>
      catalogLabel(t, 'requestsJobs.channels', raw) ?? t('requestsJobs.other');
    const status = (raw: unknown) =>
      catalogLabel(t, 'requestsJobs.messageStatus', raw) ?? t('requestsJobs.other');
    return [
      {
        key: 'channel',
        label: t('requestsJobs.col.channel'),
        phone: 'name',
        sortable: true,
        filterable: true,
        searchText: (row) => channel(row.channel),
        render: channel,
      },
      {
        key: 'status',
        label: t('requestsJobs.col.status'),
        phone: 'status',
        sortable: true,
        filterable: true,
        searchText: (row) => status(row.status),
        render: (raw) => (
          <Chip
            label={status(raw)}
            kind={(lookupRow('message_status', String(raw ?? ''))?.tone as ChipKind | undefined) ?? 'neutral'}
            size="xs"
          />
        ),
      },
      {
        key: 'occurred_at',
        label: t('requestsJobs.col.when'),
        phone: 'detail',
        format: 'datetime',
        sortable: true,
      },
      {
        key: 'error_message',
        label: t('requestsJobs.col.error'),
        render: (raw) => (raw ? <bdi>{String(raw)}</bdi> : '—'),
      },
      { key: 'shipment_id', label: t('requestsJobs.col.shipmentRef'), mono: true, hidden: true },
      { key: 'template', label: t('requestsJobs.col.template'), mono: true, hidden: true },
    ];
  }, [t]);

  // The server returns no rows to anyone outside the platform team, so an empty list there proves nothing.
  const empty = identity.isPlatformUser() ? (
    <StateView kind="empty" title={t('requestsJobs.messages.empty')} />
  ) : (
    <StateView
      kind="empty"
      title={t('requestsJobs.messages.platformOnly')}
      hint={t('requestsJobs.messages.platformOnlyHint')}
    />
  );
  const cell = (key: string) => columns.find((column) => column.key === key)?.render;

  return (
    <>
      <ViewTabs value={view} onChange={setView} />
      <PagedList
        query={query}
        capability={CAP.SHIPMENTS_READ}
        deniedHint={t('requestsJobs.messages.denied')}
        empty={empty}
      >
        {(rows) => (
          <DataTable<MessageRow>
            columns={columns}
            rows={rows}
            viewKey="comms_attempts"
            onRowClick={setSelected}
            allowSelection={false}
          />
        )}
      </PagedList>
      {selected ? (
        <Drawer
          open
          title={t('requestsJobs.messages.panel')}
          onClose={() => setSelected(null)}
          footer={
            selected.shipment_id ? (
              <Button
                label={t('requestsJobs.messages.openShipment')}
                kind="primary"
                onClick={() =>
                  go(`/operate/shipments?focus=${encodeURIComponent(String(selected.shipment_id))}&tab=comms`)
                }
              />
            ) : null
          }
        >
          <KvGrid
            rows={[
              {
                key: 'channel',
                label: t('requestsJobs.col.channel'),
                value: cell('channel')?.(selected.channel, selected),
              },
              {
                key: 'status',
                label: t('requestsJobs.col.status'),
                value: cell('status')?.(selected.status, selected),
              },
              {
                key: 'when',
                label: t('requestsJobs.col.when'),
                value: selected.occurred_at ? fmtDateTime(selected.occurred_at) : '—',
              },
              ...(selected.attempt_number
                ? [
                    {
                      key: 'attempt',
                      label: t('requestsJobs.col.attempt'),
                      value: fmtNumber(selected.attempt_number),
                    },
                  ]
                : []),
              ...(
                [
                  ['error', selected.error_message || selected.error_code],
                  ['template', selected.template],
                  ['shipmentRef', selected.shipment_id],
                  ['providerRef', selected.provider_message_id],
                ] as const
              )
                .filter(([, value]) => value)
                .map(([key, value]) => ({
                  key,
                  label: t(`requestsJobs.col.${key}`),
                  value: <bdi>{String(value)}</bdi>,
                })),
            ]}
          />
          <p className="state__hint">{t('requestsJobs.messages.sendHint')}</p>
        </Drawer>
      ) : null}
    </>
  );
}

interface LinkedRunRow extends Record<string, unknown> {
  id: string;
  workflow_run_trigger_id?: string | null;
  source_workflow_run_id?: string | null;
  target_workflow_run_id?: string | null;
  fire_status?: string | null;
  attempts?: number | null;
  last_error?: string | null;
  created_at?: string | null;
}

interface RunTriggerRow extends Record<string, unknown> {
  id: string;
  source_template_name?: string | null;
  target_template_name?: string | null;
}

const FIRE_TONE: Record<string, ChipKind> = {
  pending: 'info',
  claimed: 'info',
  started: 'good',
  skipped: 'neutral',
  error: 'danger',
};

export function LinkedRunsList() {
  const { t, fmtDateTime, fmtNumber } = useI18n();
  const go = useConsoleNavigator();
  const [view, setView] = useState<View>('all');
  const [selected, setSelected] = useState<LinkedRunRow | null>(null);
  const query = useResourcePages<LinkedRunRow>(
    'workflow_trigger_fires',
    view === 'failed' ? { fire_status: 'error' } : {},
    'created_at',
    true,
  );
  const triggers = useResourceList<RunTriggerRow>('workflow_run_triggers', { page_size: 200 });

  const columns = useMemo<Array<DataTableColumn<LinkedRunRow>>>(() => {
    const names = new Map((triggers.data?.rows ?? []).map((row) => [row.id, row]));
    const name = (row: LinkedRunRow, side: 'source_template_name' | 'target_template_name') =>
      names.get(String(row.workflow_run_trigger_id))?.[side] || t('requestsJobs.linked.unnamed');
    const status = (raw: unknown) =>
      catalogLabel(t, 'requestsJobs.fireStatus', raw) ?? t('requestsJobs.other');
    return [
      {
        key: 'target_name',
        label: t('requestsJobs.col.starts'),
        phone: 'name',
        searchText: (row) => name(row, 'target_template_name'),
        render: (_raw, row) => <bdi>{name(row, 'target_template_name')}</bdi>,
      },
      {
        key: 'source_name',
        label: t('requestsJobs.col.after'),
        phone: 'detail',
        searchText: (row) => name(row, 'source_template_name'),
        render: (_raw, row) => <bdi>{name(row, 'source_template_name')}</bdi>,
      },
      {
        key: 'fire_status',
        label: t('requestsJobs.col.status'),
        phone: 'status',
        sortable: true,
        filterable: true,
        searchText: (row) => status(row.fire_status),
        render: (raw) => <Chip label={status(raw)} kind={FIRE_TONE[String(raw)] ?? 'neutral'} size="xs" />,
      },
      { key: 'attempts', label: t('requestsJobs.col.attempts'), align: 'right', sortable: true },
      { key: 'created_at', label: t('requestsJobs.col.when'), format: 'datetime', sortable: true },
      {
        key: 'last_error',
        label: t('requestsJobs.col.error'),
        render: (raw) => (raw ? <bdi>{String(raw)}</bdi> : '—'),
      },
    ];
  }, [t, triggers.data]);
  const cell = (key: string, row: LinkedRunRow) =>
    columns.find((column) => column.key === key)?.render?.(row[key], row);
  const openRun = (id: unknown) => go(`/workflows/runs?focus=${encodeURIComponent(String(id))}`);

  return (
    <>
      <ViewTabs value={view} onChange={setView} />
      <PagedList
        query={query}
        capability={CAP.WORKFLOWS_READ}
        deniedHint={t('requestsJobs.linked.denied')}
        empty={<StateView kind="empty" title={t('requestsJobs.linked.empty')} />}
      >
        {(rows) => (
          <DataTable<LinkedRunRow>
            columns={columns}
            rows={rows}
            viewKey="workflow_trigger_fires"
            onRowClick={setSelected}
            getRowClass={(row) => (row.fire_status === 'error' ? 'is-risk' : undefined)}
            allowSelection={false}
          />
        )}
      </PagedList>
      {selected ? (
        <Drawer
          open
          title={cell('target_name', selected)}
          onClose={() => setSelected(null)}
          footer={
            <>
              {selected.source_workflow_run_id ? (
                <Button
                  label={t('requestsJobs.linked.openSource')}
                  kind="ghost"
                  onClick={() => openRun(selected.source_workflow_run_id)}
                />
              ) : null}
              {selected.target_workflow_run_id ? (
                <Button
                  label={t('requestsJobs.linked.openTarget')}
                  kind="primary"
                  onClick={() => openRun(selected.target_workflow_run_id)}
                />
              ) : null}
            </>
          }
        >
          <KvGrid
            rows={[
              { key: 'after', label: t('requestsJobs.col.after'), value: cell('source_name', selected) },
              { key: 'status', label: t('requestsJobs.col.status'), value: cell('fire_status', selected) },
              {
                key: 'attempts',
                label: t('requestsJobs.col.attempts'),
                value: fmtNumber(selected.attempts ?? 0),
              },
              {
                key: 'when',
                label: t('requestsJobs.col.when'),
                value: selected.created_at ? fmtDateTime(selected.created_at) : '—',
              },
              { key: 'error', label: t('requestsJobs.col.error'), value: cell('last_error', selected) },
            ]}
          />
        </Drawer>
      ) : null}
    </>
  );
}
