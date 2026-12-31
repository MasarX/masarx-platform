import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { pushToast } from '@/components/toastStore';
import {
  listWork,
  readBackgroundWork,
  WORK_MAX_PAGES,
  WORK_PAGE_SIZE,
  type WorkActionResult,
  type WorkFilter,
  type WorkList,
  systemWorkAction,
  type SystemWorkAction,
} from './data-source/background-work';
import { catalogLabel } from './decision-labels';
import { useI18n } from './i18n';
import { isReadDenied } from './requests-jobs-queries';

const ROOT_KEY = 'background_work';

export function useWorkList<T extends { id: string } & Record<string, unknown>>(
  list: WorkList,
  filter: WorkFilter,
) {
  return useInfiniteQuery({
    queryKey: [ROOT_KEY, list, filter],
    queryFn: ({ pageParam }) => listWork<T>(list, filter, pageParam),
    initialPageParam: 0,
    getNextPageParam: (last, _pages, page) =>
      last.rows.length < WORK_PAGE_SIZE || page + 1 >= WORK_MAX_PAGES ? undefined : page + 1,
  });
}

export function useBackgroundWork() {
  return useQuery({ queryKey: [ROOT_KEY, 'summary'], queryFn: readBackgroundWork });
}

/** Reads every background work list and the linked runs again. */
export function useRefreshWork() {
  const client = useQueryClient();
  return () => {
    void client.invalidateQueries({ queryKey: [ROOT_KEY] });
    void client.invalidateQueries({ queryKey: ['resource_pages'] });
  };
}

/** Runs an action, says in words what the server answered, and reads the lists again. */
export function useWorkAction(action: () => Promise<WorkActionResult>, onDone: () => void) {
  const { t } = useI18n();
  const client = useQueryClient();
  return useMutation({
    mutationFn: action,
    onSuccess: (result) => {
      if (!result.ok) {
        pushToast(
          catalogLabel(t, 'backgroundWork.refusal', result.code) ?? t('backgroundWork.actionRefused'),
          'warn',
        );
        return;
      }
      pushToast(
        catalogLabel(t, 'backgroundWork.outcome', result.status) ?? t('backgroundWork.actionDone'),
        'good',
      );
      onDone();
    },
    onError: (error) =>
      pushToast(
        t(isReadDenied(error) ? 'backgroundWork.actionDenied' : 'backgroundWork.actionFailed'),
        'danger',
      ),
    // Another person may have acted first, so a refusal reads the lists again too.
    onSettled: () => {
      void client.invalidateQueries({ queryKey: [ROOT_KEY] });
      void client.invalidateQueries({ queryKey: ['requests'] });
    },
  });
}

export function useRunSystemWorkAction(onDone: () => void) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ action, args }: { action: SystemWorkAction; args: Record<string, string> }) =>
      systemWorkAction(action, args),
    onSuccess: onDone,
    onSettled: () => void client.invalidateQueries({ queryKey: [ROOT_KEY] }),
  });
}
