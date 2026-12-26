// Requests, workflows with the same steps, and the background work tabs of Integrations health.
import { cleanup, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as apiMod from '@/lib/api';
import { CAP } from '@/lib/capabilities';
import * as workData from '@/lib/data-source/background-work';
import * as requestsData from '@/lib/data-source/requests-jobs';
import { resolveLegacyConsoleRoute } from '@/lib/legacy-routes';
import { HealthPage } from '@/modules/integrations/health-page';
import { clearToasts, getToasts } from '@/components/toastStore';
import { findUntranslated } from '@/test/helpers/untranslated';
import { renderWithProviders } from '@/test/render';
import { OverlapsModule } from './overlaps';
import { RequestsModule } from './requests';

const { go, navigate, search } = vi.hoisted(() => ({
  go: vi.fn(),
  navigate: vi.fn(),
  search: { current: {} as Record<string, unknown> },
}));
vi.mock('@/lib/useConsoleNavigator', () => ({ useConsoleNavigator: () => go }));
vi.mock('@/hooks/useScopedSearch', () => ({ useScopedSearch: () => search.current }));
vi.mock('@tanstack/react-router', async (original) => ({
  ...(await original<typeof import('@tanstack/react-router')>()),
  useNavigate: () => navigate,
}));

const request = (over: Partial<requestsData.RequestRow> = {}): requestsData.RequestRow => ({
  id: 'evt_1',
  event_type: 'settings_change.requested',
  resource_type: 'settings_version',
  resource_id: 'stv_1',
  workflow_run_id: 'wfr_1',
  correlation_id: 'cor_1',
  status: 'pending',
  created_at: '2026-04-25T10:00:00Z',
  processed_at: null,
  error_reason: null,
  payload: {},
  ...over,
});
const list = <T,>(rows: T[], total = rows.length) => ({ rows, total });
const mockList = (byResource: Record<string, unknown[] | Error>) =>
  vi.spyOn(apiMod, 'ui_list_resource_v1').mockImplementation(async (resource) => {
    const rows = byResource[resource] ?? [];
    if (rows instanceof Error) throw rows;
    return list(rows) as never;
  });

beforeEach(() => {
  localStorage.clear();
  search.current = {};
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  clearToasts();
  go.mockReset();
  navigate.mockReset();
});

describe('requests', () => {
  it('asks the server for the chosen status and kind', async () => {
    const read = vi.spyOn(requestsData, 'listRequests').mockResolvedValue(list([request()]));
    renderWithProviders(<RequestsModule />, { capabilities: [CAP.REQUESTS_READ] });
    expect(await screen.findByText('Settings change requested')).toBeInTheDocument();
    expect(read).toHaveBeenLastCalledWith({ status: undefined, kind: 'asked', page: 0 });

    await userEvent.click(screen.getByRole('button', { name: 'Failed' }));
    await userEvent.selectOptions(screen.getByLabelText('Show'), 'shipments');
    await waitFor(() =>
      expect(read).toHaveBeenLastCalledWith({ status: 'failed', kind: 'shipments', page: 0 }),
    );
  });

  it('opens the unfinished task on the record and offers no decision of its own', async () => {
    vi.spyOn(requestsData, 'listRequests').mockResolvedValue(list([request()]));
    const read = mockList({
      tasks: [
        { id: 'tsk_done', status: 'completed' },
        { id: 'tsk_open', status: 'open' },
      ],
    });
    renderWithProviders(<RequestsModule />, { capabilities: [CAP.REQUESTS_READ, CAP.TASKS_READ] });
    await userEvent.click(await screen.findByText('Settings change requested'));
    await userEvent.click(await screen.findByRole('button', { name: 'Open task' }));

    expect(read).toHaveBeenCalledWith('tasks', {
      filter: { resource_type: 'settings_version', resource_id: 'stv_1' },
      page_size: 50,
    });
    expect(go).toHaveBeenCalledWith('/workflows/review-queue?focus=tsk_open');
    expect(screen.queryByRole('button', { name: /approve|reject|cancel/i })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Open run' })).toBeNull();
  });

  it('does not read without the capability, and shows a server refusal as no access', async () => {
    const read = vi
      .spyOn(requestsData, 'listRequests')
      .mockRejectedValue(new Error('Capability denied: requests.read'));
    const first = renderWithProviders(<RequestsModule />, { capabilities: [] });
    expect(screen.getByText('You do not have access to requests.')).toBeInTheDocument();
    expect(read).not.toHaveBeenCalled();
    first.unmount();

    renderWithProviders(<RequestsModule />, { capabilities: [CAP.REQUESTS_READ] });
    expect(await screen.findByText('You do not have access to requests.')).toBeInTheDocument();
  });

  it('loads the next page on demand', async () => {
    const read = vi
      .spyOn(requestsData, 'listRequests')
      .mockImplementation(async ({ page }) =>
        list(
          page === 0
            ? Array.from({ length: 100 }, (_, i) => request({ id: `evt_${i}` }))
            : [request({ id: 'evt_last' })],
          101,
        ),
      );
    renderWithProviders(<RequestsModule />, { capabilities: [CAP.REQUESTS_READ] });
    await userEvent.click(await screen.findByRole('button', { name: 'Show more' }));
    await waitFor(() => expect(read).toHaveBeenLastCalledWith({ status: undefined, kind: 'asked', page: 1 }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Show more' })).toBeNull());
  });

  it('reads in Arabic with the demo rows', async () => {
    renderWithProviders(<RequestsModule />, {
      locale: 'ar',
      capabilities: [CAP.REQUESTS_READ, CAP.TASKS_READ, CAP.WORKFLOWS_READ, CAP.OBSERVABILITY_READ],
    });
    await userEvent.click(await screen.findByText('طلب تغيير العنوان'));
    expect(await screen.findByRole('button', { name: 'فتح المهمة' })).toBeInTheDocument();
    expect(findUntranslated()).toEqual([]);
  });
});

describe('cancelling and retrying a request', () => {
  const WRITER = [CAP.REQUESTS_READ, CAP.REQUESTS_WRITE];
  const waiting = request({ event_type: 'shipment.address_change_requested', resource_type: 'shipment' });

  it('cancels a waiting request with a reason, after asking once more', async () => {
    const cancel = vi.spyOn(workData, 'cancelRequest').mockResolvedValue({ ok: true, status: 'cancelled' });
    const read = vi.spyOn(requestsData, 'listRequests').mockResolvedValue(list([waiting]));
    renderWithProviders(<RequestsModule />, { capabilities: WRITER });
    await userEvent.click(await screen.findByText('Address change requested'));
    await userEvent.click(await screen.findByRole('button', { name: 'Cancel request' }));
    expect(cancel).not.toHaveBeenCalled();
    await userEvent.type(screen.getByLabelText('Reason (optional)'), 'Asked twice');
    const reads = read.mock.calls.length;
    await userEvent.click(screen.getByRole('button', { name: 'Cancel this request' }));
    await waitFor(() => expect(read.mock.calls.length).toBeGreaterThan(reads));
    expect(cancel).toHaveBeenCalledWith('evt_1', 'Asked twice');
    expect(getToasts().map(({ message }) => message)).toContain('Request cancelled.');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('keeps the panel open and says why when a failed request cannot be tried again', async () => {
    const retry = vi
      .spyOn(workData, 'retryRequest')
      .mockResolvedValue({ ok: false, code: 'retry_limit_reached' });
    // Its work never started, so another try is possible until the limit.
    vi.spyOn(requestsData, 'listRequests').mockResolvedValue(
      list([{ ...waiting, status: 'failed', workflow_run_id: null }]),
    );
    renderWithProviders(<RequestsModule />, { capabilities: WRITER });
    await userEvent.click(await screen.findByText('Address change requested'));
    await userEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    await waitFor(() =>
      expect(getToasts()).toContainEqual(
        expect.objectContaining({
          tone: 'warn',
          message: 'It was already tried 3 times by hand. Fix the cause first.',
        }),
      ),
    );
    expect(retry).toHaveBeenCalledWith('evt_1');
    expect(screen.getByRole('button', { name: 'Try again' })).toBeEnabled();
  });

  it('says that a request whose work stopped needs a new request', async () => {
    vi.spyOn(requestsData, 'listRequests').mockResolvedValue(
      list([{ ...waiting, status: 'failed', workflow_run_id: 'run_1' }]),
    );
    renderWithProviders(<RequestsModule />, { capabilities: WRITER });
    await userEvent.click(await screen.findByText('Address change requested'));
    expect(await screen.findByText(/cannot continue from there, so make a new request/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  });

  it.each([
    ['a settings change', WRITER, 'tenant', request()],
    ['a reader', [CAP.REQUESTS_READ], 'tenant', waiting],
    ['a client account', WRITER, 'client', waiting],
    ['a finished request', WRITER, 'tenant', { ...waiting, status: 'completed' }],
  ] as const)('offers neither for %s', async (_case, capabilities, scope, row) => {
    vi.spyOn(requestsData, 'listRequests').mockResolvedValue(list([row]));
    renderWithProviders(<RequestsModule />, {
      identity: {
        capabilities: [...capabilities],
        user: { access_scope_type: scope, access_scope_id: scope === 'client' ? 'cli_1' : null },
      },
    });
    await userEvent.click(await screen.findByText(/requested$/));
    await screen.findByRole('dialog');
    expect(screen.queryByRole('button', { name: /Cancel request|Try again/ })).toBeNull();
  });
});

describe('workflows with the same steps', () => {
  it('groups equal checksums, largest first, and ignores templates without one', () => {
    const row = (id: string, steps_checksum: string | null) => ({ id, steps_checksum });
    expect(
      requestsData
        .groupSameSteps([
          row('a', 'x'),
          row('b', 'x'),
          row('c', 'y'),
          row('d', 'y'),
          row('e', 'y'),
          row('f', null),
          row('g', null),
          row('h', 'z'),
        ])
        .map((group) => group.map(({ id }) => id)),
    ).toEqual([
      ['c', 'd', 'e'],
      ['a', 'b'],
    ]);
  });

  it('opens a copy in the studio', async () => {
    renderWithProviders(<OverlapsModule />, { capabilities: [CAP.WORKFLOWS_READ] });
    await userEvent.click(await screen.findByText(/Shipment amend & cancel \(copy\)/));
    await userEvent.click((await screen.findAllByRole('button', { name: 'Open' }))[1]);
    expect(go).toHaveBeenCalledWith('/workflows/templates?template=tpl_amend_cancel_copy');
  });

  it('shows no access, a failed read and Arabic', async () => {
    const denied = renderWithProviders(<OverlapsModule />, { capabilities: [] });
    expect(screen.getByText('You do not have access to workflows.')).toBeInTheDocument();
    denied.unmount();

    const read = vi.spyOn(requestsData, 'listTemplateFingerprints').mockRejectedValue(new Error('timeout'));
    const failed = renderWithProviders(<OverlapsModule />, { capabilities: [CAP.WORKFLOWS_READ] });
    expect(await screen.findByRole('button', { name: 'Retry' })).toBeInTheDocument();
    failed.unmount();
    read.mockRestore();

    renderWithProviders(<OverlapsModule />, { locale: 'ar', capabilities: [CAP.WORKFLOWS_READ] });
    await userEvent.click(await screen.findByText(/Shipment amend & cancel \(copy\)/));
    expect(findUntranslated(document.body, ['Shipment amend & cancel', 'copy'])).toEqual([]);
  });

  it('keeps the old addresses working', () => {
    expect(resolveLegacyConsoleRoute('/workflows/overlaps')).not.toBe('/workflows/templates');
    expect(resolveLegacyConsoleRoute('/workflows/requests')).not.toBe('/workflows/review-queue');
  });
});

describe('background work', () => {
  const ALL = [CAP.INTEGRATIONS_READ, CAP.SHIPMENTS_READ, CAP.WORKFLOWS_READ];

  it('offers only the tabs the person can read', async () => {
    renderWithProviders(<HealthPage />, { capabilities: [CAP.INTEGRATIONS_READ, CAP.WORKFLOWS_READ] });
    expect(screen.queryByRole('button', { name: 'Messages' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Linked runs' }));
    expect(navigate).toHaveBeenCalledWith({ to: '/integrations/health', search: { tab: 'linked-runs' } });
  });

  it('filters failed messages on the server and opens the shipment', async () => {
    search.current = { tab: 'messages' };
    const read = vi
      .spyOn(workData, 'listWork')
      .mockResolvedValue(
        list([
          { id: 'msg_1', channel: 'sms', status: 'failed', shipment_id: 'shp_1', reason_code: 'busy' },
        ]) as never,
      );
    renderWithProviders(<HealthPage />, { capabilities: ALL });
    await screen.findByText('The provider was busy');
    await userEvent.click(screen.getByRole('button', { name: 'Failed' }));
    await waitFor(() => expect(read).toHaveBeenCalledWith('messages', { view: 'failed' }, 0));
    await userEvent.click(await screen.findByText('The provider was busy'));
    await userEvent.click(await screen.findByRole('button', { name: 'Open shipment' }));
    expect(go).toHaveBeenCalledWith('/operate/shipments?focus=shp_1&tab=comms');
  });

  it('tells a tenant when no message was sent, now that the server lists its messages', async () => {
    search.current = { tab: 'messages' };
    vi.spyOn(workData, 'listWork').mockResolvedValue(list([]) as never);
    renderWithProviders(<HealthPage />, {
      identity: { capabilities: ALL, user: { access_scope_type: 'tenant' } },
    });
    expect(await screen.findByText('No messages in the last 30 days')).toBeInTheDocument();
  });

  it('names linked runs, shows the problem and opens the first run', async () => {
    search.current = { tab: 'linked-runs' };
    renderWithProviders(<HealthPage />, { capabilities: ALL });
    await userEvent.click(await screen.findByText('Target template is inactive'));
    await userEvent.click(await screen.findByRole('button', { name: 'Open first run' }));
    expect(go).toHaveBeenCalledWith('/workflows/runs?focus=wfr_3220');
    expect(screen.queryByRole('button', { name: 'Open started run' })).toBeNull();
  });

  it.each(['messages', 'linked-runs'])('reads in Arabic: %s', async (tab) => {
    search.current = { tab };
    renderWithProviders(<HealthPage />, { locale: 'ar', capabilities: ALL });
    await screen.findAllByRole('row');
    const names = [
      'Exampleparcel KSA inbound intake',
      'NDR resolution workflow',
      'Route plan publish',
      'Shipment amend & cancel',
      'SHP',
    ];
    expect(findUntranslated(document.body, names)).toEqual([]);
  });
});
