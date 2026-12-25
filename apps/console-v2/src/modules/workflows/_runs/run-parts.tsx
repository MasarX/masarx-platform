import { KPICard } from '@/components/KPICard';
import { lookupRow } from '@/lib/api';
import { fill, useI18n, useT } from '@/lib/i18n';
import { useFmtDuration } from '@/modules/workflows/_shared/format';

/** True for a run or step status that means the work failed. */
export function isFailedStatus(status: string): boolean {
  return (
    lookupRow('workflow_run_status', status)?.metadata?.is_failed === true ||
    lookupRow('workflow_step_status', status)?.tone === 'danger'
  );
}

interface RunFigures extends Record<string, unknown> {
  status: string;
  duration_ms?: number | null;
}

export function RunKpis({ runs, total }: { runs: RunFigures[]; total: number }) {
  const { t, fmtNumber } = useI18n();
  const fmtDuration = useFmtDuration();
  const text = (key: string) => t(`workflowRuns.kpi.${key}`);
  const finished = runs.filter(
    (run) => lookupRow('workflow_run_status', run.status)?.metadata?.allows_abort === false,
  );
  const succeeded = finished.filter(
    (run) => lookupRow('workflow_run_status', run.status)?.tone === 'good',
  ).length;
  const failed = runs.filter((run) => isFailedStatus(run.status)).length;
  const times = runs.flatMap((run) => (typeof run.duration_ms === 'number' ? [run.duration_ms] : []));
  return (
    <div className="kpi-strip" data-testid="workflow-run-kpis">
      <KPICard
        label={text('runs')}
        value={fmtNumber(runs.length)}
        delta={total > runs.length ? fill(text('latest'), { total: fmtNumber(total) }) : undefined}
      />
      <KPICard
        label={text('succeeded')}
        value={
          finished.length
            ? fmtNumber(succeeded / finished.length, { style: 'percent', maximumFractionDigits: 1 })
            : '—'
        }
        delta={finished.length ? text('ofFinished') : undefined}
      />
      <KPICard label={text('failed')} value={fmtNumber(failed)} tone={failed ? 'danger' : 'neutral'} />
      <KPICard
        label={text('average')}
        value={times.length ? fmtDuration(times.reduce((sum, ms) => sum + ms, 0) / times.length) : '—'}
      />
    </div>
  );
}

/** Says why the run failed, before the list of steps. */
export function RunFailure({ step, reason }: { step?: string; reason: string | null }) {
  const { t } = useI18n();
  return (
    <div className="wf-step-error" style={{ margin: '12px 14px' }}>
      <strong>
        {step ? fill(t('workflowRuns.failure.atStep'), { step }) : t('workflowRuns.failure.title')}
      </strong>
      <div style={{ overflowWrap: 'anywhere' }}>
        {reason ? <bdi>{reason}</bdi> : t('workflowRuns.failure.noReason')}
      </div>
    </div>
  );
}

/** Steps of the template that have no saved result in this run. */
export function StepsWithoutResult({
  steps,
  from,
}: {
  steps: Array<{ id: string; label: string }>;
  from: number;
}) {
  const { t, fmtNumber } = useI18n();
  if (!steps.length) return null;
  return (
    <ul style={{ listStyle: 'none', margin: 0, padding: 0 }}>
      {steps.map((step, i) => (
        <li
          key={step.id}
          style={{
            display: 'flex',
            alignItems: 'baseline',
            gap: '8px',
            padding: '6px',
            color: 'var(--ink-3)',
            fontSize: '12px',
          }}
        >
          <span style={{ width: '24px', textAlign: 'center' }}>{fmtNumber(from + i + 1)}</span>
          <span style={{ flex: 1, minWidth: 0 }}>{step.label}</span>
          <span>{t('workflowRuns.steps.noResult')}</span>
        </li>
      ))}
    </ul>
  );
}

export function useWorkflowRunsT() {
  const t = useT();
  return (key: string, fallback?: string) => t(`workflowRuns.${key}`, fallback);
}

export function normalizeWorkflowRunTriggerStatus(status: string): string {
  const value = status.trim().toLowerCase();
  return value === 'completed' ? 'succeeded' : value;
}
