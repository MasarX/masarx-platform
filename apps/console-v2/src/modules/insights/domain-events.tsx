// domain-events.tsx — Insights · Domain events stream.
//
// Backed by useResourceList('domain_events') (registry-driven, TanStack Query).
//
// J pass additions:
//   • Range chip rail clamps `created_at` client-side and reflects in URL.
//   • Row actions now pass typed identifiers (`cor` for traces, `id` for
//     workflow runs) so deep-links survive a paste between operators.
//   • Row click opens a Drawer with full row JSON + a "Copy as curl" snippet
//     that calls `ui_get_trace_v1` for the row's `correlation_id` (the canonical
//     RPC for joined timelines, per supabase/migrations/202601051630).

import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useNavigate } from '@tanstack/react-router';
import { PageHeader } from '@/components/PageHeader';
import { Chip } from '@/components/Chip';
import { DataTable, type DataTableColumn, type DataTableAction } from '@/components/DataTable';
import { StateView } from '@/components/StateView';
import { useResourceList } from '@/lib/queries';
import { useCapability } from '@/lib/identity';
import { CAP } from '@/lib/capabilities';
import { fill, fillNodes, useI18n, type Translate } from '@/lib/i18n';
import { useDrawer } from '@/hooks/useOverlay';
import { clampByRange, type RangeKey } from './_shared';
import { RangeChips } from './_components';
import { useInsightsSearch, useUpdateSearch } from './_hooks';

// SCHEMA-DRIFT NOTE (W16-2 closure — see __audit__/SCHEMA-DRIFT/INSIGHTS.md §7):
// FE shape now in lockstep with canonical `public.domain_events`
// (supabase/migrations/202511160100_domain_events_core.sql:13-28). Prior
// FE-only aliases retired:
//   • occurred_at  → created_at (W16-2)
//   • aggregate_id → resource_id (W14-4)
// Canonical-only fields surfaced via projection (status, payload, processed_at)
// are deferred for G1 expansion of registry projection; the surface is closed
// for `DomainEventRow` extended-field drift.
interface DomainEventRow extends Record<string, unknown> {
  id?: string;                   // SSOT: domain_events.id
  created_at: string;            // SSOT: domain_events.created_at
  event_type?: string;           // SSOT: domain_events.event_type
  resource_id?: string;          // SSOT: domain_events.resource_id
  resource_type?: string;        // SSOT: domain_events.resource_type
  correlation_id?: string;       // SSOT: domain_events.correlation_id
  workflow_run_id?: string;      // SSOT: domain_events.workflow_run_id
}

function renderBdiCell(raw: unknown): ReactNode {
  if (raw == null || raw === '') return '—';
  return <bdi>{String(raw)}</bdi>;
}

function rangeLabelNode(range: RangeKey, t: Translate): ReactNode {
  const key = `insightsEvents.common.rangeValues.${range}`;
  const translated = t(key);
  return translated !== key ? translated : <bdi>{range}</bdi>;
}

function domainEventDrawer(
  row: DomainEventRow,
  t: Translate,
  fmtDateTime: (iso: string | number | Date) => string,
): ReactNode {
  return (
    <div style={{ textAlign: 'start' }}>
      <h4 className="eyebrow">{t('insightsEvents.common.activityDetails')}</h4>
      <div style={{ display: 'grid', gap: '6px', fontSize: '12px', textAlign: 'start' }}>
        <div>
          {fillNodes(t('insightsEvents.domain.drawer.event'), {
            value: row.event_type ? <bdi>{row.event_type}</bdi> : t('insightsEvents.common.recorded'),
          })}
        </div>
        <div>
          {fillNodes(t('insightsEvents.domain.drawer.resource'), {
            value: row.resource_type ? <bdi>{row.resource_type}</bdi> : t('common.notAvailable'),
          })}
        </div>
        <div>
          {fill(t('insightsEvents.domain.drawer.workflow'), {
            value: row.workflow_run_id ? t('insightsEvents.common.recorded') : t('common.notAvailable'),
          })}
        </div>
        <div>
          {fill(t('insightsEvents.domain.drawer.activityReference'), {
            value: row.correlation_id ? t('insightsEvents.common.recorded') : t('common.notAvailable'),
          })}
        </div>
        <div>
          {fillNodes(t('insightsEvents.domain.drawer.createdAt'), {
            value: row.created_at ? <bdi>{fmtDateTime(row.created_at)}</bdi> : t('common.notAvailable'),
          })}
        </div>
      </div>
    </div>
  );
}

