import { type ReactNode } from 'react';
import { Button } from '@/components/Button';
import { Chip } from '@/components/Chip';
import type { ChipKind } from '@/components/Chip';
import { StateView } from '@/components/StateView';
import type { UseDrawerHandle } from '@/hooks/useOverlay';
import { lookupRow } from '@/lib/api';
import { useT, type Translate } from '@/lib/i18n';

export interface WorkflowRunContextRecord {
  id: string;
  status?: string | null;
  workflow_status?: string | null;
  correlation_id?: string | null;
  template_id?: string | null;
  template_name?: string | null;
  workflow_template_key?: string | null;
}

export interface WorkflowRunDomainEvent {
  id: string;
  event_type?: string | null;
  resource_type?: string | null;
  resource_id?: string | null;
  workflow_run_id?: string | null;
  correlation_id?: string | null;
}

export interface WorkflowRunContextRow {
  label: string;
  value: ReactNode;
}

export interface OpenWorkflowRunContextDrawerOptions {
  workflowRunId: string;
  run?: WorkflowRunContextRecord | null;
  events?: WorkflowRunDomainEvent[];
  contextRows?: WorkflowRunContextRow[];
  deepLink?: string;
  onOpenTrace?: (() => void) | null;
  onOpenWorkflowModule?: (() => void) | null;
}

function canonicalChip(t: Translate, category: string, value: unknown): ReactNode {
  const normalized = String(value ?? '').trim();
  if (!normalized) return t('workflowRuns.contextDrawer.waitingForSavedResult');
  const row = lookupRow(category, normalized);
  const tone = row?.tone as ChipKind | undefined;
  return tone && row?.label
    ? <Chip label={row.label} kind={tone} size="xs" />
    : <Chip label={t('workflowRuns.contextDrawer.needsReview')} kind="danger" size="xs" />;
}

function workflowTemplateLabel(
  run: WorkflowRunContextRecord | null | undefined,
  t: Translate,
): ReactNode {
  if (run?.template_name) return <bdi>{run.template_name}</bdi>;
  if (run?.workflow_template_key) {
    return <bdi>{run.workflow_template_key.replace(/[_-]+/g, ' ')}</bdi>;
  }
  return t('workflowRuns.contextDrawer.waitingForSavedResult');
}

function workflowStatus(run: WorkflowRunContextRecord | null | undefined): string | null {
  return run?.status ?? run?.workflow_status ?? null;
}

export function WorkflowRunContextPanel({
  workflowRunId,
  run,
  events = [],
  contextRows = [],
}: OpenWorkflowRunContextDrawerOptions) {
  const t = useT();
  const contextTitle = t('workflowRuns.contextDrawer.title');

  return (
    <div className="rail-body" style={{ paddingBottom: 0, textAlign: 'start' }}>
      <h4 className="eyebrow">{contextTitle}</h4>
      <div className="kvgrid" aria-label={contextTitle}>
        <div className="kvgrid__row">
          <span className="kvgrid__key mono">{t('workflowRuns.runsModule.run')}</span>
          <span className="kvgrid__val mono">
            <bdi>{workflowRunId}</bdi>
          </span>
        </div>
        <div className="kvgrid__row">
          <span className="kvgrid__key mono">{t('workflowRuns.runsModule.status')}</span>
          <span className="kvgrid__val mono">
            {canonicalChip(t, 'workflow_run_status', workflowStatus(run))}
          </span>
        </div>
        <div className="kvgrid__row">
          <span className="kvgrid__key mono">{t('workflowRuns.runsModule.template')}</span>
          <span className="kvgrid__val mono">{workflowTemplateLabel(run, t)}</span>
        </div>
        <div className="kvgrid__row">
          <span className="kvgrid__key mono">{t('workflowRuns.runsModule.requestTrail')}</span>
          <span className="kvgrid__val mono">
            {run?.correlation_id
              ? t('workflowRuns.contextDrawer.recorded')
              : t('workflowRuns.contextDrawer.awaitingSavedData')}
          </span>
        </div>
        {contextRows.map((item) => (
          <div key={item.label} className="kvgrid__row">
            <span className="kvgrid__key mono">{item.label}</span>
            <span className="kvgrid__val mono">{item.value}</span>
          </div>
        ))}
      </div>
      <div className="card" style={{ background: 'var(--paper-2)', marginTop: '12px' }}>
        <h4 className="eyebrow" style={{ marginBottom: '8px' }}>
          {t('workflowRuns.contextDrawer.relatedActivity')}
        </h4>
        {events.length ? (
          <div style={{ display: 'grid', gap: '8px' }}>
            {events.map((event) => (
              <div
                key={event.id}
                className="kvgrid__row"
                style={{ border: '1px solid var(--line)', borderRadius: 8, padding: '8px' }}
              >
                <span className="kvgrid__key mono">
                  {event.event_type ? (
                    <bdi>{event.event_type}</bdi>
                  ) : (
                    t('workflowRuns.contextDrawer.activityRecorded')
                  )}
                </span>
                <span className="kvgrid__val mono">
                  {t('workflowRuns.contextDrawer.relatedRecordRecorded')}
                </span>
              </div>
            ))}
          </div>
        ) : (
          <StateView
            kind="empty"
            title={t('workflowRuns.contextDrawer.noRelatedActivityTitle')}
            hint={t('workflowRuns.contextDrawer.noRelatedActivityHint')}
          />
        )}
      </div>
    </div>
  );
}

function WorkflowRunContextTitle() {
  const t = useT();
  return <>{t('workflowRuns.runsModule.workflowRun')}</>;
}

function WorkflowRunContextFooter({
  onOpenTrace,
  onOpenWorkflowModule,
}: Pick<OpenWorkflowRunContextDrawerOptions, 'onOpenTrace' | 'onOpenWorkflowModule'>) {
  const t = useT();
  return (
    <div style={{ display: 'flex', gap: '8px', width: '100%' }}>
      {onOpenTrace ? (
        <Button
          label={t('workflowRuns.contextDrawer.openActivityHistory')}
          iconName="trace_tree"
          kind="ghost"
          onClick={onOpenTrace}
        />
      ) : null}
      <div style={{ flex: 1 }} />
      {onOpenWorkflowModule ? (
        <Button
          label={t('workflowRuns.contextDrawer.openWorkflowModule')}
          iconName="external_link"
          kind="ghost"
          onClick={onOpenWorkflowModule}
        />
      ) : null}
    </div>
  );
}

export function openWorkflowRunContextDrawer(
  drawer: Pick<UseDrawerHandle, 'open'>,
  options: OpenWorkflowRunContextDrawerOptions,
): void {
  drawer.open({
    title: <WorkflowRunContextTitle />,
    size: 'md',
    deepLink: options.deepLink,
    body: <WorkflowRunContextPanel {...options} />,
    footer:
      options.onOpenTrace || options.onOpenWorkflowModule ? (
        <WorkflowRunContextFooter
          onOpenTrace={options.onOpenTrace}
          onOpenWorkflowModule={options.onOpenWorkflowModule}
        />
      ) : undefined,
  });
}
