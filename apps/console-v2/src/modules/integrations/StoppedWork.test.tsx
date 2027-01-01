// Background work tabs: what each action sends, what a refusal says, who sees what, and Arabic.
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearToasts, getToasts } from '@/components/toastStore';
import { CAP } from '@/lib/capabilities';
import * as source from '@/lib/data-source';
import * as work from '@/lib/data-source/background-work';
import { findUntranslated } from '@/test/helpers/untranslated';
import { renderWithProviders } from '@/test/render';
import { IdentityProvider } from '@/lib/identity';
import {
  enqueueClientDeliveryReplay,
  readClientDeliveryDetail,
  readClientDeliveryReplayJob,
} from '@/lib/data-source/client-delivery';
import { EventsList } from './StoppedWork';
import { HealthPage } from './health-page';
import { scheduleWords } from './SystemWork';

const { go, search } = vi.hoisted(() => ({
  go: vi.fn(),
  search: { current: {} as Record<string, unknown> },
}));
vi.mock('@/lib/useConsoleNavigator', () => ({ useConsoleNavigator: () => go }));
vi.mock('@/hooks/useScopedSearch', () => ({ useScopedSearch: () => search.current }));
vi.mock('@tanstack/react-router', async (original) => ({
  ...(await original<typeof import('@tanstack/react-router')>()),
  useNavigate: () => vi.fn(),
}));

const READ: string[] = [
  CAP.INTEGRATIONS_READ,
  CAP.SHIPMENTS_READ,
  CAP.WEBHOOKS_READ,
  CAP.LABELS_READ,
  CAP.ROUTES_WRITE,
  CAP.OBSERVABILITY_READ,
];
const show = (tab: string, capabilities = READ, scope: 'tenant' | 'client' | 'platform' = 'tenant') => {
  search.current = { tab };
  return renderWithProviders(<HealthPage />, {
    identity: {
      capabilities,
      user: { access_scope_type: scope, access_scope_id: scope === 'client' ? 'cli_1' : null },
    },
  });
};
const rows = (...list: Array<Record<string, unknown>>) => ({ rows: list, total: list.length }) as never;

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  clearToasts();
  go.mockReset();
});

describe('server calls', () => {
  it.each([
    [() => work.sendMessageAgain('m1'), 'ui_send_message_again_v1', { message_id: 'm1' }],
    [() => work.retryEvent('d1'), 'ui_retry_webhook_delivery_v1', { delivery_id: 'd1' }],
    [() => work.retryLabel('l1'), 'ui_requeue_label_job_v1', { label_job_id: 'l1' }],
    [() => work.cancelRequest('r1', ' '), 'ui_cancel_request_v1', { request_id: 'r1' }],
    [() => work.cancelRequest('r1', ' Late '), 'ui_cancel_request_v1', { request_id: 'r1', reason: 'Late' }],
    [() => work.retryRequest('r1'), 'ui_retry_request_v1', { request_id: 'r1' }],
  ])('sends the row to its own function (%#)', async (act, rpc, p_args) => {
    const call = vi.spyOn(source, 'liveRpc').mockResolvedValue({ data: { ok: true, status: 'waiting' } });
    await expect(act()).resolves.toEqual({ ok: true, status: 'waiting' });
    expect(call).toHaveBeenCalledWith(rpc, { p_args });
  });

  it('passes a refusal on and does not treat an empty answer as success', async () => {
    const call = vi
      .spyOn(source, 'liveRpc')
      .mockResolvedValueOnce({ data: { ok: false, error: { code: 'retry_limit_reached' } } });
    await expect(work.retryEvent('d1')).resolves.toEqual({ ok: false, code: 'retry_limit_reached' });
    call.mockResolvedValueOnce({ data: null });
    await expect(work.retryEvent('d1')).rejects.toThrow('no outcome');
  });

  it('asks for one page of the chosen view', async () => {
    const call = vi
      .spyOn(source, 'liveRpc')
      .mockResolvedValue({ data: { rows: [], total: 0, limit: 100, offset: 200 } });
    await work.listWork('events', { direction: 'received', view: 'failed' }, 2);
    expect(call).toHaveBeenCalledWith('ui_list_webhook_deliveries_v1', {
      p_args: { direction: 'received', view: 'failed', limit: 100, offset: 200 },
    });
  });
});

