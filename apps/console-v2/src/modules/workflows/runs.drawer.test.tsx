// The run panel names every step and says why a run failed.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/render';
import * as apiMod from '@/lib/api';
import { RunsModule } from '@/modules/workflows/runs';
import ar from '@/lib/seed-raw/i18n/areas/ar/workflow-runs';

const openRun = async (id: string, locale: 'en' | 'ar' = 'en') => {
  const user = userEvent.setup();
  renderWithProviders(<RunsModule />, { locale, capabilities: ['all'] });
  await user.click(await screen.findByText(id, {}, { timeout: 4000 }));
  return { user, panel: await screen.findByRole('dialog') };
};

describe('Run history panel', () => {
  beforeEach(() => window.history.pushState(null, '', '/workflows/runs'));
  afterEach(() => vi.restoreAllMocks());

  it('opens a failed run on the failed step with its reason and the steps it did not reach', async () => {
    const { user, panel } = await openRun('WFR-3217');
    expect(await within(panel).findByText('Failed at Validate')).toBeInTheDocument();
    expect(within(panel).getAllByText('address.country missing').length).toBeGreaterThan(0);
    const selected = within(panel).getByRole('button', { pressed: true });
    expect(selected).toHaveTextContent('Validate');
    expect(selected).toHaveTextContent('220ms');
    expect(within(panel).getAllByText('No result saved').length).toBeGreaterThan(0);

    await user.click(within(panel).getByRole('tab', { name: 'Data in' }));
    expect(within(panel).getByText('No input captured')).toBeInTheDocument();
  });

  it('shows the saved data of a step', async () => {
    vi.spyOn(apiMod, 'ui_get_workflow_run_steps_v1').mockResolvedValue({
      workflow_run_id: 'wfr_3220',
      total: 1,
      rows: [
        {
          id: 'wfs_data',
          step_id: 'st_1',
          step_status: 'completed',
          duration_ms: 10,
          input: { parcels: 2 },
          output: { accepted: true },
        } as never,
      ],
    });
    const { user, panel } = await openRun('WFR-3220');
    await user.click(await within(panel).findByRole('tab', { name: 'Data out' }));
    expect(await within(panel).findByText(/"accepted": true/)).toBeInTheDocument();
    await user.click(within(panel).getByRole('tab', { name: 'Data in' }));
    expect(within(panel).getByText(/"parcels": 2/)).toBeInTheDocument();
  });

  it('offers a retry when the steps cannot load', async () => {
    const read = vi.spyOn(apiMod, 'ui_get_workflow_run_steps_v1').mockRejectedValue(new Error('offline'));
    const { user, panel } = await openRun('WFR-3220');
    const again = await within(panel).findByRole('button', { name: 'Try again' });
    const before = read.mock.calls.length;
    await user.click(again);
    expect(read.mock.calls.length).toBeGreaterThan(before);
  });

  it('reads in words and Arabic', async () => {
    const { panel } = await openRun('WFR-3217', 'ar');
    expect(await within(panel).findByRole('tab', { name: ar.workflowRuns.steps.output })).toBeInTheDocument();
    expect(within(panel).getAllByText(ar.workflowRuns.steps.noResult).length).toBeGreaterThan(0);
    expect(screen.getAllByText(ar.workflowRuns.title.plain).length).toBeGreaterThan(0);
    expect(screen.queryByText('webhook.shipment.created')).not.toBeInTheDocument();
    expect(screen.getByTestId('workflow-run-kpis')).toHaveTextContent(ar.workflowRuns.kpi.average);
  });
});
