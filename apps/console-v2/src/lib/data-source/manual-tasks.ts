// Tasks staff add by hand on the review queue, and putting an assigned task back in its queue.
import { liveRpc, seed, sleep } from '../data-source';

export interface ManualTaskOptions {
  task_types: Array<{ key: string; name: string; default_queue_key?: string | null }>;
  queues: string[];
}

export interface NewManualTask {
  taskType: string;
  subject: string;
  description?: string;
  reference?: string;
  queue?: string;
  priority: number;
  dueAt?: string;
  assignedTo?: string;
  idempotencyKey: string;
}

type SeedTask = Record<string, unknown> & { id: string };
const seedTasks = () => seed.tasks as unknown as SeedTask[];

export async function readManualTaskOptions(): Promise<ManualTaskOptions> {
  const live = await liveRpc<ManualTaskOptions>('ui_get_manual_task_options_v1');
  if (live) {
    return { task_types: live.data?.task_types ?? [], queues: live.data?.queues ?? [] };
  }
  await sleep(40);
  return {
    task_types: [
      { key: 'general_task', name: 'General task', default_queue_key: 'default' },
      { key: 'manual_review', name: 'Manual review', default_queue_key: 'default' },
    ],
    queues: ['default', 'dispatch', 'finance', 'warehouse'],
  };
}

export async function createManualTask(task: NewManualTask): Promise<string> {
  const live = await liveRpc<{ task_id?: string }>('create_manual_task_v1', {
    p_task_type_key: task.taskType,
    p_subject: task.subject,
    p_idempotency_key: task.idempotencyKey,
    p_description: task.description || null,
    p_reference: task.reference || null,
    p_queue_key: task.queue || null,
    p_priority: task.priority,
    p_due_at: task.dueAt || null,
    p_assigned_to: task.assignedTo || null,
  });
  if (live) {
    if (!live.data?.task_id) throw new Error('create_manual_task_v1 returned no task');
    return live.data.task_id;
  }
  await sleep(40);
  const id = `tsk_manual_${task.idempotencyKey}`;
  if (!seedTasks().some((row) => row.id === id)) {
    seedTasks().unshift({
      id,
      task_id: id,
      task_type: task.taskType,
      task_type_key: task.taskType,
      status: task.assignedTo ? 'assigned' : 'open',
      subject: task.subject,
      description: task.description ?? null,
      reference: task.reference ?? 'TSK-NEW',
      queue: task.queue ?? 'default',
      queue_key: task.queue ?? 'default',
      priority: task.priority,
      sla_due_at: task.dueAt ?? null,
      assigned_to: task.assignedTo ?? null,
      allowed_actions: ['resolve', 'escalate', 'snooze'],
      created_at: new Date().toISOString(),
    });
  }
  return id;
}

export async function returnTaskToQueue(taskId: string, idempotencyKey: string): Promise<string | null> {
  const live = await liveRpc<Array<{ task_event_id?: string }> | { task_event_id?: string }>(
    'unassign_task_v1',
    {
      p_task_id: taskId,
      p_idempotency_key: idempotencyKey,
      p_notes: null,
    },
  );
  if (live) {
    const row = Array.isArray(live.data) ? live.data[0] : live.data;
    if (!row?.task_event_id) throw new Error('unassign_task_v1 recorded nothing');
    return row.task_event_id;
  }
  await sleep(40);
  const task = seedTasks().find((row) => row.id === taskId);
  if (!task) throw new Error('Task not found');
  Object.assign(task, { assigned_to: null, status: 'open', updated_at: new Date().toISOString() });
  return `tev_unassign_${taskId}`;
}