describe('messages', () => {
  const failed = { id: 'm1', channel: 'sms', status: 'failed', shipment_id: 's1', can_send_again: true };

  it('sends a failed message again and reads the list again', async () => {
    const read = vi.spyOn(work, 'listWork').mockResolvedValue(rows(failed));
    const send = vi.spyOn(work, 'sendMessageAgain').mockResolvedValue({ ok: true, status: 'queued' });
    show('messages', [...READ, CAP.COMMS_WRITE]);
    await userEvent.click(await screen.findByText('SMS'));
    await userEvent.click(await screen.findByRole('button', { name: 'Send again' }));
    await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    expect(send).toHaveBeenCalledWith('m1');
    expect(getToasts().map(({ message }) => message)).toEqual(['Queued to send again.']);
  });

  it('says that the policy does not allow it', async () => {
    vi.spyOn(work, 'listWork').mockResolvedValue(rows(failed));
    vi.spyOn(work, 'sendMessageAgain').mockResolvedValue({
      ok: false,
      code: 'comms_operator_initiated_disabled',
    });
    show('messages', [...READ, CAP.COMMS_WRITE]);
    await userEvent.click(await screen.findByText('SMS'));
    await userEvent.click(await screen.findByRole('button', { name: 'Send again' }));
    await waitFor(() =>
      expect(getToasts()).toContainEqual(
        expect.objectContaining({
          tone: 'warn',
          message: 'The communication policy does not allow manual messages.',
        }),
      ),
    );
  });

  it('locks sending without the capability, and offers nothing for a message that cannot be repeated', async () => {
    vi.spyOn(work, 'listWork').mockResolvedValue(
      rows(failed, { id: 'm2', channel: 'email', status: 'failed', can_send_again: false }),
    );
    show('messages');
    await userEvent.click(await screen.findByText('SMS'));
    expect((await screen.findByText('Send again')).closest('button')).toBeDisabled();
    await userEvent.keyboard('{Escape}');
    await userEvent.click(await screen.findByText('Email'));
    expect(await screen.findByText(/cannot be sent again/)).toBeInTheDocument();
    expect(screen.queryByText('Send again')).toBeNull();
  });
});

describe('events, labels and driver actions', () => {
  it('retries a failed event and opens a received one in the intake screen', async () => {
    const retry = vi.spyOn(work, 'retryEvent').mockResolvedValue({ ok: true, status: 'waiting' });
    vi.spyOn(work, 'listWork').mockImplementation(async (_list, { direction }) =>
      direction === 'sent'
        ? rows({ id: 'd1', direction, name: 'Shop', status: 'failed', response_code: 503, can_retry: true })
        : rows({ id: 'w1', direction, name: 'Store', status: 'failed', response_code: 422 }),
    );
    show('events', [...READ, CAP.WEBHOOKS_WRITE]);
    await userEvent.click(await screen.findByText('Shop'));
    await userEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(retry).toHaveBeenCalledWith('d1');

    await userEvent.click(screen.getByRole('button', { name: 'Received' }));
    await userEvent.click(await screen.findByText('Store'));
    expect(screen.queryByText('Try again')).toBeNull();
    await userEvent.click(await screen.findByRole('button', { name: 'Open event' }));
    expect(go).toHaveBeenCalledWith('/integrations/intake?inbox_id=w1');
  });

  it('restarts a stopped label', async () => {
    const retry = vi.spyOn(work, 'retryLabel').mockResolvedValue({ ok: true, status: 'waiting' });
    vi.spyOn(work, 'listWork').mockResolvedValue(
      rows({ id: 'l1', label_type: 'shipping', status: 'stopped', can_retry: true }),
    );
    show('labels', [...READ, CAP.LABELS_REPRINT]);
    await userEvent.click(await screen.findByText('Shipping label'));
    await userEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(retry).toHaveBeenCalledWith('l1'));
  });

  it('lists refused driver actions in words, without a retry', async () => {
    show('driver');
    await userEvent.click(await screen.findByText('Delivery proof'));
    const panel = await screen.findByRole('dialog');
    expect(within(panel).getByText('The record had already changed')).toBeInTheDocument();
    expect(within(panel).queryByText('Try again')).toBeNull();
  });

  it('shows a server refusal as no access', async () => {
    vi.spyOn(work, 'listWork').mockRejectedValue(new Error('Capability denied: labels.read'));
    show('labels');
    expect(await screen.findByText('You do not have access to labels.')).toBeInTheDocument();
  });
});

