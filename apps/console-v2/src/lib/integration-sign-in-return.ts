// integration-sign-in-return.ts: takes the provider's one-time code out of the address bar.
// main.tsx imports this file first. The Supabase client also looks for `code` and `error` in the address and would
// treat them as a Console sign-in, and the address must not reach history, telemetry or a sign-in redirect.
import type { ProviderReturn } from './data-source/automation-marketplace';

// The database accepts only this path for a provider's return address (integration_connection_oauth_callback_valid_v1).
export const SIGN_IN_RETURN_PATH = '/api/automation-marketplace/oauth/callback';

let captured: ProviderReturn | null = null;

export function captureProviderReturn(): void {
  if (window.location.pathname !== SIGN_IN_RETURN_PATH || !window.location.search) return;
  const params = new URLSearchParams(window.location.search);
  window.history.replaceState(null, '', SIGN_IN_RETURN_PATH);
  const [state, ...otherStates] = params.getAll('state');
  const [code, ...otherCodes] = params.getAll('code');
  const refused = params.has('error');
  captured =
    state && !otherStates.length && !otherCodes.length && (code || refused)
      ? { state, ...(refused ? {} : { code }) }
      : null;
}

/** Hands the code over once. */
export function takeProviderReturn(): ProviderReturn | null {
  const value = captured;
  captured = null;
  return value;
}

captureProviderReturn();
