// Requests to change a webhook token. Nothing here carries the token itself.
import { liveRpc, sleep } from '../data-source';

export type TokenRequestStatus = 'pending' | 'approved' | 'refused' | 'completed';

export interface TokenRequest extends Record<string, unknown> {
  id: string;
  source_id: string;
  source_name?: string | null;
  status: TokenRequestStatus;
  reason: string;
  requested_at: string;
  requested_by_name?: string | null;
  /** The person who asked cannot answer. */
  is_own: boolean;
  reviewed_at?: string | null;
  reviewed_by_name?: string | null;
  review_note?: string | null;
  completed_at?: string | null;
  completed_by_name?: string | null;
  /** The token changed after the approval, so only the last step is left. */
  token_changed: boolean;
}

type Changed = { request: TokenRequest; already_open?: boolean };

const demo: TokenRequest[] = [
  {
    id: 'token-request-1',
    source_id: 'src-demo-1',
    source_name: 'Example store',
    status: 'pending',
    reason: 'A person with access left the team',
    requested_at: '2026-01-06T09:00:00Z',
    requested_by_name: 'Example Colleague',
    is_own: false,
    token_changed: false,
  },
];

export async function listTokenRequests(sourceId?: string): Promise<TokenRequest[]> {
  const live = await liveRpc<{ items?: TokenRequest[] }>('ui_token_rotation_requests_v1', {
    p_args: { ...(sourceId ? { source_id: sourceId } : {}), limit: 200 },
  });
  if (live) return live.data?.items ?? [];
  await sleep(20);
  return demo
    .filter((request) => !sourceId || request.source_id === sourceId)
    .map((request) => ({ ...request }));
}

async function change(
  rpc: string,
  args: Record<string, unknown>,
  inDemo: () => TokenRequest,
): Promise<Changed> {
  const live = await liveRpc<Changed>(rpc, { p_args: args });
  if (live) return live.data as Changed;
  await sleep(20);
  return { request: { ...inDemo() } };
}

function demoRequest(id: string, next: Partial<TokenRequest>): TokenRequest {
  const request = demo.find((entry) => entry.id === id);
  if (!request) throw new Error('token_rotation_not_found');
  return Object.assign(request, next);
}

export const requestTokenChange = (source: { id: string; name?: string | null }, reason: string) =>
  change('ui_request_token_rotation_v1', { source_id: source.id, reason }, () => {
    const request: TokenRequest = {
      id: `token-request-${demo.length + 1}`,
      source_id: source.id,
      source_name: source.name,
      status: 'pending',
      reason,
      requested_at: new Date().toISOString(),
      is_own: true,
      token_changed: false,
    };
    demo.unshift(request);
    return request;
  });

export const reviewTokenChange = (id: string, decision: 'approve' | 'refuse', note: string) =>
  change('ui_review_token_rotation_v1', { request_id: id, decision, note }, () =>
    demoRequest(id, {
      status: decision === 'approve' ? 'approved' : 'refused',
      review_note: note || null,
      reviewed_at: new Date().toISOString(),
    }),
  );

export const completeTokenChange = (id: string) =>
  change('ui_complete_token_rotation_v1', { request_id: id }, () =>
    demoRequest(id, { status: 'completed', completed_at: new Date().toISOString(), token_changed: true }),
  );
