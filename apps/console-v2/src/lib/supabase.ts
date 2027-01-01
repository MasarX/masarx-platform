// supabase.ts — single swap-seam factory.
//
// Returns the Supabase client when VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY are set.
// Returns null when env vars are absent — adapters in data-source.ts use this to
// branch between live RPC and the in-memory mock without breaking the swap-seam contract.
//
// The cutover from in-memory to live is a pure environment change: set the two env
// vars and every adapter automatically routes through supabase.rpc(). No source edits.
//
// See README.md "Production checklist" and the data-source.ts header for the full
// swap-seam pattern.

import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { allowConsoleRequest } from './entitlement-policy';
import { trimTrailingSlashes } from './trim-trailing-slashes';

type ConsoleSupabaseClient = SupabaseClient<any, any, any>;

let cached: ConsoleSupabaseClient | null | undefined;

/**
 * Returns the Supabase client when VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY are set.
 * Returns null when env vars are absent — adapters in data-source.ts use this to
 * branch between live RPC and in-memory mock without breaking the swap-seam contract.
 *
 * The cutover from in-memory to live is a pure environment change: set the two env
 * vars and every adapter automatically routes through supabase.rpc(). No source edits.
 *
 * Single SSOT: this factory is the only seam that decides live-vs-memory. Vitest
 * does not branch here; instead, MSW handlers (`src/test/msw/handlers.ts`) cover
 * the canonical RPC contract and intercept any HTTP that adapters issue when
 * env vars are present. Keeping vitest on the same surface as production
 * preserves the "FE→RPC contract" SSOT for both unit tests and the local
 * Supabase E2E flow.
 */
export function getSupabaseClient(): ConsoleSupabaseClient | null {
  if (cached !== undefined) return cached;
  const url = import.meta.env.VITE_SUPABASE_URL as string | undefined;
  const key = import.meta.env.VITE_SUPABASE_ANON_KEY as string | undefined;
  if (!url || !key) {
    if (import.meta.env.PROD && import.meta.env.VITE_USE_SEED !== 'true') {
      const missing = [!url ? 'VITE_SUPABASE_URL' : '', !key ? 'VITE_SUPABASE_ANON_KEY' : '']
        .filter(Boolean)
        .join(', ');
      throw new Error(`Console V2 live configuration is incomplete. Set ${missing} and rebuild.`);
    }
    cached = null;
    return null;
  }
  const functionsUrl = new URL('functions/v1/', `${trimTrailingSlashes(url)}/`).href;
  const storageUrl = new URL('storage/v1/', `${trimTrailingSlashes(url)}/`).href;
  const restUrl = new URL('rest/v1/', `${trimTrailingSlashes(url)}/`).href;
  const client: ConsoleSupabaseClient = createClient(url, key, {
    db: { schema: 'api' },
    auth: {
      persistSession: true,
      autoRefreshToken: true,
      detectSessionInUrl: true,
      flowType: 'pkce',
      storageKey: 'masarx-console-v2-auth',
    },
    global: {
      headers: { 'x-client-info': 'console-v2' },
      fetch: (input: RequestInfo | URL, init?: RequestInit) => {
        const target = input instanceof Request ? input.url : String(input);
        const bearer = new Headers(init?.headers).get('Authorization');
        // With no session supabase-js sends the anon key as the bearer (or no bearer for
        // new-format keys), which every Console Edge function rejects. Stop here. When there is
        // really no session, sign out locally so the identity provider drops to unauthenticated
        // and AppGuard shows its sign-in action, which returns the user to this page. When the
        // lookup failed (a retryable refresh failure: offline, timeout, 5xx), auth-js keeps the
        // stored session for a later refresh, and a local sign-out would delete it, so keep it.
        if (target.startsWith(functionsUrl) && (!bearer || bearer === `Bearer ${key}`)) {
          return client.auth.getSession().then(({ data, error }) => {
            if (!error && !data.session) void client.auth.signOut({ scope: 'local' }).catch(() => undefined);
            throw new Error('Console session ended; sign in again');
          });
        }
        const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
        if (
          !['GET', 'HEAD', 'OPTIONS'].includes(method.toUpperCase()) &&
          (target.startsWith(restUrl) || target.startsWith(functionsUrl) || target.startsWith(storageUrl))
        ) {
          const prefix = `${restUrl}rpc/`;
          const rpc = target.startsWith(prefix) ? target.slice(prefix.length).split('?')[0] : '';
          if (!allowConsoleRequest(rpc, init?.body)) {
            return Promise.resolve(Response.json(
              { code: '42501', message: 'tenant_entitlement_read_only' },
              { status: 403 },
            ));
          }
        }
        const response = fetch(input, init);
        if (target.startsWith(restUrl)) {
          void response.then(async (result) => {
            if (result.status !== 401) return;
            const body = (await result.clone().json()) as { code?: unknown } | null;
            if (body?.code !== 'PT401') return;
            // The session was ended elsewhere. auth-js would keep it until the access token expires, so sign this
            // browser out, unless it has moved on to another session since this request was sent.
            const { data } = await client.auth.getSession();
            if (bearer === `Bearer ${data.session?.access_token}`) await client.auth.signOut({ scope: 'local' });
          }).catch(() => undefined);
        }
        return response;
      },
    },
  });
  cached = client;
  return cached;
}

/** Realtime subscriptions run only when the build opts in (`VITE_REALTIME_ENABLED`). */
export function isRealtimeEnabled(): boolean {
  const flag = import.meta.env.VITE_REALTIME_ENABLED as string | undefined;
  return flag === 'true' || flag === '1';
}

/** For tests only — reset memoization so the factory re-reads env. */
export function __resetSupabaseClientForTests(): void {
  cached = undefined;
}

/**
 * Helper to call a canonical RPC. Wraps error handling consistently.
 * Returns null when env is not set so adapters can fall through to in-memory paths.
 *   const data = await rpc<ListResult<Shipment>>('ui_list_resource_v1', { resource_key: 'shipments' });
 */
export async function rpc<T = unknown>(fn: string, args?: Record<string, unknown>): Promise<T | null> {
  const sb = getSupabaseClient();
  if (!sb) return null;
  const target = typeof sb.schema === 'function' ? sb.schema('api') : sb;
  const { data, error } = await target.rpc(fn, args);
  if (error) throw error;
  return data as T;
}
