// templates-test-run-steps-read.test.tsx — #1612. After a successful template
// test run whose step read failed, the Test tab must not read as "0 steps" and
// "0ms": the run stays recorded, the steps area shows the shared error state
// with Retry, the duration is unknown, and Retry re-reads the steps.
// The data-source side (a failed step read returns steps: null) is pinned in
// src/lib/__tests__/workflow-progress-steps-read.test.ts; here the api seam
// returns that shape, the same spy pattern templates.test.tsx uses.

import { afterEach, beforeEach, describe, it, expect } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/render';
import { TemplatesModule } from '@/modules/workflows/templates';
// The Test tab loads on demand; loading it here keeps its first open fast.
import '@/modules/workflows/_templates/test-tab';
import * as apiMod from '@/lib/api';
import { typedSpy } from '@/test/helpers/typed-spy';
import { clearToasts, getToasts } from '@/components/toastStore';

const RUN_ID = 'wfr-steps-read-01';
const STEP_LABEL = 'Synthetic step read';

function mockRunWithFailedStepRead(stepReadFailures: number) {
  const startSpy = typedSpy(apiMod, 'start_workflow_run').mockImplementation(async (templateId) => ({
    ok: true,
    workflow_run_id: RUN_ID,
    workflow_template_id: templateId,
    workflow_status: 'running',
    dry_run: true,
    idempotency_key: 'idem_steps_read',
    correlation_id: 'cor_steps_read',
    started_at: '2026-05-25T10:00:00.000Z',
    canonical_entrypoint: 'progress_workflow_run',
  }));
  // The action succeeded but its step read failed: steps not loaded, duration unknown.
  const progressSpy = typedSpy(apiMod, 'progress_workflow_run').mockResolvedValue({
    ok: true,
    workflow_run_id: RUN_ID,
    workflow_status: 'completed',
    duration_ms: null,
    steps: null,
  });
  let failuresLeft = stepReadFailures;
  const stepsSpy = typedSpy(apiMod, 'ui_get_workflow_run_steps_v1').mockImplementation(async (runId) => {
    if (failuresLeft > 0) {
      failuresLeft -= 1;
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
      workflow_run_id: runId,
    };
  });
  return {
    progressSpy,
    stepsSpy,
    restore: () => {
      stepsSpy.mockRestore();
      progressSpy.mockRestore();
      startSpy.mockRestore();
    },
  };
}

async function runTemplateTest(locale: 'en' | 'ar', testRunName: RegExp, runName: string | RegExp) {
  const user = userEvent.setup();
  renderWithProviders(<TemplatesModule />, { capabilities: ['all'], locale });
  await waitFor(() => expect(screen.getByText('Exampleparcel KSA inbound intake')).toBeInTheDocument());
  await user.click(screen.getByRole('button', { name: testRunName }));
  await user.click(await screen.findByRole('button', { name: runName }));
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
    const mocks = mockRunWithFailedStepRead(1);
    const hint = 'The test run was recorded, but its steps could not load.';
    try {
      const user = await runTemplateTest('en', /Test run/, /^Run$/);

      let stepsError = await findStepsError(hint);
      expect(mocks.progressSpy).toHaveBeenCalledTimes(1);
      expect(mocks.progressSpy).toHaveBeenCalledWith(RUN_ID);
      expect(mocks.stepsSpy).not.toHaveBeenCalled();
      // The action still reads as done.
      expect(screen.getByText(/Test run recorded/)).toBeInTheDocument();
      expect(screen.getByText('Duration unknown')).toBeInTheDocument();
      // On main the failed read rendered as an empty step list with a zero duration.
      expect(screen.queryByText('0 steps')).toBeNull();
      expect(screen.queryByText('0ms')).toBeNull();

      // A failed retry keeps the error state and its Retry action.
      await user.click(within(stepsError).getByRole('button', { name: 'Retry' }));
      await waitFor(() => expect(mocks.stepsSpy).toHaveBeenCalledTimes(1));
      expect(mocks.stepsSpy).toHaveBeenCalledWith(RUN_ID);
      stepsError = await findStepsError(hint);
      const retry = within(stepsError).getByRole('button', { name: 'Retry' });
      await waitFor(() => expect(retry).toBeEnabled());
      expect(screen.getByText('Duration unknown')).toBeInTheDocument();

      // A successful retry loads the steps and their duration.
      await user.click(retry);
      expect(await screen.findByText(STEP_LABEL)).toBeInTheDocument();
      expect(mocks.stepsSpy).toHaveBeenCalledTimes(2);
      expect(screen.queryByText(hint)).toBeNull();
      expect(screen.queryByText('Duration unknown')).toBeNull();
      expect(screen.getByText('1 step')).toBeInTheDocument();
      expect(screen.getAllByText('42ms').length).toBeGreaterThan(0);
    } finally {
      mocks.restore();
    }
  });

  it('shows the steps error state in Arabic, and Retry re-reads the steps', async () => {
    const mocks = mockRunWithFailedStepRead(0);
    const hint = 'سُجّل التشغيل التجريبي، لكن تعذّر تحميل خطواته.';
    try {
      const user = await runTemplateTest('ar', /تشغيل تجريبي/, 'تشغيل');

      const stepsError = await findStepsError(hint);
      expect(mocks.progressSpy).toHaveBeenCalledTimes(1);
      expect(screen.getByText(/سُجّل التشغيل التجريبي$/)).toBeInTheDocument();
      expect(screen.getByText('المدة غير معروفة')).toBeInTheDocument();
      expect(document.documentElement).toHaveAttribute('dir', 'rtl');

      await user.click(within(stepsError).getByRole('button', { name: 'إعادة المحاولة' }));
      expect(await screen.findByText(STEP_LABEL)).toBeInTheDocument();
      expect(mocks.stepsSpy).toHaveBeenCalledTimes(1);
      expect(screen.queryByText(hint)).toBeNull();
      expect(screen.queryByText('المدة غير معروفة')).toBeNull();
    } finally {
      mocks.restore();
    }
  });
});

