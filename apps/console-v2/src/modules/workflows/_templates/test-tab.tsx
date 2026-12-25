// The Test tab of the step panel. It opens on demand, so templates.tsx loads it lazily.
import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Button } from '@/components/Button';
import { Chip, type ChipKind } from '@/components/Chip';
import { StateView } from '@/components/StateView';
import { pushToast } from '@/components/toastStore';
import * as api from '@/lib/api';
import { lookupRow } from '@/lib/api';
import { CAP } from '@/lib/capabilities';
import { fill, useI18n } from '@/lib/i18n';
import { refreshWorkflowRunReadModels, useStartWorkflowRun } from '@/lib/queries';
import { useWorkflowWord } from '../_shared/words';
import {
  compactReferenceText,
  displayWorkflowEventLabel,
  missingSetupLabel,
  useTemplatesT,
  type RecentEvent,
  type WorkflowCanvasLayout,
  type WorkflowTemplate,
  type WorkflowTemplateStep,
} from './shared';

interface TraceEntry {
  step: WorkflowTemplateStep;
  duration_ms: number;
  status: string;
}

export default function TestTab({
  template,
  events,
  layout,
}: {
  template: WorkflowTemplate;
  events: RecentEvent[];
  // Cycle E (Workflows P2 #8) — canonical test-trace bar dimensions.
  // `null` when the canonical row is missing; the trace bar renders at
  // zero width (no FE-fabricated `Math.min(160, ...) / 2` literal).
  layout: WorkflowCanvasLayout | null;
}) {
  const t = useTemplatesT();
  const word = useWorkflowWord();
  const { t: tRoot, fmtNumber, tCount } = useI18n();
  const queryClient = useQueryClient();
  const startWorkflowRun = useStartWorkflowRun();
  const matchedEvent = events.find((e) => e.matched_template === template.id);
  const initialPayload = JSON.stringify(matchedEvent?.payload || { example: true }, null, 2);
  const [payload, setPayload] = useState<string>(initialPayload);
  const [running, setRunning] = useState<boolean>(false);
  const [result, setResult] = useState<{
    duration_ms: number | null;
    runId: string;
    correlationId: string;
    finalStatus: 'completed' | 'failed' | 'paused';
    // null: the step read failed after the run succeeded (steps not loaded, never "no steps").
    trace: TraceEntry[] | null;
  } | null>(null);
  const [stepsReloading, setStepsReloading] = useState<boolean>(false);

  function buildTrace(steps: api.WorkflowRunStep[]): TraceEntry[] {
    const tplById = new Map<string, WorkflowTemplateStep>();
    (template.steps || []).forEach((s) => tplById.set(s.id, s));
    // W75 (Workflows Cycle F-R-15 P1) — canonical default step kind resolves
    // through `workflow_step_kind` row metadata flag (`is_default: true` /
    // `metadata.is_default: true`). Replaces literal `|| 'action'` fallback
    // so the trace synthesis stays SSOT-aligned with the W68 runs.tsx pattern
    // (AGENTS.md §2 ZERO HARDCODING + §6 row-driven config). Missing
    // canonical row → empty string surfaces a fail-loud `(missing)` chip
    // downstream via `lookupRow('workflow_step_kind', '')` returning null
    // (mirrors the no-fallback pattern at templates.tsx:283-297, 1329-1333).
    const defaultStepKind =
      (
        api.getLookups('workflow_step_kind') as
          Array<{ value: string; is_default?: boolean; metadata?: { is_default?: boolean } }> | undefined
      )?.find((r) => r.is_default === true || r.metadata?.is_default === true)?.value ?? '';
    return steps.map((s) => ({
      step: tplById.get(s.step_id) ?? {
        id: s.step_id,
        kind: (s.kind as string) || defaultStepKind,
        label: s.label ?? s.step_id,
      },
      duration_ms: s.duration_ms ?? 0,
      status: s.step_status ?? s.status ?? '',
    }));
  }

  async function reloadSteps(runId: string) {
    setStepsReloading(true);
    try {
      const { rows } = await api.ui_get_workflow_run_steps_v1(runId);
      setResult((prev) =>
        prev && prev.runId === runId
          ? {
              ...prev,
              trace: buildTrace(rows),
              duration_ms: prev.duration_ms ?? rows.reduce((acc, s) => acc + (s.duration_ms ?? 0), 0),
            }
          : prev,
      );
    } catch {
      // The steps area keeps its error state and Try again stays available.
    } finally {
      setStepsReloading(false);
    }
  }

  async function handleRun() {
    setRunning(true);
    setResult(null);
    let parsedPayload: unknown;
    try {
      parsedPayload = JSON.parse(payload);
    } catch (err) {
      pushToast(t('test.invalidJson'), 'danger');
      setRunning(false);
      return;
    }
    try {
      // Canonical entrypoint: start_workflow_run({ui:{dry_run, sample_payload}}) -> poll progress.
      const start = await startWorkflowRun.mutateAsync({
        template_id: template.id,
        ui: { dry_run: true, sample_payload: parsedPayload },
      });
      const progress = await api.progress_workflow_run(start.workflow_run_id);
      await refreshWorkflowRunReadModels(queryClient);
      const trace = progress.steps ? buildTrace(progress.steps) : null;
      setResult({
        duration_ms: progress.duration_ms,
        runId: start.workflow_run_id,
        correlationId: start.correlation_id,
        finalStatus: progress.workflow_status,
        trace,
      });
      // W61 (Workflows P1-2) — final-status toast tone resolves through
      // canonical `workflow_run_status.tone`. Replaces inline literal
      // `progress.workflow_status === 'failed' ? 'danger' : 'good'` compare.
      // Strict no-fallback: missing canonical row → `info` so the gap is
      // visible (no silent `good` mask). The cast narrows to the
      // ToastTone vocabulary; non-matching tones (`neutral`) collapse to
      // `info` for the toast surface.
      const finalToneRaw = lookupRow('workflow_run_status', progress.workflow_status)?.tone;
      const finalTone: 'good' | 'warn' | 'danger' | 'info' =
        finalToneRaw === 'good' ||
        finalToneRaw === 'warn' ||
        finalToneRaw === 'danger' ||
        finalToneRaw === 'info'
          ? finalToneRaw
          : 'info';
      // The lookup label, never the raw status token; a value with no setup row reads as missing setup.
      const statusLabel =
        word('workflow_run_status', progress.workflow_status) ?? t('canvas.runStatusMissing');
      const toastValues = { ref: compactReferenceText(start.workflow_run_id), status: statusLabel };
      pushToast(
        trace && progress.duration_ms !== null
          ? fill(t('test.runToast'), { ...toastValues, ms: fmtNumber(progress.duration_ms) })
          : fill(t('test.runToastDurationUnknown'), toastValues),
        finalTone,
      );
    } catch (err) {
      pushToast(t('test.startFailed'), 'danger');
    } finally {
      setRunning(false);
    }
  }

  return (
    <>
      <div className="wf-insp__section-eyebrow">{t('test.heading')}</div>
      <textarea
        dir="ltr"
        className="wf-code-block wf-code-block--editable"
        aria-label={t('test.payloadAria')}
        rows={8}
        value={payload}
        onChange={(e) => setPayload(e.target.value)}
      />
      <div className="wf-recent-bar">
        {events.slice(0, 4).map((evt) => (
          <button
            key={evt.id}
            type="button"
            className="wf-recent-bar__btn"
            title={fill(t('test.useAsInput'), { id: evt.id })}
            onClick={() => setPayload(JSON.stringify(evt.payload, null, 2))}
          >
            <span title={evt.event}>{displayWorkflowEventLabel(evt.event, word)}</span>
            <bdi className="mono">{compactReferenceText(evt.id)}</bdi>
          </button>
        ))}
      </div>
      <div style={{ padding: '0 14px 0' }}>
        {/* W39 closure (REAUDIT5B WORKFLOWS P1-CF) — Test-panel "Run" Button
            now carries `capability={CAP.WORKFLOWS_WRITE}` to match the canonical
            `start_workflow_run` + `progress_workflow_run` server-side
            assertion (canonical RPCs gate on `workflows.write`). The Test
            panel intentionally starts in preview mode (`ui.dry_run: true`)
            against the focused template; the capability gate fail-closes
            the FE Button to mirror server behavior. */}
        <Button
          label={running ? t('test.running') : t('test.run')}
          iconName="play"
          kind="primary"
          capability={CAP.WORKFLOWS_WRITE}
          onClick={handleRun}
          disabled={running}
        />
      </div>
      <div className="wf-test-result" role="status" aria-live="polite">
        {running ? (
          <div className="wf-test-running">
            <span className="wf-spinner" />
            <span>{t('test.starting')}</span>
          </div>
        ) : null}
        {result ? (
          <>
            <div className="wf-test-summary mono">
              {/* W61 (Workflows P1-2) — final-status glyph resolves through
                  canonical `workflow_run_status.metadata.glyph`. Replaces
                  inline literal `result.finalStatus === 'failed' ? '✗' : '✓'`
                  compare. Strict no-fallback: missing canonical row → `?`
                  so the gap surfaces. */}
              <span>
                {(lookupRow('workflow_run_status', result.finalStatus)?.metadata?.glyph as
                  string | undefined) ?? '?'}{' '}
              </span>
              {result.trace ? (
                <>
                  <span>{tCount('workflowTemplates.test.steps', result.trace.length)}</span>
                  <span style={{ opacity: 0.5, margin: '0 6px' }}>·</span>
                </>
              ) : null}
              <span>
                {result.trace && result.duration_ms !== null
                  ? fill(t('test.ms'), { ms: fmtNumber(result.duration_ms) })
                  : t('test.durationUnknown')}
              </span>
              <span style={{ opacity: 0.5, margin: '0 6px' }}>·</span>
              {t('test.recorded')}
              <span style={{ opacity: 0.5, margin: '0 6px' }}>·</span>
              <span>{t('test.reference')}</span>
            </div>
            {result.trace ? (
              <ol className="wf-test-trace">
                {result.trace.map((entry, i) => {
                  const stepRow = lookupRow('workflow_step_status', entry.status);
                  // Cycle E (Workflows P2 #8) — strict null-render. Bar
                  // width derives from canonical layout budget; when the
                  // step has no canonical duration projection (or the
                  // policy is missing), the bar is omitted instead of
                  // padded to a synthetic `1ms / 2` minimum.
                  const dur =
                    typeof entry.duration_ms === 'number' && entry.duration_ms > 0 ? entry.duration_ms : null;
                  const barWidthPx =
                    layout && dur !== null
                      ? Math.min(layout.test_trace_max_width, dur / layout.test_trace_divisor)
                      : null;
                  return (
                    <li key={i}>
                      {barWidthPx !== null ? (
                        <span
                          className={`wf-test-trace__bar wf-test-trace__bar--${entry.status}`}
                          style={{ width: `${barWidthPx}px` }}
                        />
                      ) : null}
                      <span className="wf-test-trace__step">{entry.step.label}</span>
                      {stepRow ? (
                        <Chip
                          label={
                            word('workflow_step_status', entry.status) ??
                            missingSetupLabel(t('test.stepStatusMissing'), entry.status)
                          }
                          kind={(stepRow.tone as ChipKind) ?? 'neutral'}
                          size="xs"
                        />
                      ) : (
                        <Chip
                          label={missingSetupLabel(t('test.stepStatusMissing'), entry.status)}
                          kind="danger"
                          size="xs"
                        />
                      )}
                      <span className="wf-test-trace__dur mono">
                        {dur !== null ? fill(t('test.ms'), { ms: fmtNumber(dur) }) : '—'}
                      </span>
                    </li>
                  );
                })}
              </ol>
            ) : null}
          </>
        ) : null}
      </div>
      {result && result.trace === null ? (
        <StateView
          kind="error"
          hint={t('test.stepsUnavailable')}
          action={
            <Button
              label={tRoot('common.retry')}
              iconName="refresh"
              kind="primary"
              onClick={() => void reloadSteps(result.runId)}
              disabled={stepsReloading}
            />
          }
        />
      ) : null}
    </>
  );
}
