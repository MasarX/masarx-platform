// _trace-view.tsx: one activity, as a timeline, its events and its workflow runs.
import { useState, type CSSProperties, type ReactNode } from 'react';
import { useNavigate } from '@tanstack/react-router';
import { Button } from '@/components/Button';
import { Chip, type ChipKind } from '@/components/Chip';
import { useDrawer } from '@/hooks/useOverlay';
import { lookupRow } from '@/lib/api';
import { fill, fillNodes, useI18n } from '@/lib/i18n';
import { prettyOperatorJson } from '@/lib/operator-redaction';
import type { UiTrace, UiTraceDomainEvent, UiTraceWorkflowRun } from '@/types/domain';
import { NamedCode } from './_cells';
import { isFailedEvent } from './_event-status';
import { resourceName, sourceName, statusName, stepName } from './_names';
import { InsightsTabs } from './_tabs';
import { buildTimeline, type TimelineRow } from './_trace-timeline';

const LIST_STYLE: CSSProperties = { listStyle: 'none', margin: 0, padding: 0 };
// The columns wrap onto a new line when the pane is narrow, such as on a phone.
const ROW_STYLE: CSSProperties = {
  display: 'flex',
  flexWrap: 'wrap',
  gap: '6px 12px',
  alignItems: 'center',
  width: '100%',
  textAlign: 'start',
};
const FAILED_STYLE: CSSProperties = {
  marginTop: '10px',
  padding: '8px 10px',
  borderRadius: '4px',
  background: 'var(--danger-soft)',
  color: 'var(--danger-ink)',
};
const NAME_STYLE: CSSProperties = {
  flex: '2 1 180px',
  minWidth: 0,
  fontSize: '12.5px',
  overflowWrap: 'anywhere',
};
const SIDE_STYLE: CSSProperties = { fontSize: '11px', color: 'var(--ink-3)' };
const TRACK_STYLE: CSSProperties = {
  position: 'relative',
  flex: '1 1 90px',
  height: '10px',
  background: 'var(--paper-3)',
  borderRadius: '3px',
};
const DATA_STYLE: CSSProperties = {
  background: 'var(--paper-3)',
  padding: '10px',
  borderRadius: '4px',
  fontSize: '11px',
  margin: '6px 0 0',
  overflow: 'auto',
};

function tone(category: string, value: unknown): ChipKind {
  return (lookupRow(category, String(value ?? ''))?.tone as ChipKind | undefined) ?? 'neutral';
}

function timelineFailed(row: TimelineRow): boolean {
  return isFailedEvent({ status: row.ev.status });
}

function runFailed(run: UiTraceWorkflowRun): boolean {
  return run.status === 'failed' || run.status === 'timeout';
}

interface Detail {
  line: string;
  value: ReactNode;
}

function StepDetails({ lines, data }: { lines: Detail[]; data?: Record<string, unknown> | null }) {
  const { t, tCount } = useI18n();
  const count = Object.keys(data ?? {}).length;
  const label = t('insightsTraces.eventDrawerBody.additionalDetails');
  return (
    <div data-testid="traces-event-drawer" style={{ textAlign: 'start' }}>
      <h3 className="eyebrow">{t('insightsTraces.eventDrawerBody.activityEvent')}</h3>
      <div style={{ display: 'grid', gap: '6px', fontSize: '12px', overflowWrap: 'anywhere' }}>
        {lines.map(({ line, value }) => (
          <div key={line}>
            {fillNodes(t(`insightsTraces.eventDrawerBody.${line}`), {
              value: value ? <bdi>{value}</bdi> : t('insightsTraces.eventDrawerBody.notAvailable'),
            })}
          </div>
        ))}
      </div>
      {count > 0 ? (
        <>
          <h3 className="eyebrow" style={{ marginTop: '12px' }}>
            {label}
          </h3>
          <p className="state__hint">
            {tCount('insightsTraces.eventDrawerBody.additionalDetailsCount', count)}
          </p>
          {/* A scrolling block needs keyboard focus. */}
          <pre className="mono" dir="ltr" tabIndex={0} aria-label={label} style={DATA_STYLE}>
            {prettyOperatorJson(data)}
          </pre>
        </>
      ) : null}
    </div>
  );
}

