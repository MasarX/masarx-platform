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
import { Chip, type ChipKind } from '@/components/Chip';
import { DataTable, type DataTableColumn, type DataTableAction } from '@/components/DataTable';
import { StateView } from '@/components/StateView';
import { useResourceList } from '@/lib/queries';
import { useCapability } from '@/lib/identity';
import { CAP } from '@/lib/capabilities';
import { fillNodes, useI18n, type Translate } from '@/lib/i18n';
import { useDrawer } from '@/hooks/useOverlay';
import { clampByRange, type RangeKey } from './_shared';
import { RangeChips } from './_components';
import { useInsightsSearch, useUpdateSearch } from './_hooks';
import { lookupRow } from '@/lib/api';
import { prettyOperatorJson } from '@/lib/operator-redaction';
import { CodeValue, NamedCode } from './_cells';
import { isFailedEvent } from './_event-status';
import { eventName, resourceName, statusName } from './_names';
import { InsightsTabs } from './_tabs';
import { EventRules } from './_event-rules';

// SCHEMA-DRIFT NOTE (W16-2 closure — see __audit__/SCHEMA-DRIFT/INSIGHTS.md §7):
// FE shape now in lockstep with canonical `public.domain_events`
// (supabase/migrations/202511160100_domain_events_core.sql:13-28). Prior
// FE-only aliases retired:
//   • occurred_at  → created_at (W16-2)
//   • aggregate_id → resource_id (W14-4)
// `status`, `error_reason` and `payload` come with the live read. A read without
// them hides the status column and the matching drawer lines.
interface DomainEventRow extends Record<string, unknown> {
  id?: string;                   // SSOT: domain_events.id
  created_at: string;            // SSOT: domain_events.created_at
  event_type?: string;           // SSOT: domain_events.event_type
  resource_id?: string;          // SSOT: domain_events.resource_id
  resource_type?: string;        // SSOT: domain_events.resource_type
  correlation_id?: string;       // SSOT: domain_events.correlation_id
  workflow_run_id?: string;      // SSOT: domain_events.workflow_run_id
  status?: string;               // SSOT: domain_events.status
  error_reason?: string | null;  // SSOT: domain_events.error_reason
  payload?: Record<string, unknown> | null; // SSOT: domain_events.payload
}

function rangeLabelNode(range: RangeKey, t: Translate): ReactNode {
  const key = `insightsEvents.common.rangeValues.${range}`;
  const translated = t(key);
  return translated !== key ? translated : <bdi>{range}</bdi>;
}

const DETAIL_STYLE = { display: 'grid', gap: '6px', fontSize: '12px', textAlign: 'start' } as const;
const DATA_STYLE = {
  background: 'var(--paper-3)',
  padding: '10px',
  borderRadius: '4px',
  fontSize: '11px',
  margin: '6px 0 0',
  overflow: 'auto',
} as const;

function statusKind(status: unknown): ChipKind {
  const tone = lookupRow('trace_event_status', String(status ?? ''))?.tone;
  return (tone as ChipKind | undefined) ?? 'neutral';
}

function DomainEventDetails({ row }: { row: DomainEventRow }) {
  const { t, locale, fmtDateTime } = useI18n();
  const line = (key: string, value: unknown) => (
    <div>
      {fillNodes(t(`insightsEvents.domain.drawer.${key}`), {
        value: value ? <bdi>{String(value)}</bdi> : t('common.notAvailable'),
      })}
    </div>
  );
  const hasPayload = Boolean(row.payload) && Object.keys(row.payload ?? {}).length > 0;
  return (
    <div style={{ textAlign: 'start' }} data-testid="domain-events-drawer-body">
      <p>
        <strong>{eventName(row.event_type, t, locale)}</strong>
      </p>
      <h3 className="eyebrow">{t('insightsEvents.common.activityDetails')}</h3>
      <div style={DETAIL_STYLE}>
        {line('event', row.event_type)}
        {line('resource', row.resource_type ? resourceName(row.resource_type, t, locale) : null)}
        {line('item', row.resource_id)}
        {row.status ? line('status', statusName(row.status, t, locale)) : null}
        {row.error_reason ? line('error', row.error_reason) : null}
        {line('workflow', row.workflow_run_id)}
        {line('activityReference', row.correlation_id)}
        {line('createdAt', row.created_at ? fmtDateTime(row.created_at) : null)}
      </div>
      {hasPayload ? (
        <>
          <h3 className="eyebrow" style={{ marginTop: '12px' }}>
            {t('insightsEvents.domain.drawer.data')}
          </h3>
          {/* A scrolling block needs keyboard focus. */}
          <pre
            className="mono"
            dir="ltr"
            tabIndex={0}
            aria-label={t('insightsEvents.domain.drawer.data')}
            style={DATA_STYLE}
          >
            {prettyOperatorJson(row.payload)}
          </pre>
        </>
      ) : null}
    </div>
  );
}

