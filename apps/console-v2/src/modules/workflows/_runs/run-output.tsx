// The file a run made, such as a sheet of labels, and what happened when there is none.
import { useState } from 'react';
import { Button } from '@/components/Button';
import { Chip, type ChipKind } from '@/components/Chip';
import { StateView } from '@/components/StateView';
import { resolve_resource_download_url_v1 } from '@/lib/api';
import type { WorkflowRunOutput } from '@/lib/data-source/workflow-gaps';
import { fill, useI18n } from '@/lib/i18n';
import { useWorkflowRunOutput } from '@/lib/workflow-gaps-queries';
import { ToolFacts } from '@/modules/platform/tool-tabs';
import { useFmtDuration } from '../_shared/format';

type OutputState = 'ready' | 'making' | 'joining' | 'waiting' | 'none' | 'failed' | 'stopped' | 'problem';

const TONE: Record<OutputState, ChipKind> = {
  ready: 'good',
  making: 'info',
  joining: 'info',
  waiting: 'info',
  none: 'neutral',
  failed: 'danger',
  stopped: 'neutral',
  problem: 'danger',
};

/** The server gives this reason to every finished run that was never asked for a file. */
const NO_FILE = 'workflow completed without output URL';

export function runOutputState(output: WorkflowRunOutput): OutputState {
  if (output.workflow_status === 'cancelled') return 'stopped';
  if (output.workflow_status === 'failed' || output.phase === 'failed') return 'failed';
  if (output.output_ready) return 'ready';
  if (output.terminal)
    return !output.failure_reason || output.failure_reason === NO_FILE ? 'none' : 'problem';
  if (output.phase === 'generating') return 'making';
  if (output.phase === 'bundling') return 'joining';
  return 'waiting';
}

export function RunOutput({ runId }: { runId: string }) {
  const { t, fmtNumber, fmtDateTime } = useI18n();
  const fmtDuration = useFmtDuration();
  const text = (key: string) => t(`workflowGaps.output.${key}`);
  const output = useWorkflowRunOutput(runId);
  const [opening, setOpening] = useState(false);
  const [failed, setFailed] = useState(false);
  const [link, setLink] = useState<string | null>(null);

  if (output.isPending) return <StateView kind="loading" />;
  if (output.isError) {
    return <StateView kind="error" title={text('loadFailed')} onRetry={() => void output.refetch()} />;
  }

  const data = output.data;
  const state = runOutputState(data);
  const expected = data.fresh_expected_count ?? 0;
  const ready = data.fresh_ready_count ?? data.ready_count ?? 0;

  async function openFile() {
    setOpening(true);
    setFailed(false);
    try {
      const { url } = await resolve_resource_download_url_v1({
        resource: 'workflow_runs',
        id: runId,
        workflow_run_id: runId,
      });
      if (!/^https?:\/\//i.test(url)) throw new Error('The file link is not a web address');
      setLink(url);
      window.open(url, '_blank', 'noopener,noreferrer');
    } catch {
      setFailed(true);
    } finally {
      setOpening(false);
    }
  }

  const facts: Array<[string, string]> = [];
  if (expected > 0) {
    facts.push([
      text('count'),
      fill(text('countValue'), { ready: fmtNumber(ready), total: fmtNumber(expected) }),
    ]);
  }
  if (data.pending_count) facts.push([text('waitingCount'), fmtNumber(data.pending_count)]);
  if (data.fresh_failed_count) facts.push([text('failedCount'), fmtNumber(data.fresh_failed_count)]);
  if (data.function_total_ms != null) facts.push([text('time'), fmtDuration(Number(data.function_total_ms))]);
  if (data.status_checked_at) facts.push([text('checked'), fmtDateTime(data.status_checked_at)]);

  const note =
    state === 'none'
      ? text('noneHint')
      : data.failure_reason === 'label_jobs_failed'
        ? text('labelsFailed')
        : data.failure_reason === 'incomplete_fresh_bundle_response'
          ? text('incomplete')
          : null;

  return (
    <section
      aria-label={text('title')}
      data-testid="workflow-run-output"
      style={{ display: 'grid', gap: '10px', padding: '12px 14px' }}
    >
      <div role="status">
        <Chip label={text(state)} kind={TONE[state]} />
        {note ? (
          <p className="state__hint" style={{ margin: '8px 0 0' }}>
            {note}
          </p>
        ) : null}
      </div>
      {facts.length ? <ToolFacts rows={facts} /> : null}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'center' }}>
        {state === 'ready' ? (
          <Button
            label={text('open')}
            iconName="download"
            kind="ghost"
            disabled={opening}
            onClick={() => void openFile()}
          />
        ) : null}
        <Button
          label={text('check')}
          iconName="refresh"
          kind="ghost"
          disabled={output.isFetching}
          onClick={() => {
            setLink(null);
            setFailed(false);
            void output.refetch();
          }}
        />
        {link ? (
          <a href={link} target="_blank" rel="noopener noreferrer">
            {text('link')}
          </a>
        ) : null}
      </div>
      {failed ? (
        <p role="alert" className="state__hint">
          {text('openFailed')}
        </p>
      ) : null}
    </section>
  );
}