export function TraceView({ trace }: { trace: UiTrace }) {
  const { t, locale, fmtNumber, fmtDateTime } = useI18n();
  const navigate = useNavigate();
  const drawer = useDrawer();
  const { rows, totalMs } = buildTimeline(trace.observability_events);
  const events = trace.domain_events;
  const runs = trace.workflow_runs;
  const firstTab = rows.length > 0 ? 'timeline' : events.length > 0 ? 'events' : 'workflows';
  const [chosenTab, setChosenTab] = useState<string | null>(null);
  const tab = chosenTab ?? firstTab;

  const failedSteps = [
    ...rows.filter(timelineFailed).map((row) => stepName(row.ev.event_type, t, locale)),
    ...events.filter(isFailedEvent).map((event) => stepName(event.event_type, t, locale)),
    ...(runs.some(runFailed) ? [t('insightsTraces.view.workflowRun')] : []),
  ];
  const mainCode = events[0]?.event_type ?? rows[0]?.ev.event_type;

  const duration = (ms: number) =>
    fill(t('insightsTraces.observabilityRow.durationMs'), { ms: fmtNumber(ms) });

  const openDetails = (code: unknown, lines: Detail[], data?: Record<string, unknown> | null) =>
    drawer.open({
      title: fill(t('insightsTraces.tracesModule.eventEventType'), {
        event_type: stepName(code, t, locale),
      }),
      size: 'md',
      body: <StepDetails lines={lines} data={data} />,
    });

  const openTimelineRow = ({ ev, durMs }: TimelineRow) =>
    openDetails(
      ev.event_type,
      [
        { line: 'event', value: ev.event_type },
        { line: 'source', value: sourceName(ev.event_source, t, locale) },
        { line: 'resource', value: resourceName(ev.resource_type, t, locale) },
        { line: 'item', value: ev.resource_id },
        { line: 'status', value: ev.status ? statusName(ev.status, t, locale) : null },
        { line: 'eventTime', value: fmtDateTime(ev.event_time) },
        { line: 'duration', value: durMs > 0 ? duration(durMs) : null },
      ],
      ev.metadata,
    );

  const openEvent = (event: UiTraceDomainEvent) =>
    openDetails(
      event.event_type,
      [
        { line: 'event', value: event.event_type },
        { line: 'resource', value: resourceName(event.resource_type, t, locale) },
        { line: 'item', value: event.resource_id },
        { line: 'eventTime', value: fmtDateTime(event.created_at) },
      ],
      event.payload,
    );

  const timeline = rows.map((row) => {
    const { ev, startMs, durMs } = row;
    const barVar =
      (lookupRow('trace_event_status', ev.status)?.metadata as { bar_var?: string } | undefined)?.bar_var ??
      'var(--accent)';
    // At least 1% wide, so a step with no duration stays visible.
    const width = totalMs > 0 ? Math.max((durMs / totalMs) * 100, 1) : 0;
    const start = totalMs > 0 ? Math.min((startMs / totalMs) * 100, 100 - width) : 0;
    return (
      <li key={ev.event_id}>
        <button
          type="button"
          className={`run-row${timelineFailed(row) ? ' is-risk' : ''}`}
          style={ROW_STYLE}
          data-event-id={ev.event_id}
          data-event-source={ev.event_source}
          onClick={() => openTimelineRow(row)}
        >
          <span style={NAME_STYLE}>
            <NamedCode name={stepName(ev.event_type, t, locale)} code={ev.event_type} />
          </span>
          <span style={{ flex: '0 1 auto', display: 'flex', gap: '6px' }}>
            <Chip
              label={sourceName(ev.event_source, t, locale)}
              kind={tone('trace_event_source', ev.event_source)}
              size="xs"
            />
            {ev.status ? (
              <Chip
                label={statusName(ev.status, t, locale)}
                kind={tone('trace_event_status', ev.status)}
                size="xs"
              />
            ) : null}
          </span>
          <span style={TRACK_STYLE} aria-hidden>
            <span
              style={{
                position: 'absolute',
                insetInlineStart: `${start}%`,
                width: `${width}%`,
                top: 0,
                bottom: 0,
                background: barVar,
                borderRadius: '3px',
              }}
            />
          </span>
          <bdi className="mono" style={{ ...SIDE_STYLE, minWidth: '56px', textAlign: 'end' }}>
            {durMs > 0 ? duration(durMs) : '—'}
          </bdi>
        </button>
      </li>
    );
  });

  const eventRows = events.map((event) => (
    <li key={event.id} data-testid="traces-domain-event-card">
      <button
        type="button"
        className={`run-row${isFailedEvent(event) ? ' is-risk' : ''}`}
        style={ROW_STYLE}
        onClick={() => openEvent(event)}
      >
        <span style={NAME_STYLE}>
          <NamedCode name={stepName(event.event_type, t, locale)} code={event.event_type} />
        </span>
        <span style={{ ...SIDE_STYLE, flex: '1 1 120px', minWidth: 0, overflowWrap: 'anywhere' }}>
          {resourceName(event.resource_type, t, locale)}
          {event.resource_id ? (
            <>
              {' · '}
              <bdi className="mono">{event.resource_id}</bdi>
            </>
          ) : null}
        </span>
        <bdi style={SIDE_STYLE}>{fmtDateTime(event.created_at)}</bdi>
      </button>
    </li>
  ));

  const runRows = runs.map((run) => (
    <li
      key={run.id}
      className={`run-row${runFailed(run) ? ' is-risk' : ''}`}
      style={{ ...ROW_STYLE, cursor: 'default' }}
      data-testid="traces-workflow-run-card"
    >
      <Chip
        label={statusName(run.status, t, locale)}
        kind={tone('workflow_run_status', run.status)}
        size="xs"
      />
      <span style={NAME_STYLE}>
        <bdi className="mono">{run.id}</bdi>
        <span style={{ ...SIDE_STYLE, display: 'block' }}>
          {fillNodes(t('insightsTraces.workflowRunCard.workflowTemplate'), {
            value: run.workflow_template_id ? (
              <bdi>{run.workflow_template_id}</bdi>
            ) : (
              t('insightsTraces.workflowRunCard.notAvailable')
            ),
          })}
        </span>
      </span>
      <span style={SIDE_STYLE}>
        {fillNodes(t(`insightsTraces.view.${run.completed_at ? 'finished' : 'started'}`), {
          time: <bdi>{fmtDateTime(run.completed_at ?? run.created_at)}</bdi>,
        })}
      </span>
      <Button
        label={t('insightsTraces.view.openRun')}
        kind="ghost"
        size="sm"
        onClick={() => void navigate({ to: '/workflows/runs', search: { focus: run.id } as never })}
      />
    </li>
  ));

  const panels: Record<string, { label: string; testId: string; rows: ReactNode[] }> = {
    timeline: {
      label: t('insightsTraces.view.timeline'),
      testId: 'traces-observability-section',
      rows: timeline,
    },
    events: {
      label: t('insightsTraces.view.events'),
      testId: 'traces-domain-events-section',
      rows: eventRows,
    },
    workflows: {
      label: t('insightsTraces.view.workflowRuns'),
      testId: 'traces-workflow-runs-section',
      rows: runRows,
    },
  };
  const panel = panels[tab]!;

  return (
    <>
      <div style={{ padding: '14px', overflowWrap: 'anywhere' }}>
        <h2 style={{ margin: 0, fontSize: '15px' }}>{stepName(mainCode, t, locale)}</h2>
        <p className="state__hint" style={{ margin: '4px 0 0', textAlign: 'start' }}>
          {fillNodes(t('insightsTraces.tracesModule.activityReferenceValue'), {
            value: <bdi className="mono">{trace.correlation_id}</bdi>,
          })}
          {totalMs > 0
            ? fill(t('insightsTraces.tracesModule.totalValueMs'), { value: fmtNumber(totalMs) })
            : null}
        </p>
        {failedSteps.length > 0 ? (
          <div style={FAILED_STYLE}>
            {fill(t('insightsTraces.view.failedAt'), {
              steps: [...new Set(failedSteps)].join(locale === 'ar' ? '، ' : ', '),
            })}
          </div>
        ) : null}
      </div>
      <InsightsTabs
        label={t('insightsTraces.view.tabs')}
        value={tab}
        onChange={setChosenTab}
        tabs={Object.entries(panels).map(([key, value]) => ({
          key,
          label: value.label,
          count: value.rows.length,
        }))}
      >
        <section data-testid={panel.testId}>
          {panel.rows.length > 0 ? (
            <ul style={LIST_STYLE}>{panel.rows}</ul>
          ) : (
            <p className="state__hint" style={{ padding: '14px' }}>
              {t('insightsTraces.view.nothingHere')}
            </p>
          )}
        </section>
      </InsightsTabs>
      {drawer.node}
    </>
  );
}
