// The queue's times, views, keys and phone layout.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/render';
import { findUntranslated } from '@/test/helpers/untranslated';
import * as apiMod from '@/lib/api';
import { ReviewQueueModule } from './review-queue';
import { ownViewKey } from '@/test/helpers/saved-view';

vi.mock('@/lib/supabase', () => ({ getSupabaseClient: () => null }));

const DAY = 86_400_000;
const CAPS = ['tasks.read', 'tasks.write', 'tasks.complete', 'audit_log.read', 'console_metadata.read'];

function task(id: string, patch: Record<string, unknown> = {}) {
  return {
    id,
    task_id: id.toUpperCase(),
    task_type: 'dispatch_exception_review',
    status: 'open',
    queue: 'ndr',
    priority: 'high',
    assigned_to: null,
    created_at: new Date(Date.now() - 300 * DAY).toISOString(),
    ...patch,
  };
}

const TASKS = [
  // 90 seconds keeps the whole-minute text steady while the test runs.
  task('tsk-soon', { sla_due_at: new Date(Date.now() + 2 * 3_600_000 + 90_000).toISOString() }),
  task('tsk-old', { sla_due_at: new Date(Date.now() - 243 * DAY - 6 * 3_600_000 - 90_000).toISOString() }),
  task('tsk-done', { status: 'completed', sla_due_at: new Date(Date.now() - DAY).toISOString() }),
];

async function mount(locale: 'en' | 'ar' = 'en', capabilities = CAPS) {
  const view = renderWithProviders(<ReviewQueueModule />, { locale, capabilities });
  await screen.findByTestId('wf-rq-search');
  return view;
}

const row = (id: string) => document.querySelector(`[role="listitem"][aria-label*="${id}"]`) as HTMLElement;
const viewButton = (index: number) =>
  document.querySelectorAll<HTMLButtonElement>('.wf-rq-filterchip:not(.wf-rq-filterchip--saved)')[index]!;

