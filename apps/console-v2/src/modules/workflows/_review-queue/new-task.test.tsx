import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/render';
import * as source from '@/lib/data-source/manual-tasks';
import ar from '@/lib/seed-raw/i18n/areas/ar/manual-tasks';
import en from '@/lib/seed-raw/i18n/areas/en/manual-tasks';
import { NewTaskDrawer } from './new-task';
import { ReturnToQueue } from './return-to-queue';

const words = en.manualTasks;
const people = [{ id: 'usr_1', name: 'Sample Person' }];

describe('NewTaskDrawer', () => {
  afterEach(() => vi.restoreAllMocks());

  it('sends what the person filled in', async () => {
    const create = vi.spyOn(source, 'createManualTask').mockResolvedValue('tsk_new');
    const onCreated = vi.fn();
    renderWithProviders(<NewTaskDrawer people={people} onClose={() => {}} onCreated={onCreated} />);
    const save = await screen.findByRole('button', { name: words.create });
    expect(save).toBeDisabled();
    await userEvent.type(await screen.findByLabelText(words.title), 'Call the depot');
    await userEvent.selectOptions(screen.getByLabelText(words.priority), words.priorities.high);
    await userEvent.selectOptions(screen.getByLabelText(words.assignee), 'usr_1');
    await userEvent.click(save);
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith('tsk_new'));
    expect(create.mock.calls[0]![0]).toMatchObject({
      taskType: 'general_task',
      subject: 'Call the depot',
      priority: 50,
      assignedTo: 'usr_1',
      queue: undefined,
      idempotencyKey: expect.any(String),
    });
  });

  it('keeps the same key when a failed save is tried again', async () => {
    const create = vi
      .spyOn(source, 'createManualTask')
      .mockRejectedValue(new Error('manual_task_assignee_forbidden'));
    renderWithProviders(<NewTaskDrawer people={people} onClose={() => {}} onCreated={() => {}} />);
    await userEvent.type(await screen.findByLabelText(words.title), 'Call the depot');
    await userEvent.click(screen.getByRole('button', { name: words.create }));
    expect(await screen.findByRole('alert')).toHaveTextContent(words.errors.manual_task_assignee_forbidden);
    await userEvent.click(screen.getByRole('button', { name: words.create }));
    await waitFor(() => expect(create).toHaveBeenCalledTimes(2));
    expect(create.mock.calls[1]![0].idempotencyKey).toBe(create.mock.calls[0]![0].idempotencyKey);
  });

  it('says so when the server refuses the form', async () => {
    vi.spyOn(source, 'readManualTaskOptions').mockRejectedValue(new Error('manual_task_forbidden'));
    renderWithProviders(<NewTaskDrawer people={people} onClose={() => {}} onCreated={() => {}} />);
    expect(await screen.findByText(words.errors.forbidden)).toBeInTheDocument();
  });

  it('reads in Arabic', async () => {
    renderWithProviders(<NewTaskDrawer people={people} onClose={() => {}} onCreated={() => {}} />, {
      locale: 'ar',
    });
    expect(await screen.findByLabelText(ar.manualTasks.title)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: ar.manualTasks.create })).toBeInTheDocument();
    expect(screen.queryByText('General task')).toBeNull();
  });
});

describe('ReturnToQueue', () => {
  afterEach(() => vi.restoreAllMocks());

  it('asks first, then returns the task', async () => {
    const back = vi.spyOn(source, 'returnTaskToQueue').mockResolvedValue('tev_1');
    const onReturned = vi.fn();
    renderWithProviders(
      <ReturnToQueue
        taskId="tsk_1"
        revision="v3"
        person="Sample Person"
        disabled={false}
        onReturned={onReturned}
      />,
      { locale: 'en' },
    );
    await userEvent.click(await screen.findByRole('button', { name: words.returnToQueue }));
    expect(back).not.toHaveBeenCalled();
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: words.returnToQueue }));
    await waitFor(() => expect(onReturned).toHaveBeenCalledWith('tev_1'));
    expect(back).toHaveBeenCalledWith('tsk_1', 'console-review-queue:unassign:tsk_1:v3');
  });
});
