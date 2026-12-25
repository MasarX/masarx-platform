// _audit-records.tsx: every stored row change of the last 30 days, straight from `public.audit_table_changes`.
// The page's first tab is the readable trail; this one is for tracing a value back to the write that set it.

import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useNavigate } from '@tanstack/react-router';
import { Chip, type ChipKind } from '@/components/Chip';
import { DataTable, type DataTableAction, type DataTableColumn } from '@/components/DataTable';
import { StateView } from '@/components/StateView';
import { useResourceList } from '@/lib/queries';
import { useDrawer } from '@/hooks/useOverlay';
import { CAP } from '@/lib/capabilities';
import { useI18n, type Translate } from '@/lib/i18n';
import { clampByRange, type RangeKey } from './_shared';
import { RangeChips } from './_components';
import { useInsightsSearch, useUpdateSearch } from './_hooks';
import { useAuditChangeWords } from './_audit-change';
import { AuditDetails } from './_audit-details';
import { CodeValue } from './_cells';
import { usePersonName } from './_people';

// Canonical row shape from public.audit_table_changes
// (supabase/migrations/202512011211_audit_table_changes.sql:10-24).
// W6-6 schema-drift note: this interface is now in lockstep with the
// canonical column names — the prior FE-only aliases (occurred_at, table,
// actor, diff) are removed in favor of the SSOT names.
export interface AuditTableChangeRow extends Record<string, unknown> {
  id?: string; // SSOT: audit_table_changes.id
  organization_id?: string | null; // SSOT: audit_table_changes.organization_id
  schema_name?: string; // SSOT: audit_table_changes.schema_name
  table_name?: string; // SSOT: audit_table_changes.table_name
  op?: 'INSERT' | 'UPDATE' | 'DELETE' | 'TRUNCATE' | string; // SSOT: audit_table_changes.op
  pk?: unknown; // SSOT: audit_table_changes.pk (JSONB)
  row_old?: unknown; // SSOT: audit_table_changes.row_old (JSONB)
  row_new?: unknown; // SSOT: audit_table_changes.row_new (JSONB)
  changed_by?: string; // SSOT: audit_table_changes.changed_by
  correlation_id?: string; // SSOT: audit_table_changes.correlation_id
  request_context?: unknown; // SSOT: audit_table_changes.request_context (JSONB)
  created_at: string; // SSOT: audit_table_changes.created_at
}

function isCapabilityDenied(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: string }).code;
  if (code === 'capability_denied') return true;
  const message = (err as { message?: string }).message ?? '';
  return /Capability denied/i.test(message);
}

function pkLabel(pk: unknown): string {
  if (pk == null) return '';
  if (typeof pk === 'string') return pk;
  if (typeof pk === 'object') {
    const idVal = (pk as Record<string, unknown>).id;
    if (idVal != null) return String(idVal);
    return JSON.stringify(pk);
  }
  return String(pk);
}

function auditOpLabel(op: AuditTableChangeRow['op'], t: Translate): ReactNode {
  if (!op) return t('insightsAudit.drawer.updated');
  const opStr = String(op);
  const key = `insightsAudit.op.${opStr}`;
  const translated = t(key);
  if (translated !== key) return translated;
  return <bdi>{opStr}</bdi>;
}

const OP_KIND: Record<string, ChipKind> = {
  INSERT: 'good',
  UPDATE: 'info',
  DELETE: 'danger',
  TRUNCATE: 'danger',
};

function opChip(op: AuditTableChangeRow['op'], t: Translate): ReactNode {
  return <Chip label={auditOpLabel(op, t)} kind={OP_KIND[String(op)] ?? 'neutral'} size="xs" />;
}

// The row plus the words the table shows, so search and the CSV export carry them.
type AuditDisplayRow = AuditTableChangeRow & { what_changed: string; who: string | null };

