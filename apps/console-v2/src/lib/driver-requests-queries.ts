import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import * as source from './data-source/driver-requests';

const WITHDRAWALS = ['driver_withdrawals'];
const PAPERS = ['driver_papers'];

export function useDriverWithdrawals(enabled: boolean) {
  return useQuery({ queryKey: WITHDRAWALS, queryFn: source.listDriverWithdrawals, enabled });
}

/** Also reads the list again after a refusal: somebody else may have answered first. */
export function useDecideDriverWithdrawal() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: source.decideDriverWithdrawal,
    onSettled: async () => {
      void client.invalidateQueries({ queryKey: ['list', 'tasks'] });
      await client.invalidateQueries({ queryKey: WITHDRAWALS });
    },
  });
}

export function useAdjustDriverWallet() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: source.adjustDriverWallet,
    onSuccess: async () => {
      void client.invalidateQueries({ queryKey: ['list', 'finance_events'] });
      await client.invalidateQueries({ queryKey: WITHDRAWALS });
    },
  });
}

export function useDriverPapers(enabled: boolean, driverUserId?: string) {
  return useQuery({
    queryKey: [...PAPERS, driverUserId ?? null],
    queryFn: () => source.listDriverPapers(driverUserId),
    enabled,
  });
}

export function useReviewDriverPaper() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: source.reviewDriverPaper,
    onSettled: async () => {
      for (const resource of ['driver_documents', 'driver_compliance_events']) {
        void client.invalidateQueries({ queryKey: ['list', resource] });
      }
      await client.invalidateQueries({ queryKey: PAPERS });
    },
  });
}

/** Kept under the task lists, so whatever refreshes those refreshes this too. */
export const STOP_HANDOVER_REQUESTS = ['list', 'tasks', 'stop_handover'];

export function useStopHandoverRequests(routeRunId: string, enabled: boolean) {
  return useQuery({
    queryKey: [...STOP_HANDOVER_REQUESTS, routeRunId],
    queryFn: () => source.listStopHandoverRequests(routeRunId),
    enabled,
  });
}
