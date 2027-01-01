import { useEffect, useRef } from 'react';
import { IncidentActions } from './incident-actions';
import { useCompleteResourceList } from '@/lib/queries';
import { useI18n } from '@/lib/i18n';
import { Chip, type ChipKind } from '@/components/Chip';
import { KPICard } from '@/components/KPICard';
import { DataTable, type DataTableColumn } from '@/components/DataTable';
import { StateView } from '@/components/StateView';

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

export function AlertOperations({
  alerts,
  selected,
  onSelect,
}: {
  alerts: Row[];
  selected?: string;
  onSelect: (id: string) => void;
}) {
  const { t, fmtDateTime, fmtNumber } = useI18n();
  const steps = useCompleteResourceList<Row>('alert_escalation_steps');
  const silences = useCompleteResourceList<Row>('alert_silences');
  const maintenance = useCompleteResourceList<Row>('alert_maintenance_windows');
  const escalation = useCompleteResourceList<Row>('alert_escalation_policies');
  const slo = useCompleteResourceList<Row>('alert_delivery_slo');
  const deadLetters = useCompleteResourceList<Row>('alert_delivery_dead_letter');
  const incidents = useCompleteResourceList<Row>('incident_aggregate');
  const queries = [steps, silences, maintenance, escalation, slo, deadLetters, incidents];
  const loading = queries.some((query) => query.isLoading);
  const failed = queries.find((query) => query.isError);
  const windows = [...asRows(silences.data), ...asRows(maintenance.data)].filter(
    (row) => !row.revoked_at && !row.cancelled_at,
  );
  const incidentRows = asRows(incidents.data);
  const incident = incidentRows.find((row) => row.id === selected);
  const deliveryRows = asRows(slo.data);
  const duration = (seconds: unknown) =>
    fmtNumber(Number(seconds) / 60, { style: 'unit', unit: 'minute', unitDisplay: 'short' });
  if (loading) return <StateView kind="loading" />;
  if (failed) return <StateView kind="error" onRetry={() => void failed.refetch()} />;

  const date = (row: Row, key: string) => (row[key] ? fmtDateTime(String(row[key])) : '—');
  const channel = (value: unknown) => t(`platformAlerts.codes.channel.${String(value)}`, String(value));
  const statusChip = (value: unknown) => (
    <Chip
      label={t(`platformAlerts.alertOperations.values.${String(value)}`, String(value ?? '—'))}
      kind={tone(String(value ?? ''))}
      size="xs"
    />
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
          row.matcher && Object.keys(row.matcher).length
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
    { key: 'title', label: t('platformAlerts.alertOperations.title'), sortable: true, filterable: true },
    {
      key: 'status',
      label: t('platformAlerts.alertOperations.status'),
      sortable: true,
      render: (v) => statusChip(v),
    },
    {
      key: 'postmortem_status',
      label: t('platformAlerts.alertOperations.postmortem'),
      render: (v) => statusChip(v),
    },
    {
      key: 'postmortem_due_at',
      label: t('platformAlerts.alertOperations.due'),
      render: (_v, row) => date(row, 'postmortem_due_at'),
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
      render: (v) => channel(v),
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
      <div className="kpi-strip">
        <KPICard
          label={t('platformAlerts.alertOperations.suppression')}
          value={fmtNumber(windows.length)}
          tone="warn"
        />
        <KPICard
          label={t('platformAlerts.alertOperations.incidents')}
          value={fmtNumber(
            incidentRows.filter((row) => !['resolved', 'closed'].includes(String(row.status))).length,
          )}
          tone="danger"
        />
        <KPICard
          label={t('platformAlerts.alertOperations.deadLetters')}
          value={fmtNumber(asRows(deadLetters.data).length)}
          tone="danger"
        />
        <KPICard
          label={t('platformAlerts.alertOperations.postmortems')}
          value={fmtNumber(incidentRows.filter((row) => row.postmortem_status).length)}
          tone="neutral"
        />
      </div>
      <section aria-labelledby="alert-operations-suppression" className="tool-section">
        <h2 id="alert-operations-suppression" className="section-eyebrow">
          {t('platformAlerts.alertOperations.suppression')}
        </h2>
        <DataTable
          rows={windows}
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
              key={String(row.organization_id) + String(row.channel)}
              label={channel(row.channel)}
              value={
                row.p95_latency_ms == null
                  ? '—'
                  : fmtNumber(Number(row.p95_latency_ms), { style: 'unit', unit: 'millisecond' })
              }
              delta={
                t('platformAlerts.alertOperations.failure') +
                ' ' +
                fmtNumber(Number(row.failure_rate_pct) / 100, { style: 'percent', maximumFractionDigits: 2 })
              }
              tone={Number(row.failed_count) ? 'warn' : 'good'}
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
          onRowClick={(row) => onSelect(String(row.id))}
          columns={incidentColumns}
          viewKey="incident_aggregate"
          entityKind="incident"
          allowSelection={false}
          emptyText={t('platformAlerts.alertOperations.noIncidents')}
        />
        {incident && <IncidentDetails key={String(incident.id)} incident={incident} alerts={alerts} />}
        {selected && !incident && !incidents.isFetching && (
          <StateView kind="error" onRetry={() => void incidents.refetch()} />
        )}
      </section>
      <section aria-labelledby="alert-operations-escalation" className="tool-section">
        <h2 id="alert-operations-escalation" className="section-eyebrow">
          {t('platformAlerts.alertOperations.escalation')}
        </h2>
        <div className="kvgrid">
          {asRows(escalation.data)
            .filter((row) => row.enabled)
            .map((row) => (
              <div className="kvgrid__row" key={String(row.id)}>
                <span className="kvgrid__key">{String(row.name)}</span>
                <span className="kvgrid__val">
                  <Chip
                    label={t(`platformAlerts.codes.severity.${String(row.severity)}`, String(row.severity))}
                    size="xs"
                  />{' '}
                  · {duration(row.repeat_after_seconds)}
                  {asRows(steps.data)
                    .filter(
                      (step) => step.policy_id === row.id && step.organization_id === row.organization_id,
                    )
                    .sort((a, b) => Number(a.step_order) - Number(b.step_order))
                    .map((step) => (
                      <span key={String(step.id)}>
                        {' '}
                        · {channel(step.channel)} ({duration(step.after_seconds)})
                      </span>
                    ))}
                </span>
              </div>
            ))}
        </div>
      </section>
    </div>
  );
}

function IncidentDetails({ incident, alerts }: { incident: Row; alerts: Row[] }) {
  const { t, fmtDateTime } = useI18n();
  const heading = useRef<HTMLHeadingElement>(null);
  const text = (key: string) => t('platformAlerts.alertOperations.' + key);
  const opts = { filter: { incident_id: incident.id } };
  const timeline = useCompleteResourceList<Row>('incident_timeline', opts);
  const links = useCompleteResourceList<Row>('alert_incident_links', opts);
  const postmortems = useCompleteResourceList<Row>('postmortems', opts);
  const queries = [timeline, links, postmortems];
  const ready = queries.every((query) => query.isSuccess);
  useEffect(() => {
    if (ready) heading.current?.focus();
  }, [ready]);
  const failed = queries.find((query) => query.isError);
  if (failed) return <StateView kind="error" onRetry={() => void failed.refetch()} />;
  if (queries.some((query) => query.isLoading)) return <StateView kind="loading" />;
  const belongs = (row: Row) =>
    row.incident_id === incident.id && row.organization_id === incident.organization_id;
  const report = asRows(postmortems.data).find(belongs);
  const linked = asRows(links.data).filter(belongs);
  const ids = new Set(linked.map((row) => row.ops_alert_id));
  const available = alerts.filter(
    (row) => row.organization_id === incident.organization_id && !ids.has(row.id),
  );
  const events = new Map([
    ['note', text('workflow.added')],
    ['link', text('workflow.linked')],
    ...['open', 'investigating', 'mitigated', 'resolved', 'draft', 'published'].map(
      (status): [string, string] => [status, text('values.' + status)],
    ),
  ]);
  return (
    <section aria-labelledby="incident-heading" className="tool-section" style={{ overflowWrap: 'anywhere' }}>
      <h3 id="incident-heading" ref={heading} tabIndex={-1}>
        <bdi>{String(incident.incident_key)}</bdi> · <bdi>{String(incident.title)}</bdi>
      </h3>
      <h4>{text('timeline')}</h4>
      <ol aria-live="polite">
        {asRows(timeline.data)
          .filter(belongs)
          .sort((a, b) => String(a.occurred_at).localeCompare(String(b.occurred_at)))
          .map((event) => (
            <li key={String(event.id)}>
              <bdi>{fmtDateTime(String(event.occurred_at))}</bdi>{' '}
              <strong>{events.get(String(event.event_type))}</strong> · <bdi>{String(event.summary)}</bdi>
            </li>
          ))}
      </ol>
      <h4>{text('linkedAlerts')}</h4>
      {linked.map((link) => (
        <div key={String(link.id)}>
          {[link.ops_alert_id, link.alert_trigger_id].filter(Boolean).map((id) => (
            <bdi key={String(id)}>{String(id)} </bdi>
          ))}
        </div>
      ))}
      {(report || incident.status === 'resolved') && <h4>{text('postmortem')}</h4>}
      {report && (
        <dl className="kvgrid" aria-live="polite">
          {[
            ['summary', report.summary],
            ['cause', report.root_cause],
            ['action', Array.isArray(report.corrective_actions) && report.corrective_actions.join(' · ')],
          ].map(([key, value]) =>
            value ? (
              <div className="kvgrid__row" key={String(key)}>
                <dt className="kvgrid__key">{text('workflow.' + key)}</dt>
                <dd className="kvgrid__val" style={{ margin: 0, whiteSpace: 'pre-wrap' }}>
                  <bdi>{String(value)}</bdi>
                </dd>
              </div>
            ) : null,
          )}
        </dl>
      )}
      <IncidentActions incident={incident} alerts={available} report={report} />
    </section>
  );
}
