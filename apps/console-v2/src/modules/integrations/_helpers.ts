// _helpers.ts — pure derivation helpers shared across the integrations modules.
// Keeping these out of the *.tsx component files satisfies react-refresh
// (a module that exports anything other than components disables fast refresh).

import { lookupRow } from '@/lib/api';

// ---------- credentials ----------

export interface ProviderAuthConfigDerivable {
  status?: string;
  expires_at?: string;
  created_at?: string;
  last_rotated_at?: string;
}

export type DerivedCredStatus = 'active' | 'expiring' | 'expired' | 'revoked' | 'unknown';

/**
 * Derive a credential status from `expires_at` / `created_at`.
 * Background: `provider_auth_configs` (supabase/migrations/202510110004) does NOT carry
 * a `status` column. Rotation time is backend-maintained as `last_rotated_at`
 * and this helper keeps the create-time fallback for older rows.
 */
export function deriveCredStatus(
  row: ProviderAuthConfigDerivable,
  expiringDaysThreshold: number,
  nowMs: number = Date.now(),
): DerivedCredStatus {
  const lifecycle = lookupRow('provider_auth_status', row.status ?? '')?.metadata?.lifecycle;
  if (lifecycle === 'revoked') return 'revoked';
  if (!row.expires_at) return lifecycle === 'active' ? 'active' : 'unknown';
  const exp = Date.parse(row.expires_at);
  if (Number.isNaN(exp)) return 'unknown';
  if (exp <= nowMs) return 'expired';
  const daysLeft = Math.floor((exp - nowMs) / (1000 * 60 * 60 * 24));
  if (daysLeft <= expiringDaysThreshold) return 'expiring';
  return 'active';
}

export function deriveLastRotatedAt(row: ProviderAuthConfigDerivable): string | undefined {
  return row.last_rotated_at ?? row.created_at;
}

// ---------- webhook tester (re-exported from single canonical source) ----------

export {
  buildRequestEnvelope,
  buildResponseEnvelope,
  deriveResponseStatus,
  resolveTraceStepFailureStatus,
  type ForcedStatus,
  type RequestEnvelope,
  type ResponseEnvelope,
  type TraceStep,
  type WebhookTesterPlugin,
} from './_webhook-tester/envelopes';
