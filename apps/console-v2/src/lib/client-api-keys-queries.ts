import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useIdentity } from './identity';
import * as source from './data-source/client-api-keys';

const KEYS = ['client_api_keys'] as const;

export function useClientApiKeys(scope: source.ClientApiKeyScope) {
  const { user } = useIdentity();
  return useQuery({
    queryKey: [...KEYS, user.id, scope.organizationId, scope.clientId ?? null],
    queryFn: () => source.listClientApiKeys(scope),
  });
}

/** One switch or stop can change what every open list shows, so all of them are read again. */
function useKeyChange<T>(mutationFn: (input: T) => Promise<void>) {
  const client = useQueryClient();
  return useMutation({ mutationFn, onSettled: () => client.invalidateQueries({ queryKey: KEYS }) });
}

export const useStopClientApiKey = () =>
  useKeyChange((input: { id: string; reason: string }) => source.stopClientApiKey(input.id, input.reason));

export const useSwitchClientApiKeys = (scope: source.ClientApiKeyScope) =>
  useKeyChange((enabled: boolean | null) => source.switchClientApiKeys(scope, enabled));
