// BackgroundWork.tsx: workflow runs started by other runs, with what failed and why.
import { useMemo, useState } from 'react';
import { Button } from '@/components/Button';
import { Chip, type ChipKind } from '@/components/Chip';
import { DataTable, type DataTableColumn } from '@/components/DataTable';
import { Drawer } from '@/components/Drawer';
import { KvGrid } from '@/components/KvGrid';
import { StateView } from '@/components/StateView';
import { CAP } from '@/lib/capabilities';
import { catalogLabel } from '@/lib/decision-labels';
import { useI18n } from '@/lib/i18n';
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