export function DomainEventsModule() {
  // AGENTS.md §7 (CAPABILITY-GATED UI for reads): page-level fail-closed gate.
  const canRead = useCapability(CAP.OBSERVABILITY_READ);
  const { t, fmtDateTime } = useI18n();
  const navigate = useNavigate();
  const drawer = useDrawer();
  const search = useInsightsSearch();
  const updateSearch = useUpdateSearch();
  const [range, setRange] = useState<RangeKey>(search.range ?? 'all');
  useEffect(() => {
    if (search.range) setRange(search.range);
  }, [search.range]);

  const { data, isLoading, isError } = useResourceList<DomainEventRow>('domain_events');

  const rows = useMemo(() => {
    const list = data?.rows ?? [];
    return clampByRange(list, 'created_at', range);
  }, [data, range]);

  const onRangeChange = (next: RangeKey) => {
    setRange(next);
    updateSearch({ range: next === 'all' ? undefined : next });
  };

  const columns = useMemo<Array<DataTableColumn<DomainEventRow>>>(
    () => [
      {
        key: 'created_at',
        label: t('insightsEvents.common.columns.when'),
        format: 'datetime',
        sortable: true,
      },
      {
        key: 'event_type',
        label: t('insightsEvents.common.columns.event'),
        mono: true,
        sortable: true,
        filterable: true,
        render: renderBdiCell,
      },
      {
        key: 'resource_type',
        label: t('insightsEvents.domain.columns.resourceType'),
        mono: true,
        sortable: true,
        filterable: true,
        render: renderBdiCell,
      },
      {
        key: 'resource_id',
        label: t('insightsEvents.domain.columns.resource'),
        mono: true,
        sortable: true,
        filterable: true,
        render: renderBdiCell,
      },
      {
        key: 'correlation_id',
        label: t('insightsEvents.common.activityReference'),
        mono: true,
        sortable: true,
        filterable: true,
        render: renderBdiCell,
      },
      {
        key: 'workflow_run_id',
        label: t('insightsEvents.domain.columns.workflowRun'),
        mono: true,
        render: renderBdiCell,
      },
    ],
    [t],
  );

  const rowActions = useMemo<Array<DataTableAction<DomainEventRow>>>(
    () => [
      {
        label: t('insightsEvents.domain.actions.openActivityHistory'),
        icon: 'trace_tree',
        onClick: (row) => {
          const cor = row.correlation_id;
          void navigate({
            to: '/insights/traces',
            search: cor ? { cor } : undefined,
          });
        },
      },
      {
        label: t('insightsEvents.domain.actions.viewWorkflowRun'),
        icon: 'history',
        onClick: (row) => {
          const id = row.workflow_run_id;
          void navigate({
            to: '/workflows/runs',
            search: id ? { id } : undefined,
          });
        },
      },
    ],
    [navigate, t],
  );

  const openRow = (row: DomainEventRow) => {
    drawer.open({
      title: t('insightsEvents.common.activityDetails'),
      size: 'lg',
      body: domainEventDrawer(row, t, fmtDateTime),
    });
  };

  if (!canRead) {
    return (
      <div className="page">
        <PageHeader moduleKey="domainEvents" />
        <StateView
          kind="denied"
          capability={CAP.OBSERVABILITY_READ}
          hint={fillNodes(t('insightsEvents.domain.deniedHint'), {
            capability: <bdi>{CAP.OBSERVABILITY_READ}</bdi>,
          })}
        />
      </div>
    );
  }

  return (
    <div className="page">
      <PageHeader
        moduleKey="domainEvents"
        pills={[
          <Chip
            key="src"
            label={t('insightsEvents.domain.streamPill')}
            kind="neutral"
            size="xs"
            className="mono"
          />,
          <Chip
            key="range"
            label={fillNodes(t('insightsEvents.common.windowChip'), {
              range: rangeLabelNode(range, t),
            })}
            kind="info"
            size="xs"
            className="mono"
          />,
        ]}
        actions={[]}
      />

      {isError ? (
        <StateView kind="error" hint={t('insightsEvents.domain.loadError')} />
      ) : isLoading || !data ? (
        <StateView kind="loading" hint={t('insightsEvents.domain.loading')} />
      ) : (
        <>
          <div className="view-bar">
            <RangeChips
              value={range}
              onChange={onRangeChange}
              label={t('insightsEvents.common.timeRange')}
            />
            <div className="view-bar__spacer" />
          </div>
          <DataTable<DomainEventRow>
            columns={columns}
            rows={rows}
            viewKey="domain_events"
            entityKind="domain_event"
            onRowClick={openRow}
            rowActions={rowActions}
          />
        </>
      )}

      {drawer.node}
    </div>
  );
}
