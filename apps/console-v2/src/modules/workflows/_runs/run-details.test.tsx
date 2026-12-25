// The file and the events a run left behind, and links to runs outside the loaded list.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import * as api from '@/lib/api';
import * as source from '@/lib/data-source';
import { renderWithProviders } from '@/test/render';
import { findUntranslated } from '@/test/helpers/untranslated';
import { RunsModule } from '../runs';
import { RunEvents } from './run-events';
import { RunOutput, runOutputState } from './run-output';

vi.mock('@/lib/data-source', async (load) => ({
  ...(await load<typeof import('@/lib/data-source')>()),
  liveRpc: vi.fn(),
}));

const liveRpc = vi.mocked(source.liveRpc);
const respond = (data: Record<string, unknown>) =>
  liveRpc.mockResolvedValue({ data: { workflow_run_id: 'run-1', ...data } } as never);

beforeEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  liveRpc.mockReset().mockResolvedValue(null as never);
  window.history.pushState(null, '', '/workflows/runs');
});

describe('RunOutput', () => {
  it('asks for the run and opens its file', async () => {
    respond({
      workflow_status: 'completed',
      output_ready: true,
      terminal: true,
      fresh_expected_count: 4,
      fresh_ready_count: 3,
      fresh_failed_count: 1,
    });
    const resolve = vi
      .spyOn(api, 'resolve_resource_download_url_v1')
      .mockResolvedValue({ url: 'https://files.example.test/labels.pdf' } as never);
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    renderWithProviders(<RunOutput runId="run-1" />);
    expect(await screen.findByText('File ready')).toBeInTheDocument();
    expect(screen.getByText('3 of 4')).toBeInTheDocument();
    expect(liveRpc).toHaveBeenCalledWith('ui_get_workflow_run_output_status_v1', {
      p_workflow_run_id: 'run-1',
      p_output_url_paths: null,
    });

    await userEvent.click(screen.getByRole('button', { name: 'Open file' }));
    expect(resolve).toHaveBeenCalledWith({
      resource: 'workflow_runs',
      id: 'run-1',
      workflow_run_id: 'run-1',
    });
    // The link stays for a browser that blocks the new tab.
    expect(await screen.findByRole('link')).toHaveAttribute('href', 'https://files.example.test/labels.pdf');
    expect(open).toHaveBeenCalledWith(
      'https://files.example.test/labels.pdf',
      '_blank',
      'noopener,noreferrer',
    );
  });

  it('says so when the file cannot be opened', async () => {
    respond({ workflow_status: 'completed', output_ready: true, terminal: true });
    vi.spyOn(api, 'resolve_resource_download_url_v1').mockRejectedValue(new Error('denied_by_policy'));
    renderWithProviders(<RunOutput runId="run-1" />);
    await userEvent.click(await screen.findByRole('button', { name: 'Open file' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('could not be opened');
    expect(screen.queryByText(/denied_by_policy/)).not.toBeInTheDocument();
  });

  it('tells an ordinary run without a file apart from a file that failed', () => {
    const base = { workflow_run_id: 'run-1', workflow_status: 'completed', terminal: true };
    expect(runOutputState({ ...base, failure_reason: 'workflow completed without output URL' })).toBe('none');
    expect(runOutputState({ ...base, failure_reason: 'label_jobs_failed' })).toBe('problem');
    expect(runOutputState({ ...base, workflow_status: 'cancelled' })).toBe('stopped');
    expect(runOutputState({ ...base, workflow_status: 'failed' })).toBe('failed');
    expect(
      runOutputState({ ...base, workflow_status: 'in_progress', terminal: false, phase: 'bundling' }),
    ).toBe('joining');
  });

  it('reads in Arabic without server words', async () => {
    respond({
      workflow_status: 'completed',
      terminal: true,
      failure_reason: 'label_jobs_failed',
      pending_count: 2,
    });
    const { container } = renderWithProviders(<RunOutput runId="run-1" />, { locale: 'ar' });
    await screen.findByTestId('workflow-run-output');
    expect(findUntranslated(container)).toEqual([]);
  });
});

describe('RunEvents', () => {
  const event = {
    id: 'evt-1',
    event_type: 'shipment.created',
    status: 'completed',
    created_at: '2026-01-05T08:00:00Z',
  };

  it('lists the events of this run only', async () => {
    const list = vi
      .spyOn(api, 'ui_list_resource_v1')
      .mockResolvedValue({ rows: [event], total: 60 } as never);
    renderWithProviders(<RunEvents runId="run-1" />, { capabilities: ['observability.read'] });
    expect(await screen.findByText('The newest 1 of 60 events.')).toBeInTheDocument();
    expect(list).toHaveBeenCalledWith(
      'domain_events',
      expect.objectContaining({ filter: { workflow_run_id: 'run-1' } }),
    );
    expect(screen.queryByText('shipment.created')).not.toBeInTheDocument();
  });

  it('asks for nothing without permission', async () => {
    const list = vi.spyOn(api, 'ui_list_resource_v1');
    renderWithProviders(<RunEvents runId="run-1" />, { capabilities: ['workflows.read'] });
    expect(list).not.toHaveBeenCalled();
    expect(screen.queryByText('Nothing recorded yet')).not.toBeInTheDocument();
  });

  it('reads in Arabic', async () => {
    vi.spyOn(api, 'ui_list_resource_v1').mockResolvedValue({ rows: [event], total: 1 } as never);
    const { container } = renderWithProviders(<RunEvents runId="run-1" />, {
      locale: 'ar',
      capabilities: ['all'],
    });
    await screen.findByTestId('workflow-run-events');
    expect(findUntranslated(container)).toEqual([]);
  });
});

describe('Links to a run', () => {
  it('opens a run that is not in the loaded list', async () => {
    window.history.pushState(null, '', '/workflows/runs?focus=run-old');
    const read = vi.spyOn(api, 'ui_get_resource_v1').mockResolvedValue({
      id: 'run-old',
      run_id: 'WFR-OLD',
      template_id: 'route_plan_apply_v1',
      status: 'succeeded',
      started_at: '2026-01-05T08:00:00Z',
    } as never);
    renderWithProviders(<RunsModule />, { capabilities: ['all'] });
    const panel = await screen.findByRole('dialog', {}, { timeout: 4000 });
    expect(within(panel).getByText('Apply a route plan')).toBeInTheDocument();
    expect(read).toHaveBeenCalledWith('workflow_run_directory', 'run-old');
    await userEvent.click(within(panel).getByRole('tab', { name: 'File' }));
    await waitFor(() =>
      expect(within(panel).getByRole('tab', { name: 'File' })).toHaveAttribute('aria-selected', 'true'),
    );
  });
});
