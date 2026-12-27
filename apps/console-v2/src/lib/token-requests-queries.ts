import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import * as source from './data-source/token-requests';

export type { TokenRequest, TokenRequestStatus } from './data-source/token-requests';

const KEY = ['token_requests'] as const;

/** Every request the person may see, or the ones for one source. */
export function useTokenRequests(sourceId: string | undefined, enabled: boolean) {
  return useQuery({
    queryKey: [...KEY, sourceId ?? 'all'],
    queryFn: () => source.listTokenRequests(sourceId),
    enabled,
  });
}

export type TokenRequestChange =
  | { kind: 'request'; source: { id: string; name?: string | null }; reason: string }
  | { kind: 'approve' | 'refuse'; id: string; note: string }
  | { kind: 'complete'; id: string };

export function useChangeTokenRequest() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (change: TokenRequestChange) =>
      change.kind === 'request'
        ? source.requestTokenChange(change.source, change.reason)
        : change.kind === 'complete'
          ? source.completeTokenChange(change.id)
          : source.reviewTokenChange(change.id, change.kind, change.note),
    onSettled: () => client.invalidateQueries({ queryKey: KEY }),
  });
}

/** Call it after a token changed, so an approved request offers its last step. */
export function useRefreshTokenRequests() {
  const client = useQueryClient();
  return () => client.invalidateQueries({ queryKey: KEY });
}

const FAILURES = {
  token_rotation_own_request: 'ownRequest',
  token_rotation_already_answered: 'alreadyAnswered',
  token_rotation_token_unchanged: 'tokenUnchanged',
  token_rotation_source_archived: 'archived',
  token_rotation_not_found: 'notFound',
  token_rotation_not_approved: 'alreadyAnswered',
  token_rotation_reason_required: 'reasonMissing',
  'Capability denied': 'denied',
} as const;

/** The message key for a refused change. */
export function tokenRequestFailure(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  const code = Object.keys(FAILURES).find((entry) => message.includes(entry)) as
    keyof typeof FAILURES | undefined;
  return `tokenRequests.failed.${code ? FAILURES[code] : 'other'}`;
}
