// templates-test-run-steps-read.test.tsx — #1612. After a successful template
// test run, a failed read of the run's steps must not read as "0 steps" and
// "0ms": the run stays recorded, the steps area shows the shared error state
// with Retry, the duration is unknown, and Retry re-reads the steps.
// The real data-source progress path runs: only the progress RPC (live success)
// and the workflow_run_steps read are replaced; every other read stays seeded.

import { describe, it, expect, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/render';
import { TemplatesModule } from '@/modules/workflows/templates';
import * as apiMod from '@/lib/api';
import { typedSpy } from '@/test/helpers/typed-spy';

const STEP_LABEL = 'Synthetic step read';

const stepReads = vi.hoisted(() => ({ runId: 'wfr-steps-read-01', failuresLeft: 0, calls: 0 }));

vi.mock('@/lib/data-source', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/data-source')>();
  return {
    ...original,
    liveRpc: (rpcName: string, args?: Record<string, unknown>) =>
      rpcName === 'progress_workflow_run'
        ? Promise.resolve({ data: { workflow_run_id: args?.p_workflow_run_id, workflow_status: 'completed' } })
        : original.liveRpc(rpcName, args),
    ui_list_resource_v1: async (resource: string, opts?: Parameters<typeof original.ui_list_resource_v1>[1]) => {
      if (resource !== 'workflow_run_steps' || opts?.filter?.workflow_run_id !== stepReads.runId) {
        return original.ui_list_resource_v1(resource, opts);
      }
      stepReads.calls += 1;
      if (stepReads.failuresLeft > 0) {
        stepReads.failuresLeft -= 1;
        throw new Error('synthetic step read failure');
      }
      return {
        rows: [{
          id: 'wfrs-steps-read-01',
          step_id: 'step_steps_read',
          label: STEP_LABEL,
          kind: 'action',
          status: 'completed',
          duration_ms: 42,
        }],
        total: 1,
        page: 0,
        page_size: 50,
      };
    },
  };
});

function mockStart() {
  return typedSpy(apiMod, 'start_workflow_run').mockImplementation(async (templateId) => ({
    ok: true,
    workflow_run_id: stepReads.runId,
    workflow_template_id: templateId,
    workflow_status: 'running',
    dry_run: true,
    idempotency_key: 'idem_steps_read',
    correlation_id: 'cor_steps_read',
    started_at: '2026-05-25T10:00:00.000Z',
    canonical_entrypoint: 'progress_workflow_run',
  }));
}

async function runTemplateTest(locale: 'en' | 'ar', testRunName: RegExp, runName: string | RegExp) {
  const user = userEvent.setup();
  renderWithProviders(<TemplatesModule />, { capabilities: ['all'], locale });
  await waitFor(() => expect(screen.getByText('Exampleparcel KSA inbound intake')).toBeInTheDocument());
  await user.click(screen.getByRole('button', { name: testRunName }));
  await user.click(screen.getByRole('button', { name: runName }));
  return user;
}

async function findStepsError(hint: string): Promise<HTMLElement> {
  const hintNode = await screen.findByText(hint);
  const region = hintNode.closest('[role="alert"]');
  expect(region).not.toBeNull();
  return region as HTMLElement;
}

describe('Template Studio test run: failed step read after a successful run', () => {
  it('shows the steps error state and an unknown duration, and Retry re-reads the steps (English)', async () => {
    stepReads.failuresLeft = 2;
    stepReads.calls = 0;
    const startSpy = mockStart();
    const hint = 'The test run was recorded, but its steps could not load.';
    try {
      const user = await runTemplateTest('en', /Test run/, /^Run$/);

      let stepsError = await findStepsError(hint);
      expect(startSpy).toHaveBeenCalledTimes(1);
      expect(stepReads.calls).toBe(1);
      // The action still reads as done.
      expect(screen.getByText(/Test run recorded/)).toBeInTheDocument();
      expect(screen.getByText('Duration unknown')).toBeInTheDocument();
      // On main the failed read rendered as an empty step list with a zero duration.
      expect(screen.queryByText('0 steps')).toBeNull();
      expect(screen.queryByText('0ms')).toBeNull();

      // A failed retry keeps the error state and its Retry action.
      await user.click(within(stepsError).getByRole('button', { name: 'Retry' }));
      await waitFor(() => expect(stepReads.calls).toBe(2));
      stepsError = await findStepsError(hint);
      const retry = within(stepsError).getByRole('button', { name: 'Retry' });
      await waitFor(() => expect(retry).toBeEnabled());
      expect(screen.getByText('Duration unknown')).toBeInTheDocument();

      // A successful retry loads the steps and their duration.
      await user.click(retry);
      expect(await screen.findByText(STEP_LABEL)).toBeInTheDocument();
      expect(stepReads.calls).toBe(3);
      expect(screen.queryByText(hint)).toBeNull();
      expect(screen.queryByText('Duration unknown')).toBeNull();
      expect(screen.getByText('1 steps')).toBeInTheDocument();
      expect(screen.getAllByText('42ms').length).toBeGreaterThan(0);
    } finally {
      startSpy.mockRestore();
    }
  });

  it('shows the steps error state in Arabic, and Retry re-reads the steps', async () => {
    stepReads.failuresLeft = 1;
    stepReads.calls = 0;
    const startSpy = mockStart();
    const hint = 'سُجّل التشغيل التجريبي، لكن تعذّر تحميل خطواته.';
    try {
      const user = await runTemplateTest('ar', /تشغيل تجريبي/, 'تشغيل');

      const stepsError = await findStepsError(hint);
      expect(stepReads.calls).toBe(1);
      expect(screen.getByText(/سُجّل التشغيل التجريبي$/)).toBeInTheDocument();
      expect(screen.getByText('المدة غير معروفة')).toBeInTheDocument();
      expect(document.documentElement).toHaveAttribute('dir', 'rtl');

      await user.click(within(stepsError).getByRole('button', { name: 'إعادة المحاولة' }));
      expect(await screen.findByText(STEP_LABEL)).toBeInTheDocument();
      expect(stepReads.calls).toBe(2);
      expect(screen.queryByText(hint)).toBeNull();
      expect(screen.queryByText('المدة غير معروفة')).toBeNull();
    } finally {
      startSpy.mockRestore();
    }
  });
});
