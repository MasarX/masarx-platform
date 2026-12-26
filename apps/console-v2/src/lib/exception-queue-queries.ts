// exception-queue-queries.ts: query and mutation hooks for the exception queues and customer change requests.
import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import {
  claimExceptionTasks,
  listExceptionQueueTasks,
  requestExceptionZoneOverride,
  resolveMisSort,
  resortShipment,
  reviewChangeRequest,
  type ChangeDecision,
  type SortQueue,
  type TaskQueue,
} from './data-source/exception-queues';

export function useExceptionQueueTasks(queue: TaskQueue, enabled: boolean) {
  return useQuery({
    // Under ['tasks'], so every task action refreshes the queues too.
    queryKey: ['tasks', { queue }],
    queryFn: () => listExceptionQueueTasks(queue),
    enabled,
  });
}

function refresh(client: QueryClient, resources: readonly string[]) {
  return Promise.all(
    resources.flatMap((resource) => [
      client.invalidateQueries({ queryKey: ['list', resource] }),
      client.invalidateQueries({ queryKey: ['resources_by_ids', resource] }),
      client.invalidateQueries({ queryKey: ['resource', resource] }),
    ]),
  );
}

// A refused action can still change the record (a request that failed to apply keeps the error), so refresh on both.
function useRefreshingMutation<Args, Result>(
  run: (args: Args) => Promise<Result>,
  resources: readonly string[],
) {
  const client = useQueryClient();
  return useMutation({ mutationFn: (args: Args) => run(args), onSettled: () => refresh(client, resources) });
}

export function useClaimExceptionTasks() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (taskIds: string[]) => claimExceptionTasks(taskIds),
    onSettled: () =>
      Promise.all([
        client.invalidateQueries({ queryKey: ['tasks'] }),
        refresh(client, ['tasks', 'task_events']),
      ]),
  });
}

const SORT_READS = [
  'mis_sort_exceptions',
  'wrong_zone_exceptions',
  'baskets',
  'basket_items',
  'basket_transitions',
  'shipment_actions',
] as const;

export function useResolveMisSort() {
  return useRefreshingMutation(
    (args: { exceptionId: string; queue: SortQueue }) => resolveMisSort(args.exceptionId, args.queue),
    SORT_READS,
  );
}

export function useResortShipment() {
  return useRefreshingMutation(resortShipment, SORT_READS);
}

export function useRequestExceptionZoneOverride() {
  return useRefreshingMutation(requestExceptionZoneOverride, [
    'wrong_zone_exceptions',
    'zone_override_requests',
    'manual_review_tasks',
    'shipment_actions',
  ]);
}

export function useReviewChangeRequest() {
  return useRefreshingMutation(
    (args: { id: string; decision: ChangeDecision; reason: string }) =>
      reviewChangeRequest(args.id, args.decision, args.reason),
    [
      'customer_shipment_changes',
      'support_cases',
      'support_case_directory',
      'support_case_events',
      'support_messages',
      'support_message_directory',
      'shipments',
      'shipment_directory',
      'shipment_actions',
    ],
  );
}
