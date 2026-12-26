// Query hooks for the marketplace contract room, settlements and dispute workspace.
import { queryOptions, useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import * as adapter from './data-source/marketplace-contracts';
import { MarketplaceRefusal } from './data-source/marketplace-contracts';

export { MarketplaceRefusal };
export { RUNNING_CONTRACT } from './data-source/marketplace-contracts';
export type { Json } from './data-source/marketplace-contracts';

const ROOM = 'marketplace_contract_room';
const WORKSPACE = 'marketplace_settlement_workspace';
const DISPUTE = 'marketplace_dispute_workspace';

/** A refusal stays a refusal; anything else is worth one more try. */
const retry = (count: number, error: Error) => !(error instanceof MarketplaceRefusal) && count < 1;

export const contractRoomQuery = (contractId: string) =>
  queryOptions({
    queryKey: [ROOM, contractId],
    queryFn: () => adapter.marketplace_contract_room_v1(contractId),
    retry,
  });

export const useContractRoom = (contractId: string, enabled = true) =>
  useQuery({ ...contractRoomQuery(contractId), enabled: enabled && Boolean(contractId) });

export const useSettlementWorkspace = (contractId: string, workPackageId: string | null) =>
  useQuery({
    queryKey: [WORKSPACE, contractId, workPackageId],
    queryFn: () =>
      adapter.marketplace_settlement_workspace_v1({
        contract_id: contractId,
        work_package_id: workPackageId,
      }),
    enabled: Boolean(contractId),
    retry,
  });

export const useDisputeWorkspace = (disputeId: string, enabled = true) =>
  useQuery({
    queryKey: [DISPUTE, disputeId],
    queryFn: () => adapter.marketplace_dispute_workspace_v1(disputeId),
    enabled,
    retry,
  });

const NAMES_PER_READ = 200;

export function useOrganizationNames(ids: string[]) {
  const wanted = [...new Set(ids.filter(Boolean))].sort();
  return useQuery({
    queryKey: ['marketplace_organization_names', wanted],
    queryFn: async () => {
      const reads: Array<Promise<Record<string, string>>> = [];
      for (let start = 0; start < wanted.length; start += NAMES_PER_READ) {
        reads.push(adapter.marketplace_organization_names_v1(wanted.slice(start, start + NAMES_PER_READ)));
      }
      return Object.assign({}, ...(await Promise.all(reads))) as Record<string, string>;
    },
    enabled: wanted.length > 0,
  });
}

/** Everything that shows a contract, its payments or its disputes. */
export function refreshMarketplaceContracts(client: QueryClient): Promise<unknown> {
  const lists = [
    'marketplace_contracts',
    'marketplace_work_packages',
    'marketplace_settlement_batches',
    'marketplace_requests',
    'settlement_batches',
    'settlement_batch_summary',
    'finance_events',
    'finance_events_ledger',
  ];
  return Promise.all([
    ...[ROOM, WORKSPACE, DISPUTE].map((key) => client.invalidateQueries({ queryKey: [key] })),
    ...lists.map((resource) => client.invalidateQueries({ queryKey: ['list', resource] })),
  ]);
}

// Both read again after every try: when an answer is lost, the page shows what was really saved.
export function useFinalizeSettlement() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: adapter.marketplace_settlement_finalize_v1,
    onSettled: () => void refreshMarketplaceContracts(client),
  });
}

export function useReverseSettlement() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: adapter.marketplace_settlement_reverse_v1,
    onSettled: () => void refreshMarketplaceContracts(client),
  });
}

/** Awards and contracts also show in the request, the partner board and the offer, award and event lists. */
function useContractWrite<Input>(write: (input: Input) => Promise<unknown>) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: write,
    onSettled: () => {
      void refreshMarketplaceContracts(client);
      void client.invalidateQueries({ queryKey: ['marketplace_work'] });
      for (const resource of ['marketplace_offers', 'marketplace_awards', 'marketplace_events'])
        void client.invalidateQueries({ queryKey: ['list', resource] });
    },
  });
}

export const useWithdrawAward = () => useContractWrite(adapter.marketplace_award_withdraw_v1);
export const useTerminateContract = () => useContractWrite(adapter.marketplace_contract_terminate_v1);
export const useProposeContractChange = () =>
  useContractWrite(adapter.marketplace_contract_change_propose_v1);
export const useRespondContractChange = () =>
  useContractWrite(adapter.marketplace_contract_change_respond_v1);
