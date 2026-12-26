import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import * as source from './data-source/manual-tasks';
import { qk, refreshCompleteListQueries, refreshListQueries } from './queries';

export function useManualTaskOptions() {
  return useQuery({ queryKey: ['manual_task_options'], queryFn: source.readManualTaskOptions });
}

function useRefreshTasks() {
  const client = useQueryClient();
  return async () => {
    await client.invalidateQueries({ queryKey: qk.tasks() });
    await refreshListQueries(client, ['tasks', 'task_events']);
    await refreshCompleteListQueries(client, ['tasks', 'task_events']);
  };
}

export function useCreateManualTask() {
  const refresh = useRefreshTasks();
  return useMutation({ mutationFn: source.createManualTask, onSuccess: refresh });
}

export function useReturnTaskToQueue() {
  const refresh = useRefreshTasks();
  return useMutation({
    mutationFn: ({ taskId, idempotencyKey }: { taskId: string; idempotencyKey: string }) =>
      source.returnTaskToQueue(taskId, idempotencyKey),
    onSuccess: refresh,
  });
}