/** The page checks `audit_log.read` before it renders this. */
export function AuditRecords() {
  const { t } = useI18n();
  const navigate = useNavigate();
  // Wave 6 W6-3 reconciliation: canonical SSOT read seam. Production swap
  // routes through `ui_list_resource_v1('audit_table_changes')` with
  // audit_log.read RLS gating (registry-driven; see seed-raw/registry.js).
  const {
    data: listResult,
    isLoading,
    isError,
    error,
    refetch,
  } = useResourceList<AuditTableChangeRow>('audit_table_changes', { page_size: 100 }, { retry: false });
  const personName = usePersonName();
  const words = useAuditChangeWords(personName);
  const drawer = useDrawer();

  // URL-driven typed state: ?range=24h is the only J-owned param here.
  const search = useInsightsSearch();
  const updateSearch = useUpdateSearch();
  const [range, setRange] = useState<RangeKey>(search.range ?? '24h');
  // Keep local state in sync if URL changes (back/forward, paste).
  useEffect(() => {
    if (search.range) setRange(search.range);
  }, [search.range]);

  const onRangeChange = (next: RangeKey) => {
    setRange(next);
    updateSearch({ range: next === '24h' ? undefined : next });
  };

  const columns = useMemo<Array<DataTableColumn<AuditDisplayRow>>>(
    () => [
      {
        key: 'created_at',
        phone: 'detail',
        label: t('insightsAudit.columns.when'),
        format: 'datetime',
        sortable: true,
      },
      {
        key: 'changed_by',
        label: t('insightsAudit.columns.actor'),
        sortable: true,
        filterable: true,
        searchText: (row) => row.who ?? '',
        render: (raw, row) => (
          <div style={{ minWidth: '110px' }}>
            <CodeValue value={row.who ?? raw} />
          </div>
        ),
      },
      {
        key: 'what_changed',
        phone: 'name',
        label: t('insightsAudit.columns.whatChanged'),
        sortable: true,
        render: (raw) => (
          <div style={{ minWidth: '180px' }}>
            <CodeValue value={raw} />
          </div>
        ),
      },
      { key: 'pk', label: t('insightsAudit.columns.pk'), mono: true, sortable: true, filterable: true },
      {
        key: 'op',
        label: t('insightsAudit.columns.op'),
        sortable: true,
        filterable: true,
        render: (raw) => opChip(raw as AuditTableChangeRow['op'], t),
      },
      {
        key: 'table_name',
        label: t('insightsAudit.columns.table'),
        mono: true,
        sortable: true,
        filterable: true,
        render: (raw) => <CodeValue value={raw} />,
      },
      {
        key: 'schema_name',
        label: t('insightsAudit.columns.schema'),
        mono: true,
        sortable: true,
        filterable: true,
        hidden: true,
      },
      {
        key: 'correlation_id',
        label: t('insightsAudit.columns.activityReference'),
        mono: true,
        sortable: true,
        filterable: true,
        render: (raw) => <CodeValue value={raw} />,
      },
    ],
    [t],
  );

  // Activity history has its own permission; the audit permission does not open it.
  const rowActions: Array<DataTableAction<AuditDisplayRow>> = [
    {
      label: t('insightsAudit.actions.openActivityHistory'),
      icon: 'trace_tree',
      capability: CAP.OBSERVABILITY_READ,
      hidden: (row) => !row.correlation_id,
      onClick: (row) => void navigate({ to: '/insights/traces', search: { cor: row.correlation_id } }),
    },
  ];

  const rows = useMemo<AuditDisplayRow[]>(() => {
    const list = listResult?.rows ?? [];
    const named = list.map((r) => ({
      ...r,
      pk: pkLabel(r.pk),
      what_changed: words.summary(r),
      who: personName(r.changed_by),
    }));
    return clampByRange(named, 'created_at', range);
  }, [listResult, range, words, personName]);

  const openRow = (row: AuditDisplayRow) => {
    // The raw record is the stored row, without the words added for the table.
    const stored = listResult?.rows.find((r) => r.id === row.id) ?? row;
    drawer.open({
      title: t('insightsAudit.drawer.title'),
      size: 'lg',
      body: (
        <AuditDetails
          row={stored}
          item={String(row.pk ?? '')}
          words={words}
          op={opChip(row.op, t)}
          who={row.who}
        />
      ),
    });
  };

  return (
    <>
      {isError && isCapabilityDenied(error) ? (
        <StateView
          kind="denied"
          capability={CAP.AUDIT_LOG_READ}
          hint={t('insightsAudit.states.deniedNeedAccess')}
        />
      ) : isError ? (
        <StateView kind="error" hint={t('insightsAudit.states.errorHint')} onRetry={() => void refetch()} />
      ) : isLoading || !listResult ? (
        <StateView kind="loading" hint={t('insightsAudit.states.loadingHint')} />
      ) : (
        <>
          <div className="view-bar">
            <RangeChips value={range} onChange={onRangeChange} />
            <div className="view-bar__spacer" />
          </div>
          <DataTable<AuditDisplayRow>
            columns={columns}
            rows={rows}
            viewKey="audit_table_changes"
            entityKind="audit_entry"
            onRowClick={openRow}
            rowActions={rowActions}
            emptyText={t('insightsAudit.states.emptyHint')}
          />
        </>
      )}

      {drawer.node}
    </>
  );
}
