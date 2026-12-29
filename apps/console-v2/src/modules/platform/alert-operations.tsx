import { useMemo } from 'react';
import { CAP } from '@/lib/capabilities';
import { useCapability } from '@/lib/identity';
import { useResourceList } from '@/lib/queries';
import { useI18n } from '@/lib/i18n';
import { PageHeader } from '@/components/PageHeader';
import { Chip, type ChipKind } from '@/components/Chip';
import { KPICard } from '@/components/KPICard';
import { DataTable, type DataTableColumn } from '@/components/DataTable';
import { StateView } from '@/components/StateView';
import { ToolFacts } from './tool-tabs';

type Row = Record<string, unknown>;
const asRows = (data: { rows?: Row[] } | undefined): Row[] => data?.rows ?? [];
const tone = (status: string): ChipKind =>
  status === 'published' || status === 'delivered' || status === 'resolved'
    ? 'good'
    : status === 'dead_letter' || status === 'failed'
      ? 'danger'
      : status === 'open' || status === 'investigating'
        ? 'warn'
        : 'neutral';

export function AlertOperations() {
  const { t, fmtDateTime, fmtNumber } = useI18n();
  const canRead = useCapability(CAP.ALERTS_READ);
  const silences = useResourceList<Row>('alert_silences');
  const maintenance = useResourceList<Row>('alert_maintenance_windows');
  const escalation = useResourceList<Row>('alert_escalation_policies');
  const slo = useResourceList<Row>('alert_delivery_slo');
  const deadLetters = useResourceList<Row>('alert_delivery_dead_letter');
  const incidents = useResourceList<Row>('incident_aggregate');
  const timeline = useResourceList<Row>('incident_timeline');
  const links = useResourceList<Row>('alert_incident_links');
  const postmortems = useResourceList<Row>('postmortems');
  const queries = [
    silences,
    maintenance,
    escalation,
    slo,
    deadLetters,
    incidents,
    timeline,
    links,
    postmortems,
  ];
  const loading = queries.some((query) => query.isLoading);
  const failed = queries.find((query) => query.isError);
  const activeSuppression = useMemo(
    () => [...asRows(silences.data), ...asRows(maintenance.data)],
    [silences.data, maintenance.data],
  );
  const incidentRows = asRows(incidents.data);
  const deliveryRows = asRows(slo.data);

  if (!canRead) return <StateView kind="denied" title={t('platformAlerts.alertOperations.readDenied')} />;
  if (loading) return <StateView kind="loading" />;
  if (failed) return <StateView kind="error" onRetry={() => void failed.refetch()} />;

  const date = (row: Row, key: string) => (row[key] ? fmtDateTime(String(row[key])) : '—');
  const labelValue = (value: unknown) => {
    const key = String(value ?? '—');
    return t(`platformAlerts.alertOperations.values.${key}`, key);
  };
  const statusChip = (value: unknown) => (
    <Chip label={labelValue(value)} kind={tone(String(value ?? ''))} size="xs" />
  );
  const suppressionColumns: Array<DataTableColumn<Row>> = [
    { key: 'reason', label: t('platformAlerts.alertOperations.reason'), sortable: true, filterable: true },
    {
      key: 'starts_at',
      label: t('platformAlerts.alertOperations.starts'),
      sortable: true,
      render: (_v, row) => date(row, 'starts_at'),
    },
    {
      key: 'ends_at',
      label: t('platformAlerts.alertOperations.ends'),
      sortable: true,
      render: (_v, row) => date(row, 'ends_at'),
    },
    {
      key: 'type',
      label: t('platformAlerts.alertOperations.scope'),
      render: (_v, row) =>
        statusChip(
          row.matcher
            ? t('platformAlerts.alertOperations.matcher')
            : t('platformAlerts.alertOperations.global'),
        ),
    },
  ];
  const incidentColumns: Array<DataTableColumn<Row>> = [
    {
      key: 'incident_key',
      label: t('platformAlerts.alertOperations.incident'),
      sortable: true,
      filterable: true,
    },
    { key: 'title', label: t('platformAlerts.alertOperations.title2'), sortable: true, filterable: true },
    {
      key: 'status',
      label: t('platformAlerts.alertOperations.status'),
      sortable: true,
      render: (v) => statusChip(v),
    },
    { key: 'timeline_event_count', label: t('platformAlerts.alertOperations.timeline'), sortable: true },
    { key: 'linked_alert_count', label: t('platformAlerts.alertOperations.linkedAlerts'), sortable: true },
  ];
  const deadLetterColumns: Array<DataTableColumn<Row>> = [
    {
      key: 'channel',
      label: t('platformAlerts.alertOperations.channel'),
      sortable: true,
      filterable: true,
      render: (v) => labelValue(v),
    },
    { key: 'error_code', label: t('platformAlerts.alertOperations.error'), sortable: true, filterable: true },
    { key: 'attempt_count', label: t('platformAlerts.alertOperations.attempts'), sortable: true },
    {
      key: 'created_at',
      label: t('platformAlerts.alertOperations.when'),
      sortable: true,
      render: (_v, row) => date(row, 'created_at'),
    },
  ];

  return (
    <div className="page" data-testid="alert-operations">
      <PageHeader
        eyebrow={t('platformAlerts.alertOperations.eyebrow')}
        titleAccent={t('platformAlerts.alertOperations.title')}
        titlePlain={t('platformAlerts.alertOperations.titlePlain')}
      />
      <div className="kpi-strip">
        <KPICard
          label={t('platformAlerts.alertOperations.suppressed')}
          value={fmtNumber(activeSuppression.length)}
          tone="warn"
        />
        <KPICard
          label={t('platformAlerts.alertOperations.incidents')}
          value={fmtNumber(incidentRows.length)}
          tone="danger"
        />
        <KPICard
          label={t('platformAlerts.alertOperations.deadLetters')}
          value={fmtNumber(asRows(deadLetters.data).length)}
          tone="danger"
        />
        <KPICard
          label={t('platformAlerts.alertOperations.postmortems')}
          value={fmtNumber(asRows(postmortems.data).length)}
          tone="neutral"
        />
      </div>
      <section aria-labelledby="alert-operations-suppression" className="tool-section">
        <h2 id="alert-operations-suppression" className="section-eyebrow">
          {t('platformAlerts.alertOperations.suppression')}
        </h2>
        <p className="state__hint">{t('platformAlerts.alertOperations.suppressionHint')}</p>
        <DataTable
          rows={activeSuppression}
          columns={suppressionColumns}
          viewKey="alert_suppression"
          entityKind="alert_suppression"
          allowSelection={false}
        />
      </section>
      <section aria-labelledby="alert-operations-delivery" className="tool-section">
        <h2 id="alert-operations-delivery" className="section-eyebrow">
          {t('platformAlerts.alertOperations.delivery')}
        </h2>
        <div className="kpi-strip">
          {deliveryRows.map((row) => (
            <KPICard
              key={String(row.channel)}
              label={labelValue(row.channel)}
              value={`${row.p95_latency_ms ?? '—'} ms`}
              delta={`${row.failure_rate_pct ?? 0}%`}
              tone={Number(row.failure_rate_pct ?? 0) > 1 ? 'danger' : 'good'}
            />
          ))}
        </div>
        <DataTable
          rows={asRows(deadLetters.data)}
          columns={deadLetterColumns}
          viewKey="alert_delivery_dead_letter"
          entityKind="alert_delivery_dead_letter"
          allowSelection={false}
          emptyText={t('platformAlerts.alertOperations.noDeadLetters')}
        />
      </section>
      <section aria-labelledby="alert-operations-incidents" className="tool-section">
        <h2 id="alert-operations-incidents" className="section-eyebrow">
          {t('platformAlerts.alertOperations.incidentAggregate')}
        </h2>
        <DataTable
          rows={incidentRows}
          columns={incidentColumns}
          viewKey="incident_aggregate"
          entityKind="incident"
          allowSelection={false}
          emptyText={t('platformAlerts.alertOperations.noIncidents')}
        />
        {incidentRows[0] ? (
          <ToolFacts
            rows={[
              [
                t('platformAlerts.alertOperations.timeline'),
                `${String(incidentRows[0].timeline_event_count ?? 0)} · ${asRows(timeline.data).length}`,
              ],
              [
                t('platformAlerts.alertOperations.linkedAlerts'),
                `${String(incidentRows[0].linked_alert_count ?? 0)} · ${asRows(links.data).length}`,
              ],
              [t('platformAlerts.alertOperations.postmortem'), statusChip(incidentRows[0].postmortem_status)],
            ]}
          />
        ) : null}
      </section>
      <section aria-labelledby="alert-operations-escalation" className="tool-section">
        <h2 id="alert-operations-escalation" className="section-eyebrow">
          {t('platformAlerts.alertOperations.escalation')}
        </h2>
        <div className="kvgrid">
          {asRows(escalation.data).map((row) => (
            <div className="kvgrid__row" key={String(row.id)}>
              <span className="kvgrid__key">{String(row.name)}</span>
              <span className="kvgrid__val">
                {statusChip(row.severity)} ·{' '}
                {row.repeat_after_seconds
                  ? `${Number(row.repeat_after_seconds) / 60} ${t('platformAlerts.alertOperations.minutes')}`
                  : '—'}
              </span>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
