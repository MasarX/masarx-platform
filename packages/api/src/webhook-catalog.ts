/** Shared contract helpers for the tenant/client webhook catalog. */

export type WebhookCircuitState = 'closed' | 'disabled' | 'half_open';

export interface WebhookCircuitInput {
  state: WebhookCircuitState;
  failureCount: number;
  failureThreshold: number;
  probeInFlightAt?: number | null;
  recoveryProbeAfterSeconds?: number;
  nowMs?: number;
}

export interface WebhookCircuitDecision {
  state: WebhookCircuitState;
  failureCount: number;
  shouldSend: boolean;
  transitioned: boolean;
}

/** Mirrors record_webhook_delivery_result_v1 without I/O for deterministic UI/service tests. */
export function decideWebhookCircuit(
  input: WebhookCircuitInput,
  succeeded: boolean,
): WebhookCircuitDecision {
  if (input.state === 'disabled') {
    return { state: 'disabled', failureCount: input.failureCount, shouldSend: false, transitioned: false };
  }
  const nowMs = input.nowMs ?? Date.now();
  const probeWindowMs = (input.recoveryProbeAfterSeconds ?? 300) * 1000;
  const probeSuccess = succeeded
    && input.state === 'half_open'
    && input.probeInFlightAt != null
    && input.probeInFlightAt >= nowMs - probeWindowMs;
  const reenable = succeeded && (input.state === 'closed' || probeSuccess);
  const failureCount = reenable ? 0 : succeeded ? input.failureCount : input.failureCount + 1;
  const state: WebhookCircuitState = reenable
    ? 'closed'
    : succeeded
      ? 'disabled'
      : input.state === 'half_open' || failureCount >= input.failureThreshold
        ? 'disabled'
        : 'closed';
  return {
    state,
    failureCount,
    shouldSend: state !== 'disabled',
    transitioned: state !== input.state,
  };
}

export function canSendWebhook(state: WebhookCircuitState, enabled: boolean): boolean {
  return enabled && state === 'closed';
}

export function webhookCircuitLabelKey(state: WebhookCircuitState): string {
  return `integrationsWebhookCatalog.circuit.${state}`;
}

export function normalizeWebhookCatalogSearch(query: string | null | undefined): string | null {
  const value = query?.trim().replace(/\s+/g, ' ') ?? '';
  return value ? value.slice(0, 120) : null;
}
