// runs.arabic.test.tsx: the workflow run history renders its own copy in Arabic; run ids and template names stay as data.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/render';
import { findUntranslated } from '@/test/helpers/untranslated';
import { RunsModule } from '@/modules/workflows/runs';
import * as apiMod from '@/lib/api';
import { englishT } from '@/lib/i18n';
import ar from '@/lib/seed-raw/i18n/areas/ar/workflow-runs';

function lookup(catalog: unknown, path: string): unknown {
  return path
    .split('.')
    .reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], catalog);
}

describe('RunsModule in Arabic', () => {
  beforeEach(() => {
    window.history.pushState(null, '', '/workflows/runs');
  });

  it('renders the run history tabs in Arabic', async () => {
    renderWithProviders(<RunsModule />, { locale: 'ar', capabilities: ['all'] });

    const tablist = await screen.findByRole('tablist', { name: ar.workflowRuns.runsModule.workflowRunsTabs });
    expect(screen.getByRole('tab', { name: ar.workflowRuns.tabs.runs.aria })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: ar.workflowRuns.tabs.schedules.aria })).toBeInTheDocument();
    expect(findUntranslated(tablist, ['cron'])).toEqual([]);
  });

  it('says a weekly schedule and the run statuses in Arabic', async () => {
    const list = apiMod.ui_list_resource_v1;
    const spy = vi.spyOn(apiMod, 'ui_list_resource_v1').mockImplementation(async (resource, opts) => {
      const page = await list(resource, opts);
      if (resource !== 'workflow_schedule_triggers') return page;
      // The schedule form saves day numbers.
      const schedule = { type: 'weekly', at_time: '04:00', timezone: 'Asia/Riyadh', days_of_week: [1, 3] };
      return { ...page, rows: [{ ...page.rows[0], schedule, schedule_summary: undefined }] } as never;
    });
    const user = userEvent.setup();
    renderWithProviders(<RunsModule />, { locale: 'ar', capabilities: ['all'] });
    expect(await screen.findByText('فشلت')).toBeInTheDocument();
    await user.click(screen.getByRole('tab', { name: ar.workflowRuns.tabs.schedules.aria }));
    expect(await screen.findByText(/^كل .*الساعة 04:00 Asia\/Riyadh$/)).not.toHaveTextContent(/[13]\D|—/);
    spy.mockRestore();
  });

  it('shows the denied state in Arabic', async () => {
    renderWithProviders(<RunsModule />, { locale: 'ar', capabilities: [] });
    expect(await screen.findByText(ar.workflowRuns.runsModule.youDoNotHave)).toBeInTheDocument();
  });

  it('keeps the English copy and reads Arabic from the catalog', () => {
    expect(englishT('workflowRuns.tabs.triggers.label')).toBe('Triggers');
    expect(englishT('workflowRuns.runsModule.runHistoryStepTimeline')).toBe('Run history · step timeline');
    expect(englishT('workflowRuns.runsModule.workflowRunInspected.other')).toBe(
      '{count} workflow runs inspected',
    );
    expect(lookup(ar, 'workflowRuns.tabs.triggers.label')).toBe('المشغّلات');
    expect(lookup(ar, 'workflowRuns.runsModule.runHistoryStepTimeline')).toBe(
      'سجل التشغيل · المخطط الزمني للخطوات',
    );
  });
});