describe('Review queue layout', () => {
  beforeEach(() => {
    localStorage.clear();
    window.history.pushState(null, '', '/workflows/review-queue');
    vi.spyOn(apiMod, 'listTasks').mockResolvedValue(TASKS as never);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it('shows short times, and no lateness on a finished task', async () => {
    const user = userEvent.setup();
    await mount();
    await user.click(screen.getByRole('button', { name: /^All/ }));
    expect(row('TSK-OLD')).toHaveTextContent('243d 6h late');
    expect(row('TSK-SOON')).toHaveTextContent('2h 1m left');
    expect(row('TSK-DONE')).not.toHaveTextContent('late');
    expect(document.body.textContent).not.toMatch(/\d{4,}m\b/);
  });

  it('ticks the countdowns without rendering the list again, until a task passes its due time', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      const due = new Date(Date.now() + 200_000).toISOString();
      vi.mocked(apiMod.listTasks).mockResolvedValue([task('tsk-tick', { sla_due_at: due })] as never);
      vi.spyOn(apiMod, 'lookupRow');
      await mount();
      await user.click(screen.getByRole('button', { name: /^All/ }));
      await act(() => vi.advanceTimersByTimeAsync(2000));
      const drawn = () =>
        vi.mocked(apiMod.lookupRow).mock.calls.filter(([category]) => category === 'task_priority').length;
      const before = drawn();
      expect(before).toBeGreaterThan(0);
      expect(row('TSK-TICK')).toHaveTextContent('3m left');
      await act(() => vi.advanceTimersByTimeAsync(100_000));
      expect(row('TSK-TICK')).toHaveTextContent('1m left');
      expect(drawn()).toBe(before);
      expect(viewButton(2)).toHaveTextContent('0');
      await act(() => vi.advanceTimersByTimeAsync(110_000));
      expect(row('TSK-TICK')).toHaveTextContent('late');
      expect(viewButton(2)).toHaveTextContent('1');
    } finally {
      vi.useRealTimers();
    }
  });

  it('claims the unassigned task that is due first', async () => {
    const user = userEvent.setup();
    const assign = vi.spyOn(apiMod, 'assign_task_v1').mockImplementation(
      async (args) =>
        ({
          task_id: args.task_id,
          task_event_id: 'tev_1',
          task: { ...task(args.task_id), assigned_to: args.assigned_to },
        }) as never,
    );
    await mount();
    await user.click(screen.getByRole('button', { name: 'Claim next' }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith(expect.objectContaining({ task_id: 'tsk-old' })));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /Assigned to me/ })).toHaveAttribute('aria-pressed', 'true'),
    );
    expect(row('TSK-OLD')).toHaveAttribute('aria-current', 'true');
  });

  it('reads the queue again before "Claim next", so a colleague keeps their task', async () => {
    const user = userEvent.setup();
    const assign = vi.spyOn(apiMod, 'assign_task_v1').mockRejectedValue(new Error('stop here'));
    await mount();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Claim next' })).toBeEnabled());
    vi.mocked(apiMod.listTasks).mockResolvedValue(
      TASKS.map((row) => (row.id === 'tsk-old' ? { ...row, assigned_to: 'usr_other' } : row)) as never,
    );
    await user.click(screen.getByRole('button', { name: 'Claim next' }));
    await waitFor(() =>
      expect(assign).toHaveBeenCalledWith(expect.objectContaining({ task_id: 'tsk-soon' })),
    );
  });

  it('gates each action on the permission the server asks for', async () => {
    const user = userEvent.setup();
    const assign = vi.spyOn(apiMod, 'assign_task_v1');
    const transition = vi.spyOn(apiMod, 'transition_task_v1').mockRejectedValue(new Error('stop here'));
    // transition_task_v1 needs tasks.complete; assign_task_v1 needs tasks.write.
    await mount('en', ['tasks.read', 'tasks.complete', 'console_metadata.read']);
    await user.click(screen.getByRole('button', { name: /^All/ }));
    await user.click(row('TSK-SOON'));
    const actions = document.querySelectorAll<HTMLButtonElement>('.wf-rq-action');
    expect(actions.length).toBeGreaterThan(0);
    actions.forEach((action) => expect(action).toBeEnabled());
    expect(screen.getByRole('button', { name: /Claim next/ })).toBeDisabled();
    await user.keyboard('c');
    expect(assign).not.toHaveBeenCalled();
    await user.keyboard('e');
    await waitFor(() => expect(transition).toHaveBeenCalledWith('tsk-soon', expect.anything()));
  });

  it('turns the task actions off without tasks.complete, and by key on a finished task', async () => {
    const user = userEvent.setup();
    const transition = vi.spyOn(apiMod, 'transition_task_v1');
    const view = await mount('en', ['tasks.read', 'tasks.write', 'console_metadata.read']);
    await user.click(screen.getByRole('button', { name: /^All/ }));
    await user.click(row('TSK-SOON'));
    document
      .querySelectorAll<HTMLButtonElement>('.wf-rq-action')
      .forEach((action) => expect(action).toBeDisabled());
    await user.keyboard('e1');
    view.unmount();
    await mount();
    await user.click(screen.getByRole('button', { name: /^All/ }));
    await user.click(row('TSK-DONE'));
    await user.keyboard('es1');
    expect(transition).not.toHaveBeenCalled();
  });

  it('lists a task past its due time as late, even without a created time', async () => {
    const user = userEvent.setup();
    vi.mocked(apiMod.listTasks).mockResolvedValue([{ ...TASKS[1], created_at: null }] as never);
    await mount();
    await user.click(await screen.findByRole('button', { name: /^Late/ }));
    expect(row('TSK-OLD')).toBeInTheDocument();
  });

  it('leaves browser shortcuts and open pickers alone', async () => {
    const user = userEvent.setup();
    const assign = vi.spyOn(apiMod, 'assign_task_v1');
    const transition = vi.spyOn(apiMod, 'transition_task_v1');
    await mount();
    await user.click(screen.getByRole('button', { name: /^All/ }));
    await user.keyboard('{Control>}c{/Control}');
    await user.click(screen.getByRole('button', { name: /Save view/ }));
    const cancel = within(await screen.findByRole('dialog')).getByRole('button', { name: 'Cancel' });
    cancel.focus();
    await user.keyboard('ce');
    expect(assign).not.toHaveBeenCalled();
    expect(transition).not.toHaveBeenCalled();
  });

  it('removes a saved view with a button', async () => {
    localStorage.setItem(
      ownViewKey('review-queue'),
      JSON.stringify([{ id: 'v1', label: 'Mine late', filter: 'breach', search: '', createdAt: 1 }]),
    );
    const user = userEvent.setup();
    await mount();
    await user.click(screen.getByRole('button', { name: 'Remove view Mine late' }));
    expect(screen.queryByRole('button', { name: 'Mine late' })).not.toBeInTheDocument();
  });

  it('shows the list or the task on a narrow screen', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query.includes('max-width'),
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      addListener: () => undefined,
      removeListener: () => undefined,
    }));
    const user = userEvent.setup();
    await mount();
    await user.click(screen.getByRole('button', { name: /^All/ }));
    expect(screen.queryByRole('region', { name: 'Open task' })).not.toBeInTheDocument();
    await user.click(row('TSK-SOON'));
    expect(screen.getByRole('region', { name: 'Open task' })).toBeVisible();
    expect(screen.getByTestId('wf-rq-search')).not.toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Back to list' }));
    expect(screen.getByTestId('wf-rq-search')).toBeVisible();
  });

  it('reads in Arabic, with no English words or saved codes', async () => {
    const user = userEvent.setup();
    await mount('ar');
    await user.click(viewButton(4));
    await user.click(row('TSK-SOON'));
    const detail = document.querySelector('.wf-rq-detail') as HTMLElement;
    expect(detail).toHaveTextContent('مشكلة توصيل');
    expect(detail).toHaveTextContent('متبقٍ');
    const ids = ['TSK-SOON', 'TSK-OLD'];
    const roots = [detail, row('TSK-OLD'), screen.getByTestId('wf-rq-keys')];
    expect(roots.flatMap((root) => findUntranslated(root, ids))).toEqual([]);
  });
});