export function DomainEventsModule() {
  // AGENTS.md §7 (CAPABILITY-GATED UI for reads): page-level fail-closed gate.
  const canRead = useCapability(CAP.OBSERVABILITY_READ);
  const { t, locale } = useI18n();
  const navigate = useNavigate();
  const drawer = useDrawer();
  const search = useInsightsSearch();
  const updateSearch = useUpdateSearch();
  const [tab, setTab] = useState('stream');
  const [range, setRange] = useState<RangeKey>(search.range ?? 'all');
  useEffect(() => {
    if (search.range) setRange(search.range);
  }, [search.range]);

  const { data, isLoading, isError, refetch } = useResourceList<DomainEventRow>(
    'domain_events',
    undefined,
    { enabled: canRead },
  );

  const rows = useMemo(() => {
    const list = data?.rows ?? [];
    return clampByRange(list, 'created_at', range);
  }, [data, range]);

  const knownEvents = useMemo(
    () => [...new Set((data?.rows ?? []).map((row) => row.event_type).filter((code): code is string => Boolean(code)))].sort(),
    [data],
  );

  const onRangeChange = (next: RangeKey) => {
    setRange(next);
    updateSearch({ range: next === 'all' ? undefined : next });
  };

  const hasStatus = rows.some((row) => Boolean(row.status));

  const columns = useMemo<Array<DataTableColumn<DomainEventRow>>>(
    () => [
      {
        key: 'created_at',
        phone: 'detail',
        label: t('insightsEvents.common.columns.when'),
        format: 'datetime',
        sortable: true,
      },
      {
        key: 'event_type',
        phone: 'name',
        label: t('insightsEvents.common.columns.event'),
        sortable: true,
        filterable: true,
        searchText: (row) => eventName(row.event_type, t, locale),
        render: (raw) => <NamedCode name={eventName(raw, t, locale)} code={String(raw ?? '')} />,
      },
      ...(hasStatus
        ? [
            {
              key: 'status',
              label: t('insightsEvents.domain.columns.status'),
              sortable: true,
              filterable: true,
              searchText: (row: DomainEventRow) => statusName(row.status, t, locale),
              render: (raw: unknown) =>
                raw ? (
                  <Chip label={statusName(raw, t, locale)} kind={statusKind(raw)} size="xs" />
                ) : (
                  '—'
                ),
            },
          ]
        : []),
      {
        key: 'resource_type',
        label: t('insightsEvents.domain.columns.resourceType'),
        sortable: true,
        filterable: true,
        searchText: (row) => resourceName(row.resource_type, t, locale),
        render: (raw) => (raw ? resourceName(raw, t, locale) : '—'),
      },
      {
        key: 'resource_id',
        label: t('insightsEvents.domain.columns.resource'),
        mono: true,
        sortable: true,
        filterable: true,
        render: (raw) => <CodeValue value={raw} />,
      },
      {
        key: 'correlation_id',
        label: t('insightsEvents.common.activityReference'),
        mono: true,
        sortable: true,
        filterable: true,
        render: (raw) => <CodeValue value={raw} />,
      },
      {
        key: 'workflow_run_id',
        label: t('insightsEvents.domain.columns.workflowRun'),
        mono: true,
        render: (raw) => <CodeValue value={raw} />,
      },
    ],
    [t, locale, hasStatus],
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
            search: id ? ({ focus: id } as never) : undefined,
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
      body: <DomainEventDetails row={row} />,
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
          />,
          <Chip
            key="range"
            label={fillNodes(t('insightsEvents.common.windowChip'), {
              range: rangeLabelNode(range, t),
            })}
            kind="info"
            size="xs"
          />,
        ]}
        actions={[]}
      />

      <InsightsTabs
        tabs={[
          { key: 'stream', label: t('integrationRules.events.stream') },
          { key: 'rules', label: t('integrationRules.events.rules') },
        ]}
        value={tab}
        onChange={setTab}
        label={t('integrationRules.events.tabs')}
      >
        {tab === 'rules' ? (
          <EventRules known={knownEvents} />
        ) : isError ? (
          <StateView
            kind="error"
            hint={t('insightsEvents.domain.loadError')}
            onRetry={() => void refetch()}
          />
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
              getRowClass={(row) => (isFailedEvent(row) ? 'is-risk' : undefined)}
              emptyText={t('insightsEvents.domain.emptyHint')}
            />
          </>
        )}
      </InsightsTabs>

      {drawer.node}
    </div>
  );
}