// Count, duration and status text of a finished test run: plural catalog forms, numbers through
// the locale formatter, and the run-status lookup label in the toast, never the raw status token.
// Expected text is literal. Console V2 formats numbers in the bare `ar` locale; the ICU data CI
// runs gives that locale Latin digits.
const FORMAT_RUN_ID = 'wfr-fmt-01';

function mockFinishedRun(workflowStatus: 'completed' | 'failed' | 'paused', stepCount: number | null) {
  const startSpy = typedSpy(apiMod, 'start_workflow_run').mockImplementation(async (templateId) => ({
    ok: true,
    workflow_run_id: FORMAT_RUN_ID,
    workflow_template_id: templateId,
    workflow_status: 'running',
    dry_run: true,
    idempotency_key: 'idem_format',
    correlation_id: 'cor_format',
    started_at: '2026-05-25T10:00:00.000Z',
    canonical_entrypoint: 'progress_workflow_run',
  }));
  const progressSpy = typedSpy(apiMod, 'progress_workflow_run').mockResolvedValue({
    ok: true,
    workflow_run_id: FORMAT_RUN_ID,
    workflow_status: workflowStatus,
    duration_ms: stepCount === null ? null : 1234,
    // Step durations of 0 render as a dash, so the only duration text is the run's own.
    steps: stepCount === null ? null : Array.from({ length: stepCount }, (_, i) => ({
      id: `wfrs-fmt-${i}`,
      step_id: `step_fmt_${i}`,
      label: `Synthetic format step ${i}`,
      kind: 'action',
      status: 'completed' as const,
      duration_ms: 0,
    })),
  });
  return () => {
    progressSpy.mockRestore();
    startSpy.mockRestore();
  };
}

async function toastMessages(): Promise<string[]> {
  await waitFor(() => expect(getToasts().length).toBeGreaterThan(0));
  return getToasts().map((toast) => toast.message);
}

const RUN = {
  en: { testRun: /Test run/, run: /^Run$/ as string | RegExp },
  ar: { testRun: /تشغيل تجريبي/, run: 'تشغيل' as string | RegExp },
};

describe.each([
  ['en', 0, '0 steps', '1,234ms'],
  ['en', 1, '1 step', '1,234ms'],
  ['en', 2, '2 steps', '1,234ms'],
  ['en', 11, '11 steps', '1,234ms'],
  ['ar', 0, 'لا خطوات', '1,234 مللي ثانية'],
  ['ar', 1, 'خطوة واحدة', '1,234 مللي ثانية'],
  ['ar', 2, 'خطوتان', '1,234 مللي ثانية'],
  ['ar', 11, '11 خطوة', '1,234 مللي ثانية'],
] as const)('Template Studio test run summary (%s, %i steps)', (locale, stepCount, stepsText, durationText) => {
  it(`reads "${stepsText}" and "${durationText}"`, async () => {
    const restore = mockFinishedRun('completed', stepCount);
    try {
      await runTemplateTest(locale, RUN[locale].testRun, RUN[locale].run);
      expect(await screen.findByText(stepsText)).toBeInTheDocument();
      expect(screen.getByText(durationText)).toBeInTheDocument();
    } finally {
      restore();
    }
  });
});

describe('Template Studio test run toast', () => {
  beforeEach(() => clearToasts());
  afterEach(() => clearToasts());

  it.each([
    ['en', 'Test run wfr-fmt-01 · Failed · 1,234ms'],
    ['ar', 'تشغيل تجريبي wfr-fmt-01 · فشلت · 1,234 مللي ثانية'],
  ] as const)('shows the run-status lookup label and a formatted duration (%s)', async (locale, expected) => {
    const restore = mockFinishedRun('failed', 2);
    try {
      await runTemplateTest(locale, RUN[locale].testRun, RUN[locale].run);
      const messages = await toastMessages();
      expect(messages).toContain(expected);
      expect(messages.join('\n')).not.toMatch(/\bfailed\b/);
    } finally {
      restore();
    }
  });

  it.each([
    ['en', 'Test run wfr-fmt-01 · Run status setup missing'],
    ['ar', 'تشغيل تجريبي wfr-fmt-01 · إعداد حالة التشغيل غير مكتمل'],
  ] as const)('shows the missing-setup text for a status with no lookup row, never the raw value (%s)', async (locale, expected) => {
    const restore = mockFinishedRun('paused', null);
    try {
      await runTemplateTest(locale, RUN[locale].testRun, RUN[locale].run);
      const messages = await toastMessages();
      expect(messages).toContain(expected);
      expect(messages.join('\n')).not.toMatch(/paused/i);
    } finally {
      restore();
    }
  });
});
