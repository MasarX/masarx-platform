// exception-queue-tabs.tsx: the queue switcher on Exceptions. Each tab is a queue the server defines
// (ui_read_registry); a tab shows only to people who can read it.
import { useMemo } from 'react';
import { CAP } from '@/lib/capabilities';
import { SORT_QUEUES, TASK_QUEUES, type SortQueue, type TaskQueue } from '@/lib/data-source/exception-queues';
import { useExceptionQueueTasks } from '@/lib/exception-queue-queries';
import { useT } from '@/lib/i18n';
import { useCapability } from '@/lib/identity';
import { useCompleteResourceList, useTasks } from '@/lib/queries';
import { readUrlParam, useUrlSource } from '@/lib/url-params';
import { QueueTabs } from './queue-ui';

export type ExceptionQueue = 'all' | TaskQueue | SortQueue;

const QUEUES: readonly ExceptionQueue[] = ['all', ...TASK_QUEUES, ...SORT_QUEUES];

export function isSortQueue(queue: ExceptionQueue): queue is SortQueue {
  return (SORT_QUEUES as readonly string[]).includes(queue);
}

export function isTaskQueue(queue: ExceptionQueue): queue is TaskQueue {
  return (TASK_QUEUES as readonly string[]).includes(queue);
}

/** The queue in the URL. The old Console names are the server's, so its links keep working. */
export function useExceptionQueue(): ExceptionQueue {
  const raw = readUrlParam('queue', useUrlSource());
  return QUEUES.find((queue) => queue === raw) ?? 'all';
}

function openQueue(queue: ExceptionQueue): void {
  const params = new URLSearchParams(window.location.search);
  // These belong to the queue being left: an opened task and its due-time filter.
  for (const name of ['task', 'focus', 'sla', 'queue']) params.delete(name);
  if (queue !== 'all') params.set('queue', queue);
  const query = params.toString();
  window.history.pushState(
    null,
    '',
    `${window.location.pathname}${query ? `?${query}` : ''}${window.location.hash}`,
  );
  window.dispatchEvent(new PopStateEvent('popstate'));
}

export function ExceptionQueueTabs({ active }: { active: ExceptionQueue }) {
  const t = useT();
  const canReadShipments = useCapability(CAP.SHIPMENTS_READ);
  const canReadTasks = useCapability(CAP.TASKS_READ);
  const canReadBaskets = useCapability(CAP.BASKETS_READ);
  const all = useTasks({ task_type: 'dispatch_exception_review' }, { enabled: canReadShipments });
  const mine = useExceptionQueueTasks('dispatch_exception_review_mine', canReadTasks);
  const unassigned = useExceptionQueueTasks('unassigned_exceptions', canReadTasks);
  const deadline = useExceptionQueueTasks('sla_deadline_alerts', canReadTasks);
  const misSort = useCompleteResourceList('mis_sort_exceptions', undefined, { enabled: canReadBaskets });
  const wrongZone = useCompleteResourceList('wrong_zone_exceptions', undefined, { enabled: canReadBaskets });

  const tabs = useMemo(
    () =>
      [
        {
          id: 'all' as const,
          label: t('exceptionQueues.tabs.all'),
          count: all.data?.length,
          show: canReadShipments,
        },
        {
          id: 'dispatch_exception_review_mine' as const,
          label: t('exceptionQueues.tabs.mine'),
          count: mine.data?.length,
          show: canReadTasks,
        },
        {
          id: 'unassigned_exceptions' as const,
          label: t('exceptionQueues.tabs.unassigned'),
          count: unassigned.data?.length,
          show: canReadTasks,
        },
        {
          id: 'sla_deadline_alerts' as const,
          label: t('exceptionQueues.tabs.deadline'),
          count: deadline.data?.length,
          show: canReadTasks,
        },
        {
          id: 'mis_sort_exceptions' as const,
          label: t('exceptionQueues.tabs.misSort'),
          count: misSort.data?.total,
          show: canReadBaskets,
        },
        {
          id: 'wrong_zone_exceptions' as const,
          label: t('exceptionQueues.tabs.wrongZone'),
          count: wrongZone.data?.total,
          show: canReadBaskets,
        },
      ].filter((tab) => tab.show || tab.id === active),
    [
      active,
      all.data,
      canReadBaskets,
      canReadShipments,
      canReadTasks,
      deadline.data,
      mine.data,
      misSort.data,
      t,
      unassigned.data,
      wrongZone.data,
    ],
  );

  return (
    <QueueTabs<ExceptionQueue>
      tabs={tabs}
      active={active}
      onChange={openQueue}
      label={t('exceptionQueues.label')}
    />
  );
}