describe('queues', () => {
  it('gives an organization its queues only, and opens the list behind one', async () => {
    vi.spyOn(work, 'readBackgroundWork').mockResolvedValue({
      scope: 'organization',
      checked_at: '2026-04-25T10:00:00Z',
      queues: [{ key: 'labels', waiting: 1000, oldest_waiting_at: null, failed: 2, set_aside: 0 }],
      jobs: null,
    });
    show('system');
    expect(await screen.findByText('1,000+')).toBeInTheDocument();
    expect(screen.queryByText('Scheduled jobs')).toBeNull();
    await userEvent.click(screen.getByText('Labels'));
    expect(go).toHaveBeenCalledWith('/integrations/health?tab=labels');
  });

  it('shows platform staff the scheduled jobs', async () => {
    show('system', READ, 'platform');
    expect(await screen.findByText('Send messages and events')).toBeInTheDocument();
    expect(screen.getByText('Late')).toBeInTheDocument();
  });

  it('hides queues and driver actions from client accounts', () => {
    show('system', READ, 'client');
    expect(screen.getByRole('button', { name: 'Events' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Queues' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Driver app' })).toBeNull();
  });

  it.each([
    [{ interval_seconds: 300 }, { key: 'minutes', n: 5 }],
    [{ schedule: '*/1 * * * *' }, { key: 'minute' }],
    [{ schedule: '4-59/10 * * * *' }, { key: 'minutes', n: 10 }],
    [{ schedule: '17 * * * *' }, { key: 'hour' }],
    [{ schedule: '0 2 * * *' }, { key: 'day' }],
    [{ schedule: '0 0 * * 1' }, { key: 'week' }],
    [{ schedule: '0 1 1 * *' }, { key: 'month' }],
    [{ schedule: 'soon' }, null],
  ])('reads the schedule %j', (job, words) => expect(scheduleWords(job)).toEqual(words));
});

it.each(['messages', 'events', 'labels', 'driver', 'system'])(
  'reads in Arabic with demo rows: %s',
  async (tab) => {
    search.current = { tab };
    renderWithProviders(<HealthPage />, {
      locale: 'ar',
      identity: { capabilities: READ, user: { access_scope_type: 'platform' } },
    });
    const [, row] = await screen.findAllByRole('row');
    expect(findUntranslated(document.body, ['SHP'])).toEqual([]);
    if (tab === 'system') return;
    await userEvent.click(within(row).getAllByRole('cell')[0]);
    await screen.findByRole('dialog');
    expect(findUntranslated(document.body, ['SHP'])).toEqual([]);
  },
);

