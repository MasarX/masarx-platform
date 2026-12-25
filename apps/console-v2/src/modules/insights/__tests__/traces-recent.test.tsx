// Activity history: starts with recent problems, then opens one activity in tabs.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import * as api from '@/lib/api';
import * as hooks from '../_hooks';
import { renderWithProviders } from '@/test/render';
import { groupByReference } from '../_recent-activity';
import { buildTimeline } from '../_trace-timeline';
import { TracesModule } from '../traces';

const READER = ['observability.read'];

describe('groupByReference', () => {
  it('keeps one entry per reference, newest first, named after its failed step', () => {
    const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 8, minute)).toISOString();
    expect(
      groupByReference([
        { reference: 'a', code: 'shipment.validation_failed', at: at(1), failed: true },
        { reference: 'a', code: 'shipment.created', at: at(2), failed: false },
        { reference: 'b', code: 'task.resolved', at: at(3), failed: false },
        { reference: null, code: 'task.resolved', at: at(4), failed: false },
      ]),
    ).toEqual([
      { reference: 'b', code: 'task.resolved', at: at(3), failed: false, steps: 1 },
      { reference: 'a', code: 'shipment.validation_failed', at: at(2), failed: true, steps: 2 },
    ]);
  });

  it('gives an empty timeline a zero length', () => {
    expect(buildTimeline([])).toEqual({ rows: [], totalMs: 0 });
  });
});

describe('TracesModule recent activity', () => {
  const updateSearch = vi.fn();
  beforeEach(() => {
    localStorage.clear();
    updateSearch.mockReset();
    vi.spyOn(hooks, 'useUpdateSearch').mockReturnValue(updateSearch);
  });
  afterEach(() => vi.restoreAllMocks());

  it('starts with recent problems and opens one in tabs', async () => {
    const user = userEvent.setup();
    renderWithProviders(<TracesModule />, { capabilities: READER });
    const list = await screen.findByTestId('traces-recent-list');
    expect(screen.getByRole('tab', { name: /^Problems/ })).toHaveAttribute('aria-selected', 'true');
    expect(within(list).getByText('Shipment failed its checks')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Copy link' })).toBeNull();

    await user.click(within(list).getByText('cor_9814'));
    expect(updateSearch).toHaveBeenCalledWith({ cor: 'cor_9814' });
    const main = screen.getByRole('region', { name: 'Selected activity' });
    expect(main).toHaveFocus();
    expect(await within(main).findByText('Webhook received')).toBeInTheDocument();

    await user.click(within(main).getByRole('tab', { name: /^Events/ }));
    expect(within(main).getByText('shipment.created').tagName).toBe('BDI');
    await user.click(within(main).getByRole('tab', { name: /^Workflow runs/ }));
    expect(within(main).getByRole('button', { name: 'Open workflow run' })).toBeInTheDocument();
  });

  it('copies a link that opens the same activity', async () => {
    const user = userEvent.setup();
    const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    vi.spyOn(hooks, 'useInsightsSearch').mockReturnValue({ cor: 'cor_9814' });
    renderWithProviders(<TracesModule />, { capabilities: READER });
    await user.click(await screen.findByRole('button', { name: 'Copy link' }));
    expect(writeText).toHaveBeenCalledWith(expect.stringMatching(/^http.*\?cor=cor_9814$/));
  });

  it('says where an activity failed and hides secrets in its details', async () => {
    const user = userEvent.setup();
    const secret = ['test', 'value'].join('-');
    vi.spyOn(hooks, 'useInsightsSearch').mockReturnValue({ cor: 'c1' });
    vi.spyOn(api, 'ui_get_trace_v1').mockResolvedValue({
      correlation_id: 'c1',
      observability_events: [
        {
          event_id: 'e1',
          organization_id: null,
          event_source: 'api_call_log',
          event_type: 'webhook.receive',
          resource_type: 'shipment',
          resource_id: 'shp_1',
          correlation_id: 'c1',
          status: 'failed',
          event_time: '2026-01-01T08:00:00Z',
          metadata: { duration_ms: 40, response_status: 502, api_key: secret },
        },
      ],
      domain_events: [],
      workflow_runs: [],
    });
    renderWithProviders(<TracesModule />, { capabilities: READER });
    expect(await screen.findByText('Failed at: Webhook received')).toBeInTheDocument();
    await user.click(screen.getByText('webhook.receive'));
    const details = await screen.findByTestId('traces-event-drawer');
    expect(details).toHaveTextContent('Source: API call');
    expect(details).toHaveTextContent('502');
    expect(details).not.toHaveTextContent(secret);
    expect(details).not.toHaveTextContent('2026-01-01T08:00:00Z');
  });

  it('keeps the other log when one read is refused', async () => {
    vi.spyOn(api, 'listDecisionLog').mockRejectedValue(new Error('denied'));
    renderWithProviders(<TracesModule />, { capabilities: READER });
    expect(await screen.findByText('Some recent activity could not be loaded.')).toBeInTheDocument();
    expect(screen.getByText('cor_9814')).toBeInTheDocument();
  });

  it('reads nothing without access', async () => {
    const events = vi.spyOn(api, 'ui_list_resource_v1');
    const decisions = vi.spyOn(api, 'listDecisionLog');
    const trace = vi.spyOn(api, 'ui_get_trace_v1');
    vi.spyOn(hooks, 'useInsightsSearch').mockReturnValue({ cor: 'cor_9814' });
    renderWithProviders(<TracesModule />, { capabilities: ['shipments.read'] });
    expect(await screen.findByText(/activity history access/i)).toBeInTheDocument();
    expect(events.mock.calls.filter(([resource]) => resource === 'domain_events')).toEqual([]);
    expect(decisions).not.toHaveBeenCalled();
    expect(trace).not.toHaveBeenCalled();
  });

  it('shows the list and the activity in Arabic', async () => {
    const user = userEvent.setup();
    renderWithProviders(<TracesModule />, { locale: 'ar', capabilities: READER });
    await waitFor(() => expect(screen.getByRole('tab', { name: /^المشكلات/ })).toBeInTheDocument());
    await user.click(await screen.findByText('cor_9814'));
    const main = screen.getByRole('region', { name: 'النشاط المحدد' });
    expect(await within(main).findByRole('tab', { name: /^الخط الزمني/ })).toBeInTheDocument();
    await user.click(within(main).getByRole('tab', { name: /^تشغيلات سير العمل/ }));
    expect(within(main).getByRole('button', { name: 'فتح تشغيل سير العمل' })).toBeInTheDocument();
  });
});
