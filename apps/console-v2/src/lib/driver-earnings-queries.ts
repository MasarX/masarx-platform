import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import * as source from './data-source/driver-earnings';

const EARNINGS = ['driver_earnings'];

export function useDriverEarnings(enabled: boolean) {
  return useQuery({ queryKey: EARNINGS, queryFn: source.readDriverEarnings, enabled });
}

export function useSaveDriverEarningsPolicy() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: source.saveDriverEarningsPolicy,
    onSettled: () => client.invalidateQueries({ queryKey: EARNINGS }),
  });
}

export function useRetryDriverEarnings() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: source.retryDriverEarnings,
    onSettled: async () => {
      void client.invalidateQueries({ queryKey: ['driver_withdrawals'] });
      void client.invalidateQueries({ queryKey: ['driver_wallet_breakdown'] });
      await client.invalidateQueries({ queryKey: EARNINGS });
    },
  });
}

export function useWalletBreakdown(driverUserId: string, currency: string | null) {
  return useQuery({
    queryKey: ['driver_wallet_breakdown', driverUserId, currency],
    queryFn: () => source.readWalletBreakdown(driverUserId, currency ?? ''),
    enabled: Boolean(currency),
  });
}
