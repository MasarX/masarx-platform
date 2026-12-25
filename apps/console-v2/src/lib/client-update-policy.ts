// client-update-policy.ts: where delivery partner status updates are passed on to a client,
// from `client_webhook_policy` as `execute_shipment_status_update_v1` applies it.
import { asRecord, asText, type RuleRecord } from './integration-rules';

export const STATUS_MODES = ['all', 'allowlist', 'blocklist'] as const;
export type StatusMode = (typeof STATUS_MODES)[number];

/** Sign-in methods offered here, with the credential types whose stored fields each one reads. */
export const SIGN_IN_TYPES = {
  bearer_token_header: ['bearer_token'],
  api_key_header: ['api_key'],
  basic_auth_header: ['basic_auth'],
} as const satisfies Record<string, readonly string[]>;
export type SignInMode = keyof typeof SIGN_IN_TYPES;
export const NO_SIGN_IN = 'none';

export function isSignInMode(mode: string): mode is SignInMode {
  return Object.hasOwn(SIGN_IN_TYPES, mode);
}

export interface ClientUpdateForm {
  enabled: boolean;
  url: string;
  statusMode: StatusMode;
  statuses: string[];
  /** Also send status changes made inside MasarX, not only those a delivery partner sent. */
  internalChanges: boolean;
  /** `other` is a method set up elsewhere; it is kept unless the person picks another. */
  signIn: SignInMode | 'none' | 'other';
  credentialId: string;
  apiKeyHeader: string;
}

export function readClientUpdates(value: RuleRecord): ClientUpdateForm {
  const filter = asRecord(value.filter);
  const auth = asRecord(value.auth);
  const mode = asText(auth.mode);
  const filterMode = asText(filter.mode);
  return {
    // A `none` filter sends nothing, which is the same as off.
    enabled: value.enabled === true && filterMode !== 'none',
    url: asText(value.url),
    statusMode: STATUS_MODES.find((entry) => entry === filterMode) ?? 'all',
    statuses: Array.isArray(filter.statuses) ? filter.statuses.map(String) : [],
    internalChanges: value.internal_changes === true,
    signIn: !mode ? NO_SIGN_IN : isSignInMode(mode) ? mode : 'other',
    credentialId: asText(auth.auth_config_id),
    apiKeyHeader: mode === 'api_key_header' ? asText(auth.header) : '',
  };
}

export type ClientUpdateProblem = 'url' | 'statuses' | 'credential' | 'header';

export function checkClientUpdates(form: ClientUpdateForm): ClientUpdateProblem | null {
  if (form.enabled || form.url) {
    let url: URL | null = null;
    try {
      url = new URL(form.url);
    } catch {
      // Reported below.
    }
    if (url?.protocol !== 'https:' || url.username || url.password) return 'url';
  }
  if (form.statusMode !== 'all' && form.statuses.length === 0) return 'statuses';
  if (isSignInMode(form.signIn) && !form.credentialId) return 'credential';
  if (form.signIn === 'api_key_header' && !/^[A-Za-z0-9-]+$/.test(form.apiKeyHeader)) return 'header';
  return null;
}

/** Puts only the edited answers into the stored policy, so method, headers and format stay. */
export function writeClientUpdates(
  current: RuleRecord,
  initial: ClientUpdateForm,
  next: ClientUpdateForm,
): RuleRecord {
  const value: RuleRecord = { ...current, version: current.version ?? 1, enabled: next.enabled };
  if (next.url) value.url = next.url;
  else delete value.url;
  value.filter = {
    ...asRecord(current.filter),
    mode: next.statusMode,
    statuses: next.statusMode === 'all' ? [] : next.statuses,
  };
  if (next.internalChanges) value.internal_changes = true;
  else delete value.internal_changes;
  const signInChanged =
    next.signIn !== initial.signIn ||
    next.credentialId !== initial.credentialId ||
    next.apiKeyHeader !== initial.apiKeyHeader;
  if (!signInChanged || next.signIn === 'other') return value;
  if (next.signIn === NO_SIGN_IN) {
    delete value.auth;
    return value;
  }
  value.auth = {
    mode: next.signIn,
    auth_config_id: next.credentialId,
    header: next.signIn === 'api_key_header' ? next.apiKeyHeader : 'authorization',
  };
  return value;
}
