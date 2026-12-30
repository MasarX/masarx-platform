// _audit-activity.tsx: the organization's audit trail. The server filters, searches and pages it, so a
// result covers the whole trail and not only the rows on screen.
import { useEffect, useId, useMemo, useState } from 'react';
import { useNavigate } from '@tanstack/react-router';
import { Button } from '@/components/Button';
import { Chip, type ChipKind } from '@/components/Chip';
import { DataTable, type DataTableAction, type DataTableColumn } from '@/components/DataTable';
import { StateView } from '@/components/StateView';
import { pushToast } from '@/components/toastStore';
import { useDrawer } from '@/hooks/useOverlay';
import {
  exportAuditEvents,
  getAuditExport,
  verifyAuditTrail,
  type AuditEvent,
  type AuditExportFormat,
  type AuditTrailCheck,
} from '@/lib/api';
import { CAP } from '@/lib/capabilities';
import { fill, useI18n } from '@/lib/i18n';
import { useIdentity } from '@/lib/identity';
import { AuditEntry } from './_audit-entry';
import { useActivityFilters, type ActivityFilters } from './_audit-filters';
import { useAuditEventOptions, useAuditEvents } from './_audit-queries';
import { useAuditWords } from './_audit-words';
import { CodeValue } from './_cells';
import { usePersonName } from './_people';

const OUTCOMES = ['success', 'failure', 'denied'] as const;
const OUTCOME_KIND: Record<string, ChipKind> = { success: 'good', failure: 'danger', denied: 'warn' };
const RANGE_LABELS: Record<string, string> = {
  '24h': 'day',
  '7d': 'week',
  '30d': 'month',
  '90d': 'all',
  custom: 'custom',
};
const INLINE_FIELD_STYLE = { flexDirection: 'row', alignItems: 'center', gap: '6px', margin: 0 } as const;
const FIELD_STYLE = { flex: '1 1 160px', minWidth: 0, maxWidth: 260 } as const;

/** An entry plus the words the table shows, so grouping and local copies carry them. */
type ActivityRow = AuditEvent & { what: string; who: string; record: string; app: string };

interface Choice {
  key: 'category' | 'action' | 'who' | 'outcome';
  label: string;
  options: Array<{ value: string; label: string }>;
}

