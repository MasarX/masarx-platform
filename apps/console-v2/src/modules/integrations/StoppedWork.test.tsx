// Background work tabs: what each action sends, what a refusal says, who sees what, and Arabic.
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearToasts, getToasts } from '@/components/toastStore';
import { CAP } from '@/lib/capabilities';
import * as source from '@/lib/data-source';
import * as work from '@/lib/data-source/background-work';
import { findUntranslated } from '@/test/helpers/untranslated';
import { renderWithProviders } from '@/test/render';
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
    await userEvent.click(screen.getByRole('cell', { name: 'Labels' }));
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

describe('SystemWork controls', () => {
  const writer = [...READ, CAP.SYSTEM_WRITE, CAP.ORGANIZATIONS_READ];
  const summary: work.BackgroundWork = {
    scope: 'platform',
    checked_at: '2026-04-25T10:00:00Z',
    jobs: [],
    queues: [],
    policies: [
      {
        scope_type: 'system',
        scope_id: null,
        queue_key: 'labels',
        max_inflight: 5,
        max_per_minute: 40,
        enabled: false,
      },
    ],
  };
  const tenants = () =>
    vi
      .spyOn(source, 'ui_list_resource_complete')
      .mockResolvedValue(rows({ id: 'org_a', name: 'المؤسسة الأولى' }));

  it('filters the server read and keeps policy writes away from platform readers', async () => {
    tenants();
    const rpc = vi.spyOn(source, 'liveRpc').mockResolvedValue({ data: summary });
    show('system', [...READ, CAP.ORGANIZATIONS_READ], 'platform');
    await screen.findByText('Scheduled jobs');
    expect(screen.queryByText('Queue limits')).toBeNull();
    await userEvent.selectOptions(screen.getByLabelText('Organization'), 'org_a');
    await userEvent.selectOptions(screen.getByLabelText('Queue'), 'labels');
    await userEvent.selectOptions(screen.getByLabelText('Status'), 'dlq');
    expect(rpc).toHaveBeenCalledWith('ui_system_work_v1', {
      p_args: {
        organization_id: 'org_a',
        queue_key: 'labels',
        status: 'dlq',
      },
    });
    await userEvent.selectOptions(screen.getByLabelText('Organization'), '');
    expect(rpc).toHaveBeenCalledWith('ui_system_work_v1', { p_args: { queue_key: 'labels', status: 'dlq' } });
  });

  it('keeps tenant writers within their organization, even with directory access', async () => {
    const directory = tenants();
    vi.spyOn(work, 'readBackgroundWork').mockResolvedValue({
      ...summary,
      scope: 'organization',
      jobs: null,
      queues: [{ key: 'requests', waiting: 1, oldest_waiting_at: null, failed: 0, set_aside: 0 }],
    });
    show('system', writer);
    await screen.findByRole('cell', { name: 'Requests' });
    expect(screen.getByLabelText('Queue')).toBeVisible();
    expect(screen.queryByLabelText('Organization')).toBeNull();
    expect(screen.queryByText('Queue limits')).toBeNull();
    expect(directory).not.toHaveBeenCalled();
  });

  it('loads system defaults, requires valid limits and a reason, and retries one intent', async () => {
    vi.spyOn(work, 'readBackgroundWork').mockResolvedValue(summary);
    const act = vi
      .spyOn(work, 'systemWorkAction')
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue({ ok: true, status: 'policy_upsert_applied' });
    show('system', [...READ, CAP.SYSTEM_WRITE], 'platform');
    await userEvent.click(await screen.findByText('Queue limits'));
    const modal = within(screen.getByRole('dialog'));
    await userEvent.selectOptions(modal.getByLabelText('Queue'), 'labels');
    const save = modal.getByText('Save');
    const limit = modal.getByLabelText('Max concurrent tasks');
    expect(limit).toHaveValue(5);
    expect(modal.getByLabelText('Enable limits')).not.toBeChecked();
    fireEvent.change(modal.getByLabelText('Reason for this action'), { target: { value: '   ' } });
    await userEvent.click(save);
    fireEvent.change(modal.getByLabelText('Reason for this action'), {
      target: { value: ' slow provider ' },
    });
    fireEvent.change(limit, { target: { value: '0' } });
    await userEvent.click(save);
    expect(act).not.toHaveBeenCalled();
    fireEvent.change(limit, { target: { value: '3' } });
    await userEvent.click(save);
    await waitFor(() => expect(act).toHaveBeenCalledTimes(1));
    await userEvent.click(modal.getByText('Save'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(act).toHaveBeenCalledWith('policy_upsert', {
      ...summary.policies![0],
      max_inflight: 3,
      reason: 'slow provider',
      idempotency_key: expect.stringMatching(/^console-v2:system-work:policy_upsert:labels:/),
    });
    expect(act.mock.calls[1]).toEqual(act.mock.calls[0]);
  });

  it('switches to a tenant override in RTL without copying the system values or reason', async () => {
    tenants();
    vi.spyOn(work, 'readBackgroundWork').mockResolvedValue(summary);
    const rpc = vi
      .spyOn(source, 'liveRpc')
      .mockResolvedValue({ data: { ok: true, status: 'policy_upsert_applied' } });
    search.current = { tab: 'system' };
    renderWithProviders(<HealthPage />, {
      locale: 'ar',
      theme: 'dark',
      identity: { capabilities: writer, user: { access_scope_type: 'platform' } },
    });
    await userEvent.click(await screen.findByText('حدود قائمة الانتظار'));
    const modal = within(screen.getByRole('dialog'));
    expect(document.documentElement.dir).toBe('rtl');
    await userEvent.selectOptions(modal.getByLabelText('القائمة'), 'labels');
    fireEvent.change(modal.getByLabelText('سبب هذا الإجراء'), { target: { value: 'تعديل عام' } });
    await userEvent.selectOptions(modal.getByLabelText('تطبيق الحدود على'), 'org_a');
    expect(modal.getByLabelText('سبب هذا الإجراء')).toHaveValue('');
    expect(modal.getByLabelText('أقصى عدد للمهام المتزامنة')).toHaveValue(null);
    fireEvent.change(modal.getByLabelText('أقصى عدد للمهام المتزامنة'), { target: { value: '7' } });
    fireEvent.change(modal.getByLabelText('أقصى عدد للمهام في الدقيقة'), { target: { value: '20' } });
    fireEvent.change(modal.getByLabelText('سبب هذا الإجراء'), { target: { value: 'تقليل الضغط' } });
    await userEvent.click(modal.getByText('حفظ'));
    expect(rpc).toHaveBeenCalledWith('ui_system_work_action_v1', {
      p_args: {
        action: 'policy_upsert',
        scope_type: 'tenant',
        scope_id: 'org_a',
        queue_key: 'labels',
        max_inflight: 7,
        max_per_minute: 20,
        enabled: true,
        reason: 'تقليل الضغط',
        idempotency_key: expect.any(String),
      },
    });
  });

  it('fails closed when an action has no idempotency key', async () => {
    await expect(
      work.systemWorkAction('retry', { item_id: 'dlq-1', reason: 'operator retry' }),
    ).rejects.toThrow('systemWorkAction requires idempotency_key');
  });

  const [webhook, queued] = source.seed.background_work.dlq as work.DlqRow[];
  it('returns queued domain events only when requested', async () => {
    expect((await work.readBackgroundWork()).dlq).toEqual([webhook]);
    expect((await work.readBackgroundWork({ status: 'queued' })).dlq).toEqual([queued]);
  });
  const openActions = async () =>
    userEvent.click(await screen.findByRole('button', { name: /row actions/i }));

  it.each([undefined, null, false, true])(
    'requires explicit outbound retry eligibility (%s)',
    async (can_retry) => {
      const provider: work.DlqRow = {
        ...webhook,
        source_kind: 'outbound_call',
        queue_key: 'messages_and_calls',
        worker_name: 'outbound_worker',
        can_retry,
      };
      vi.spyOn(source, 'liveRpc').mockResolvedValue({ data: { ...summary, dlq: [provider] } });
      show('system', [...READ, CAP.SYSTEM_WRITE], 'platform');
      await openActions();
      expect(screen.getByRole('option', { name: /^Retry\b/ })).toHaveAttribute(
        'aria-disabled',
        String(can_retry !== true),
      );
    },
  );

  it.each(['retry', 'cancel'] as const)(
    'binds %s to the canonical source returned by the read RPC',
    async (action) => {
      const row: work.DlqRow = { ...(action === 'cancel' ? queued : webhook), can_retry: null };
      const rpc = vi.spyOn(source, 'liveRpc').mockImplementation(async (name, args) => {
        if (name === 'ui_system_work_action_v1') return { data: { ok: true, status: action + '_applied' } };
        if (name !== 'ui_system_work_v1') return null;
        const status = (args?.p_args as work.QueueFilter).status;
        return { data: { ...summary, dlq: action === 'retry' || status === 'queued' ? [row] : [] } };
      });
      vi.spyOn(window, 'prompt').mockReturnValue('operator reason');
      show('system', [...READ, CAP.SYSTEM_WRITE], 'platform');
      if (action === 'cancel') {
        await userEvent.selectOptions(await screen.findByLabelText('Status'), 'queued');
        expect(rpc).toHaveBeenCalledWith('ui_system_work_v1', { p_args: { status: 'queued' } });
        await screen.findByRole('region', { name: 'Queued requests' });
      }
      await openActions();
      await userEvent.click(
        screen.getByRole('option', { name: action === 'cancel' ? /^Cancel\b/ : /^Retry\b/ }),
      );
      expect(rpc).toHaveBeenCalledWith('ui_system_work_action_v1', {
        p_args: {
          action,
          item_id: row.id,
          source_id: row.source_id,
          source_kind: row.source_kind,
          organization_id: row.organization_id,
          queue_key: row.queue_key,
          reason: 'operator reason',
          idempotency_key: expect.any(String),
        },
      });
    },
  );

  it('shows the redacted DLQ projection and captures a worker pause reason', async () => {
    vi.spyOn(work, 'readBackgroundWork').mockResolvedValue({
      ...summary,
      dlq: [webhook],
      workers: [{ worker_name: 'events_worker', paused: false, reason: null }],
    });
    const act = vi
      .spyOn(work, 'systemWorkAction')
      .mockResolvedValue({ ok: true, status: 'pause_worker_applied' });
    vi.spyOn(window, 'prompt').mockReturnValue('maintenance window');
    show('system', [...READ, CAP.SYSTEM_WRITE], 'platform');
    expect(await screen.findByText('Dead-letter queue')).toBeInTheDocument();
    expect(
      screen.getByText('Details are redacted. Only operational reason and retry state are shown.'),
    ).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Pause' }));
    await waitFor(() =>
      expect(act).toHaveBeenCalledWith(
        'pause_worker',
        expect.objectContaining({
          worker_name: 'events_worker',
          reason: 'maintenance window',
          idempotency_key: expect.stringMatching(/^console-v2:system-work:pause_worker:events_worker:/),
        }),
      ),
    );
  });
});
