import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import * as source from './data-source/self-service';

const ACCOUNT = ['my_account'] as const;
const stateKey = (clientId: string) => ['client_updates', clientId, 'state'] as const;
const deliveriesKey = (clientId: string) => ['client_updates', clientId, 'deliveries'] as const;

export function useMyAccount(enabled: boolean) {
  return useQuery({ queryKey: ACCOUNT, queryFn: source.readMyAccount, enabled });
}

export function useSaveMyAccount() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: source.saveMyAccount,
    onSuccess: () => client.invalidateQueries({ queryKey: ACCOUNT }),
  });
}

export function useSendPhoneCode() {
  return useMutation({ mutationFn: source.sendPhoneCode });
}

export function useConfirmPhoneCode() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: source.confirmPhoneCode,
    onSuccess: () => client.invalidateQueries({ queryKey: ACCOUNT }),
  });
}

export function useClientUpdatesState(clientId: string, enabled: boolean) {
  return useQuery({
    queryKey: stateKey(clientId),
    queryFn: () => source.readClientUpdatesState(clientId),
    enabled,
  });
}

export function useClientUpdateDeliveries(clientId: string, enabled: boolean) {
  return useQuery({
    queryKey: deliveriesKey(clientId),
    queryFn: () => source.listClientUpdateDeliveries(clientId),
    enabled,
    // Only updates that are on their way are worth asking about again.
    refetchInterval: ({ state }) =>
      !state.error && state.data?.items.some((row) => row.state === 'sending') ? 10_000 : false,
  });
}

/** Sends a test, or the failed update given. */
export function useSendClientUpdate(clientId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (failedId: string | null) =>
      failedId ? source.retryClientUpdate(clientId, failedId) : source.sendClientUpdateTest(clientId),
    onSuccess: () => client.invalidateQueries({ queryKey: deliveriesKey(clientId) }),
  });
}

/** Resolves to the new key, or to null after the key was removed. */
export function useChangeClientUpdateKey(clientId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (change: 'rotate' | 'remove') => {
      if (change === 'rotate') return source.rotateClientUpdateKey(clientId);
      await source.removeClientUpdateKey(clientId);
      return null;
    },
    // The key must not stay in the mutation cache.
    gcTime: 0,
    onSuccess: () => client.invalidateQueries({ queryKey: stateKey(clientId) }),
  });
}