function download(content: string, format: AuditExportFormat): void {
  const mime = format === 'jsonl' ? 'application/x-ndjson;charset=utf-8' : 'text/csv;charset=utf-8';
  const url = URL.createObjectURL(new Blob([content], { type: mime }));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `audit-log-${new Date().toISOString().slice(0, 10)}.${format}`;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

export function AuditActivity() {
  const { t, fmtNumber } = useI18n();
  const text = (key: string) => t(`insightsAudit.activity.${key}`);
  const label = (key: string) => t(`insightsAudit.filters.${key}`);
  const navigate = useNavigate();
  const organizationId = useIdentity().scope.tenant?.id ?? null;
  const personName = usePersonName();
  const words = useAuditWords(personName);
  const drawer = useDrawer();
  const panelId = useId();

  const { filters, update, query } = useActivityFilters();
  const [typed, setTyped] = useState(filters.q);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<'export' | 'check' | null>(null);
  const [exportFormat, setExportFormat] = useState<AuditExportFormat>('csv');
  const [check, setCheck] = useState<{ organizationId: string | null; result: AuditTrailCheck } | null>(null);

  useEffect(() => {
    if (typed === filters.q) return;
    const timer = setTimeout(() => update({ q: typed }), 300);
    return () => clearTimeout(timer);
  }, [typed, filters.q, update]);

  const events = useAuditEvents(query, organizationId);
  const options = useAuditEventOptions(organizationId);

  const rows = useMemo<ActivityRow[]>(
    () =>
      (events.data?.pages ?? []).flatMap((page) =>
        page.rows.map((event) => ({
          ...event,
          what: words.action(event.action, event.resource_type),
          who: words.actor(event),
          record: words.record(event),
          app: words.app(event),
        })),
      ),
    [events.data, words],
  );

  const columns = useMemo<Array<DataTableColumn<ActivityRow>>>(
    () => [
      { key: 'created_at', phone: 'detail', label: t('insightsAudit.columns.when'), format: 'datetime' },
      { key: 'who', label: t('insightsAudit.columns.actor'), render: (raw) => <CodeValue value={raw} /> },
      {
        key: 'what',
        phone: 'name',
        label: t('insightsAudit.columns.whatChanged'),
        render: (raw) => <CodeValue value={raw} />,
      },
      {
        key: 'record',
        label: t('insightsAudit.activity.record'),
        render: (raw) => <CodeValue value={raw} />,
      },
      {
        key: 'outcome',
        phone: 'status',
        label: t('insightsAudit.activity.result'),
        render: (raw) => (
          <Chip
            label={t(`insightsAudit.outcome.${String(raw)}`)}
            kind={OUTCOME_KIND[String(raw)] ?? 'neutral'}
            size="xs"
          />
        ),
      },
      { key: 'app', label: t('insightsAudit.activity.app'), render: (raw) => <CodeValue value={raw} /> },
      {
        key: 'category',
        label: t('insightsAudit.activity.area'),
        hidden: true,
        render: (raw) => <CodeValue value={words.area(String(raw))} />,
      },
      {
        key: 'reason',
        label: t('insightsAudit.activity.reason'),
        hidden: true,
        render: (raw) => <CodeValue value={raw} />,
      },
    ],
    [t, words],
  );

  const rowActions: Array<DataTableAction<ActivityRow>> = [
    {
      label: text('sameRecord'),
      icon: 'filter',
      hidden: (row) => !row.resource_id,
      onClick: (row) => update({ rtype: row.resource_type, rid: row.resource_id ?? '' }),
    },
    {
      label: text('samePerson'),
      icon: 'user',
      hidden: (row) => !row.actor_user_id,
      onClick: (row) => update({ who: row.actor_user_id ?? '' }),
    },
    {
      // Activity history has its own permission; the audit permission does not open it.
      label: t('insightsAudit.actions.openActivityHistory'),
      icon: 'trace_tree',
      capability: CAP.OBSERVABILITY_READ,
      hidden: (row) => !row.correlation_id,
      onClick: (row) =>
        void navigate({ to: '/insights/traces', search: { cor: row.correlation_id ?? undefined } }),
    },
  ];

  const byLabel = (a: { label: string }, b: { label: string }) => a.label.localeCompare(b.label);
  const choices: Choice[] = [
    {
      key: 'category',
      label: label('area'),
      options: (options.data?.categories ?? [])
        .map((value) => ({ value, label: words.area(value) }))
        .sort(byLabel),
    },
    {
      key: 'action',
      label: label('action'),
      options: (options.data?.actions ?? [])
        .map((value) => ({ value, label: words.action(value) }))
        .sort(byLabel),
    },
    {
      key: 'who',
      label: label('person'),
      options: (options.data?.actors ?? [])
        .map(({ id, name }) => ({ value: id, label: name ?? personName(id) ?? id }))
        .sort(byLabel),
    },
    {
      key: 'outcome',
      label: label('outcome'),
      options: OUTCOMES.map((value) => ({ value, label: t(`insightsAudit.outcome.${value}`) })),
    },
  ];

  const active = choices
    .filter((choice) => filters[choice.key])
    .map((choice) => ({
      key: choice.key as string,
      label: `${choice.label}: ${choice.options.find((o) => o.value === filters[choice.key])?.label ?? filters[choice.key]}`,
      clear: { [choice.key]: '' } as Partial<ActivityFilters>,
    }));
  if (filters.rid) {
    const name = rows.find((row) => row.resource_id === filters.rid)?.record;
    active.push({
      key: 'record',
      label: `${label('record')}: ${name || label('oneRecord')}`,
      clear: { rtype: '', rid: '' },
    });
  }

  const onExport = async () => {
    if (busy) return;
    setBusy('export');
    try {
      let result = await exportAuditEvents(query, organizationId, exportFormat);
      for (
        let attempt = 0;
        attempt < 60 && (result.status === 'queued' || result.status === 'running');
        attempt += 1
      ) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        result = await getAuditExport(result.id, organizationId);
      }
      if (result.status !== 'ready' || result.content == null)
        throw new Error(result.error_code ?? 'audit_export_not_ready');
      download(result.content, result.format);
      pushToast(text('exported'), 'good');
    } catch {
      pushToast(text('exportFailed'), 'danger');
    } finally {
      setBusy(null);
    }
  };

  const onCheck = async () => {
    setBusy('check');
    try {
      setCheck({ organizationId, result: await verifyAuditTrail(organizationId) });
    } catch {
      setCheck(null);
      pushToast(text('checkFailed'), 'danger');
    } finally {
      setBusy(null);
    }
  };
  const checked = check?.organizationId === organizationId ? check.result : null;

  return (
    <>
      <div className="view-bar" data-testid="audit-filter-bar">
        <label className="field" style={INLINE_FIELD_STYLE}>
          <span className="field__label">{label('time')}</span>
          <select value={filters.range} onChange={(event) => update({ range: event.target.value })}>
            {Object.entries(RANGE_LABELS).map(([value, key]) => (
              <option key={value} value={value}>
                {label(key)}
              </option>
            ))}
          </select>
        </label>
        {filters.range === 'custom'
          ? (['from', 'to'] as const).map((key) => (
              <label key={key} className="field" style={INLINE_FIELD_STYLE}>
                <span className="field__label">{label(key)}</span>
                <input
                  type="date"
                  value={filters[key]}
                  min={key === 'to' ? filters.from : undefined}
                  max={key === 'from' ? filters.to || undefined : undefined}
                  onChange={(event) => update({ [key]: event.target.value })}
                />
              </label>
            ))
          : null}
        <button
          type="button"
          className={`btn btn--sm ${active.length ? 'btn--secondary' : 'btn--ghost'}`}
          aria-expanded={open}
          aria-controls={panelId}
          onClick={() => setOpen((shown) => !shown)}
        >
          {label('button')}
          {active.length ? <bdi> {fmtNumber(active.length)}</bdi> : null}
        </button>
        {active.map((filter) => (
          <Button
            key={filter.key}
            size="sm"
            kind="ghost"
            iconName="x"
            label={<bdi>{filter.label}</bdi>}
            ariaLabel={fill(label('remove'), { filter: filter.label })}
            onClick={() => update(filter.clear)}
          />
        ))}
        {active.length > 1 ? (
          <Button
            size="sm"
            kind="ghost"
            label={label('clearAll')}
            onClick={() => update(Object.assign({}, ...active.map((filter) => filter.clear)))}
          />
        ) : null}
        <div className="view-bar__spacer" />
        <span role="status">
          {checked ? (
            <Chip
              size="xs"
              kind={checked.intact ? 'good' : 'danger'}
              label={
                checked.intact
                  ? fill(text('intact'), { count: fmtNumber(checked.checked) })
                  : fill(text('broken'), { number: fmtNumber(checked.first_problem_seq ?? 0) })
              }
            />
          ) : null}
        </span>
        <Button
          size="sm"
          kind="ghost"
          iconName="shield"
          label={text(busy === 'check' ? 'checking' : 'check')}
          disabled={busy !== null}
          onClick={() => void onCheck()}
        />
        <label className="field" style={INLINE_FIELD_STYLE}>
          <span className="field__label">{text('format')}</span>
          <select
            value={exportFormat}
            onChange={(event) => setExportFormat(event.target.value as AuditExportFormat)}
            disabled={busy !== null}
          >
            <option value="csv">{text('csv')}</option>
            <option value="jsonl">{text('jsonl')}</option>
          </select>
        </label>
        <Button
          size="sm"
          kind="primary"
          iconName="download"
          label={text(busy === 'export' ? 'exporting' : 'export')}
          disabled={busy !== null || rows.length === 0}
          onClick={() => void onExport()}
        />
      </div>
      {open ? (
        <div
          id={panelId}
          role="group"
          aria-label={label('button')}
          className="view-bar"
          style={{ alignItems: 'flex-end' }}
        >
          {choices.map((choice) => (
            <label key={choice.key} className="field" style={FIELD_STYLE}>
              <span className="field__label">{choice.label}</span>
              <select
                value={filters[choice.key]}
                onChange={(event) => update({ [choice.key]: event.target.value })}
              >
                <option value="">{label('any')}</option>
                {choice.options.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </label>
          ))}
        </div>
      ) : null}

      {events.isError ? (
        <StateView
          kind="error"
          hint={t('insightsAudit.states.errorHint')}
          onRetry={() => void events.refetch()}
        />
      ) : events.isPending ? (
        <StateView kind="loading" hint={t('insightsAudit.states.loadingHint')} />
      ) : (
        <>
          <DataTable<ActivityRow>
            columns={columns}
            rows={rows}
            viewKey="audit_events"
            entityKind="audit_entry"
            serverSearch={{ value: typed, onChange: setTyped }}
            onRowClick={(row) =>
              drawer.open({
                title: t('insightsAudit.entry.title'),
                size: 'lg',
                body: <AuditEntry event={row} words={words} showOrganization={!organizationId} />,
              })
            }
            rowActions={rowActions}
            emptyText={text('empty')}
          />
          {events.hasNextPage ? (
            <div className="view-bar" style={{ justifyContent: 'center' }}>
              <Button
                size="sm"
                kind="ghost"
                label={text(events.isFetchingNextPage ? 'loadingMore' : 'loadMore')}
                disabled={events.isFetchingNextPage}
                onClick={() => void events.fetchNextPage()}
              />
            </div>
          ) : null}
        </>
      )}
      {drawer.node}
    </>
  );
}
