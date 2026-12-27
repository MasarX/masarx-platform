// overlaps.tsx: workflows whose steps are the same, so copies can be found and retired in the studio.
import { useMemo, useState } from 'react';
import { Button } from '@/components/Button';
import { Chip, type ChipKind } from '@/components/Chip';
import { DataTable, type DataTableColumn } from '@/components/DataTable';
import { Drawer } from '@/components/Drawer';
import { PageHeader } from '@/components/PageHeader';
import { StateView } from '@/components/StateView';
import { lookupRow } from '@/lib/api';
import { CAP } from '@/lib/capabilities';
import { groupSameSteps, type TemplateFingerprint } from '@/lib/data-source/requests-jobs';
import { catalogLabel } from '@/lib/decision-labels';
import { useI18n } from '@/lib/i18n';
import { useCapability } from '@/lib/identity';
import { isReadDenied, useTemplateFingerprints } from '@/lib/requests-jobs-queries';
import { useConsoleNavigator } from '@/lib/useConsoleNavigator';

interface GroupRow extends Record<string, unknown> {
  id: string;
  names: string;
  count: number;
  active: number;
  updated_at: string | null;
  members: TemplateFingerprint[];
}

function toRow(members: TemplateFingerprint[]): GroupRow {
  const dates = members
    .map((row) => row.updated_at ?? row.created_at ?? '')
    .filter(Boolean)
    .sort();
  return {
    id: members[0].id,
    names: [...new Set(members.map((row) => row.name || row.id))].join(' · '),
    count: members.length,
    active: members.filter((row) => row.status === 'active').length,
    updated_at: dates.at(-1) ?? null,
    members,
  };
}

export function OverlapsModule() {
  const { t, fmtDateTime } = useI18n();
  const go = useConsoleNavigator();
  const canRead = useCapability(CAP.WORKFLOWS_READ);
  const query = useTemplateFingerprints(canRead);
  const [selected, setSelected] = useState<GroupRow | null>(null);
  const rows = useMemo(() => groupSameSteps(query.data ?? []).map(toRow), [query.data]);

  const groupColumns: Array<DataTableColumn<GroupRow>> = [
    {
      key: 'names',
      label: t('requestsJobs.col.workflows'),
      phone: 'name',
      sortable: true,
      render: (raw) => <bdi>{String(raw)}</bdi>,
    },
    { key: 'count', label: t('requestsJobs.col.copies'), phone: 'detail', align: 'right', sortable: true },
    { key: 'active', label: t('requestsJobs.col.active'), align: 'right', sortable: true },
    { key: 'updated_at', label: t('requestsJobs.col.changed'), format: 'datetime', sortable: true },
  ];

  const denied = (
    <StateView kind="denied" capability={CAP.WORKFLOWS_READ} hint={t('requestsJobs.overlaps.denied')} />
  );
  let content;
  if (!canRead) content = denied;
  else if (query.isLoading) content = <StateView kind="loading" />;
  else if (query.error) {
    content = isReadDenied(query.error) ? (
      denied
    ) : (
      <StateView kind="error" onRetry={() => void query.refetch()} />
    );
  } else if (!rows.length) {
    content = (
      <StateView
        kind="empty"
        title={t('requestsJobs.overlaps.empty')}
        hint={t('requestsJobs.overlaps.emptyHint')}
      />
    );
  } else {
    content = (
      <DataTable<GroupRow>
        columns={groupColumns}
        rows={rows}
        viewKey="workflow_overlaps"
        onRowClick={setSelected}
        allowSelection={false}
      />
    );
  }

  return (
    <div className="page">
      <PageHeader
        eyebrow={t('requestsJobs.workflows')}
        titlePlain={t('requestsJobs.overlaps.title')}
        actions={[
          <Button
            key="templates"
            label={t('requestsJobs.overlaps.templates')}
            kind="ghost"
            onClick={() => go('/workflows/templates')}
          />,
        ]}
      />
      {content}
      {selected ? (
        <Drawer open title={t('requestsJobs.overlaps.title')} size="lg" onClose={() => setSelected(null)}>
          <p className="state__hint">{t('requestsJobs.overlaps.panelHint')}</p>
          <ul style={{ listStyle: 'none', margin: 0, padding: 0 }}>
            {selected.members.map((row) => (
              <li key={row.id} className="view-bar">
                <strong>
                  <bdi>{row.name || row.id}</bdi>
                </strong>
                {row.version ? <bdi className="mono">{String(row.version)}</bdi> : null}
                <Chip
                  label={
                    catalogLabel(t, 'workflowWords.workflow_status', row.status) ?? t('requestsJobs.other')
                  }
                  kind={
                    (lookupRow('workflow_status', String(row.status ?? ''))?.tone as ChipKind | undefined) ??
                    'neutral'
                  }
                  size="xs"
                />
                {row.updated_at ? <span>{fmtDateTime(row.updated_at)}</span> : null}
                <span className="view-bar__spacer" />
                <Button
                  label={t('requestsJobs.overlaps.open')}
                  kind="ghost"
                  size="sm"
                  onClick={() => go(`/workflows/templates?template=${encodeURIComponent(row.id)}`)}
                />
              </li>
            ))}
          </ul>
        </Drawer>
      ) : null}
    </div>
  );
}