describe('client delivery inspection and replay', () => {
  const write = [...READ, CAP.WEBHOOKS_WRITE];
  const event = { id: 'one', direction: 'sent', status: 'failed', name: 'Shop', can_retry: true };
  const outbound = { delivery_id: 'one', direction: 'outbound' } as const;
  const detail = { ...outbound, organization_id: 'org', client_id: 'client', status: 'permanently_failed' };
  const queued = { data: { ok: true, job_id: 'job', status: 'queued' } };
  const list = (client = 'client', caps = write, tenant = 'org') => (
    <IdentityProvider
      mockValue={{
        capabilities: caps,
        scope: { tenant: { id: tenant, rank: 2 } },
        user: { access_scope_type: 'client', access_scope_id: client },
      }}
    >
      <EventsList />
    </IdentityProvider>
  );
  const pick = async (id: string) => userEvent.click(await screen.findByLabelText('Select delivery ' + id));
  const submit = async () => userEvent.click(await screen.findByRole('button', { name: 'Replay selected' }));
  const inspect = async () => {
    await userEvent.click(await screen.findByText('Shop'));
    await userEvent.click(await screen.findByText('Inspect delivery'));
  };

  it('uses the scoped detail RPC, origin only and redacted request, response and timeline for readers', async () => {
    vi.spyOn(work, 'listWork').mockResolvedValue(rows(event));
    const privateValue = crypto.randomUUID();
    const call = vi.spyOn(source, 'liveRpc').mockResolvedValue({
      data: {
        ok: true,
        delivery: {
          ...detail,
          request_url: 'https://example.test/' + privateValue,
          request_headers: { Authorization: privateValue },
          request_body: { nested: [{ token: privateValue }] },
          response_headers: { Cookie: privateValue },
          response_body: { safe: 'ack', password: privateValue },
          attempt_timeline: [{ attempt: 1, code: 'Bearer ' + privateValue }],
        },
      },
    });
    renderWithProviders(list('client', READ));
    expect(await screen.findByText('Shop')).toBeInTheDocument();
    expect(screen.queryByLabelText('Select delivery one')).toBeNull();
    await inspect();
    expect(await screen.findByText('https://example.test')).toBeInTheDocument();
    expect(document.body).toHaveTextContent('ack');
    expect(document.body).not.toHaveTextContent(privateValue);
    expect(screen.queryByText('Replay delivery')).toBeNull();
    expect(call).toHaveBeenCalledWith('ui_get_client_delivery_detail_v1', { p_args: outbound });
  });

  it('rejects stale scope, unsuccessful envelopes, missing RPCs and unexpected job items', async () => {
    const rpc = vi
      .spyOn(source, 'liveRpc')
      .mockResolvedValueOnce({ data: { ok: true, delivery: detail } })
      .mockResolvedValueOnce({ data: { ok: false, job_id: 'wrong', status: 'queued' } })
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        data: {
          ok: true,
          job: {
            id: 'job',
            status: 'completed',
            total_items: 1,
            processed_items: 1,
            items: [{ ...outbound, delivery_id: 'other', outcome: 'success' }],
          },
        },
      });
    await expect(readClientDeliveryDetail(outbound, 'org', 'other')).rejects.toThrow('unavailable');
    await expect(enqueueClientDeliveryReplay([outbound], 'key')).rejects.toThrow('not accepted');
    await expect(readClientDeliveryReplayJob('job', [outbound])).rejects.toThrow('unavailable');
    await expect(readClientDeliveryReplayJob('job', [outbound])).rejects.toThrow('unavailable');
    await expect(
      enqueueClientDeliveryReplay(
        Array.from({ length: 101 }, (_, i) => ({ ...outbound, delivery_id: String(i) })),
        'key',
      ),
    ).rejects.toThrow('Invalid');
    expect(rpc).toHaveBeenCalledTimes(4);
  });

  it('deduplicates by direction and ID, including over the wire', async () => {
    const rpc = vi.spyOn(source, 'liveRpc').mockResolvedValue(queued);
    await enqueueClientDeliveryReplay([outbound, outbound], 'key');
    expect(rpc).toHaveBeenCalledExactlyOnceWith('client_delivery_replay_enqueue_v1', {
      p_args: { items: [outbound], idempotency_key: 'key' },
    });
  });

  it('polls one mixed job until completion and shows every outcome without resending', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const read = vi.spyOn(work, 'listWork').mockImplementation(async (_list, { direction }) => {
      const row = { ...event, direction, can_retry: direction === 'sent' };
      return rows(row, { ...row, id: 'two' });
    });
    const items = [outbound, { ...outbound, delivery_id: 'two' }];
    const batch = [...items, ...items.map((item) => ({ ...item, direction: 'inbound' }))];
    const job = { id: 'job', total_items: 4 };
    show('events', write);
    await pick('one');
    await pick('two');
    await userEvent.click(screen.getByRole('button', { name: 'Received' }));
    await pick('one');
    await pick('two');
    const call = vi
      .spyOn(source, 'liveRpc')
      .mockResolvedValueOnce(queued)
      .mockResolvedValueOnce({
        data: {
          ok: true,
          job: {
            ...job,
            status: 'running',
            processed_items: 1,
            items: batch.map((item, i) => ({ ...item, outcome: i === 0 ? 'success' : null })),
          },
        },
      })
      .mockResolvedValueOnce({
        data: {
          ok: true,
          job: {
            ...job,
            status: 'completed',
            processed_items: 4,
            items: batch.map((item, i) => ({
              ...item,
              outcome: ['success', 'conflict', 'skipped', 'failed'][i],
            })),
          },
        },
      });
    await submit();
    expect(await screen.findByText(/Processed 1/)).toBeInTheDocument();
    expect(call).toHaveBeenNthCalledWith(1, 'client_delivery_replay_enqueue_v1', {
      p_args: { items: batch, idempotency_key: expect.any(String) },
    });
    expect(call).toHaveBeenNthCalledWith(2, 'ui_get_client_delivery_replay_job_v1', {
      p_args: { job_id: 'job' },
    });
    await act(() => vi.advanceTimersByTimeAsync(10000));
    expect(await screen.findByText(/Processed 4/)).toBeInTheDocument();
    const results = screen.getByRole('region', { name: 'Replay job' });
    expect(
      within(results)
        .getAllByRole('listitem')
        .map((x) => x.textContent?.trim()),
    ).toEqual([
      'Sent one · Requeued',
      'Sent two · Conflict',
      'Received one · Skipped',
      'Received two · Failed',
    ]);
    await act(() => vi.advanceTimersByTimeAsync(60000));
    expect(call).toHaveBeenCalledTimes(3);
    expect(read).toHaveBeenCalledTimes(3);
  });

  it('blocks unsafe sent deliveries and honors catalog retry refusals in the drawer', async () => {
    vi.spyOn(work, 'listWork').mockResolvedValue(
      rows(
        { ...event, retry_block_reason: 'webhook_destination_inactive' },
        { ...event, id: 'two', name: 'Other', can_retry: false },
        { ...event, id: 'three', name: 'Waiting', status: 'retrying' },
      ),
    );
    show('events', write);
    await screen.findByText('Shop');
    expect(screen.queryByLabelText(/Select delivery/)).toBeNull();
    await userEvent.click(screen.getByText('Shop'));
    expect(await screen.findByText('The destination is inactive or paused.')).toBeInTheDocument();
    expect(screen.queryByText('Try again')).toBeNull();
  });

  it('keeps the key after an uncertain enqueue and retries denied reads without another write', async () => {
    vi.spyOn(work, 'listWork').mockResolvedValue(rows(event));
    show('events', write);
    await pick('one');
    const call = vi
      .spyOn(source, 'liveRpc')
      .mockRejectedValueOnce(new Error('private problem'))
      .mockResolvedValueOnce(queued)
      .mockRejectedValueOnce(new Error('Capability denied: private problem'))
      .mockResolvedValueOnce({
        data: {
          ok: true,
          job: {
            id: 'job',
            status: 'cancelled',
            total_items: 1,
            processed_items: 0,
            items: [{ ...outbound, outcome: null }],
          },
        },
      })
      .mockResolvedValueOnce(queued)
      .mockResolvedValueOnce(null);
    await submit();
    await screen.findByText(/Replay unconfirmed/);
    await submit();
    await screen.findByText('You do not have access to events.');
    expect(document.body).not.toHaveTextContent('private problem');
    expect(call.mock.calls[0]).toEqual(call.mock.calls[1]);
    await userEvent.click(screen.getByText('Check progress'));
    await userEvent.click(await screen.findByText('Dismiss results'));
    await pick('one');
    await submit();
    await screen.findByText(/Progress unavailable/);
    expect(call.mock.calls[4][1]).not.toEqual(call.mock.calls[0][1]);
    expect(call.mock.calls.map(([rpc]) => rpc).filter((rpc) => rpc.includes('enqueue'))).toHaveLength(3);
  });

  it('pauses automatic reads after five minutes, supports manual refresh and stops on scope change', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    vi.spyOn(work, 'listWork').mockResolvedValue(rows(event));
    const view = renderWithProviders(list());
    await pick('one');
    const job = {
      id: 'job',
      status: 'queued',
      total_items: 1,
      processed_items: 0,
      items: [{ ...outbound, outcome: null }],
    };
    const rpc = vi
      .spyOn(source, 'liveRpc')
      .mockResolvedValueOnce(queued)
      .mockResolvedValue({ data: { ok: true, job } });
    await submit();
    await screen.findByText(/Processed 0/);
    await act(() => vi.advanceTimersByTimeAsync(360000));
    await screen.findByText(/Automatic updates paused/);
    expect(rpc).toHaveBeenCalledTimes(32);
    await userEvent.click(screen.getByText('Check progress'));
    expect(rpc).toHaveBeenCalledTimes(33);
    view.rerender(list('next'));
    expect(screen.queryByText('Replay job')).toBeNull();
  });

  it('inspects and replays a received failure in Arabic with the inbound contract', async () => {
    vi.spyOn(work, 'listWork').mockImplementation(async (_, { direction }) =>
      direction === 'sent' ? rows() : rows({ ...event, direction, can_retry: false }),
    );
    renderWithProviders(list(), { locale: 'ar' });
    await userEvent.click(screen.getByRole('button', { name: 'المستلمة' }));
    await userEvent.click(await screen.findByText('Shop'));
    const inbound = { ...outbound, direction: 'inbound' };
    const rpc = vi
      .spyOn(source, 'liveRpc')
      .mockResolvedValueOnce({
        data: { ok: true, delivery: { ...detail, ...inbound, status: 'dead_letter' } },
      })
      .mockResolvedValueOnce(queued)
      .mockResolvedValueOnce(null);
    await userEvent.click(await screen.findByText('فحص التسليم'));
    await userEvent.click(await screen.findByRole('button', { name: 'إعادة تسليم' }));
    await screen.findByText(/تعذر عرض التقدم/);
    expect(document.documentElement.dir).toBe('rtl');
    expect(rpc).toHaveBeenNthCalledWith(1, 'ui_get_client_delivery_detail_v1', { p_args: inbound });
    expect(rpc).toHaveBeenNthCalledWith(2, 'client_delivery_replay_enqueue_v1', {
      p_args: { items: [inbound], idempotency_key: expect.any(String) },
    });
  });

  it('does not fetch without read access and hides the detail when the RPC denies it', async () => {
    const read = vi.spyOn(work, 'listWork').mockResolvedValue(rows(event));
    const view = renderWithProviders(list('client', [CAP.WEBHOOKS_WRITE]));
    expect(read).not.toHaveBeenCalled();
    view.rerender(list());
    await userEvent.click(await screen.findByText('Shop'));
    const rpc = vi
      .spyOn(source, 'liveRpc')
      .mockRejectedValue(new Error('Capability denied: internal detail'));
    await userEvent.click(await screen.findByText('Inspect delivery'));
    await waitFor(() => expect(document.querySelector('.state--denied')).toBeInTheDocument());
    expect(rpc).toHaveBeenCalledExactlyOnceWith('ui_get_client_delivery_detail_v1', { p_args: outbound });
    expect(document.body).not.toHaveTextContent('internal detail');
    expect(screen.queryByText('Replay delivery')).toBeNull();
  });

  it('drops selection on client changes and ignores late detail after tenant changes', async () => {
    vi.spyOn(work, 'listWork').mockResolvedValue(rows(event));
    let resolve!: (response: { data: unknown }) => void;
    const response = new Promise<{ data: unknown }>((done) => {
      resolve = done;
    });
    vi.spyOn(source, 'liveRpc').mockReturnValue(response);
    const view = renderWithProviders(list());
    await pick('one');
    view.rerender(list('other'));
    expect(screen.queryByText('Replay selected')).toBeNull();
    await inspect();
    view.rerender(list('other', write, 'next'));
    await act(async () =>
      resolve({
        data: { ok: true, delivery: { ...detail, client_id: 'other', request_body: 'late' } },
      }),
    );
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.body).not.toHaveTextContent('late');
  });
});
