// automation-marketplace-queries.ts: hooks for the automation marketplace.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { isSignInSetUp } from './data-source/automation-marketplace';

const RESOURCES = [
  'automation_asset_listings',
  'automation_asset_listing_versions',
  'automation_asset_reviews',
  'automation_asset_installs',
  'automation_asset_install_variables',
  'automation_asset_install_bindings',
  'integration_connections',
];

/** Runs one marketplace write, then refreshes every marketplace list and record, also after a refusal. */
export function useMarketplaceWrite<Input, Result>(write: (input: Input) => Promise<Result>) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: write,
    onSettled: () =>
      Promise.all(
        RESOURCES.flatMap((resource) => [
          queryClient.invalidateQueries({ queryKey: ['list', resource] }),
          queryClient.invalidateQueries({ queryKey: ['resource', resource] }),
        ]),
      ),
  });
}

export function useSignInSetUp(connectionId: string, enabled: boolean) {
  return useQuery({
    queryKey: ['automation_sign_in_setup', connectionId],
    queryFn: () => isSignInSetUp(connectionId),
    enabled,
  });
}
