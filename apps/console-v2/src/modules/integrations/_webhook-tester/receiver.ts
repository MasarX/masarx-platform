// receiver.ts: reads a webhook receiver test result and words it for the operator.
import type { ChipKind } from '@/components/Chip';
import type * as api from '@/lib/api';
import { fill, type Translate } from '@/lib/i18n';
import { isShipmentCreateIntent } from '@/lib/webhook-intents';
import { webhookReplayWasPreserved } from '../_webhook-replay-outcome';

export type ReceiverResult = api.RunWebhookReceiverTestResult;

export interface ReceiverFailure {
  message: string;
  idempotency_key: string;
  occurred_at: string;
}

const LABELS = 'intakeScreens.webhookTest';
const words = (raw: string) =>
  raw.replace(/[._:-]+/g, ' ').replace(/\b\w/g, (letter) => letter.toUpperCase());

export function isReceiverFailedStatus(value: unknown): boolean {
  const status = String(value ?? '')
    .trim()
    .toLowerCase();
  return (
    status.includes('fail') ||
    status === 'error' ||
    status === 'errored' ||
    status === 'rejected' ||
    status === 'dead_lettered'
  );
}

export function hasReceiverShipmentReadback(
  result: ReceiverResult | null | undefined,
): result is ReceiverResult & { shipment_id: string } {
  return Boolean(
    result &&
    result.is_terminal === true &&
    typeof result.shipment_id === 'string' &&
    result.shipment_id.trim() &&
    !isReceiverFailedStatus(result.webhook_processing_status),
  );
}

export function isReceiverAuthRejectionResult(result: ReceiverResult | null | undefined): boolean {
  return Boolean(result?.auth_rejection_id);
}

function isReceiverShipmentCreateResult(result: ReceiverResult | null | undefined): boolean {
  return Boolean(
    result &&
    (isShipmentCreateIntent(result.canonical_intent) || isShipmentCreateIntent(result.mapping_target)),
  );
}

export function guardReceiverShipmentReadback(
  result: ReceiverResult,
  missingShipmentMessage: string,
): ReceiverResult {
  if (
    isReceiverShipmentCreateResult(result) &&
    result.is_terminal === true &&
    !hasReceiverShipmentReadback(result) &&
    !isReceiverFailedStatus(result.webhook_processing_status)
  ) {
    return {
      ...result,
      webhook_processing_status: 'failed_missing_shipment_readback',
      tracking_number: null,
      error_message: result.error_message ?? missingShipmentMessage,
    };
  }
  return result;
}

export function isDiagnosticReceiverResult(result: ReceiverResult | null | undefined): boolean {
  return Boolean(result?.diagnostic_only || result?.response?.diagnostic_only);
}

const KNOWN_OUTCOMES: Record<string, string> = {
  ack_replayed: 'duplicateReplayed',
  response_replayed: 'duplicateReplayed',
  ack_sent: 'accepted',
  accepted: 'accepted',
  succeeded: 'succeeded',
  failed: 'failed',
  pending: 'pending',
  processing: 'processing',
  response_processing: 'response_processing',
  failed_missing_shipment_readback: 'failedMissingShipment',
};

/** Words a backend outcome code. An unknown code is spelled out, never shown raw. */
export function humanizeReceiverOutcome(value: unknown, t: Translate): string | null {
  const raw = String(value ?? '').trim();
  if (!raw) return null;
  const known = KNOWN_OUTCOMES[raw.toLowerCase()];
  return known ? t(`${LABELS}.outcomes.${known}`) : words(raw);
}

const KNOWN_STEPS: Record<string, string> = {
  verify_signature: 'verifySignature',
  parse_payload: 'parsePayload',
  apply_mapping: 'applyMapping',
  validate_schema: 'validateSchema',
  bind_workflow: 'bindWorkflow',
  respond: 'respond',
};

export function formatTraceStepLabel(value: unknown, t: Translate): string {
  const raw = String(value ?? '').trim();
  if (!raw) return t(`${LABELS}.steps.unnamed`);
  const known = KNOWN_STEPS[raw.toLowerCase()];
  return known
    ? t(`${LABELS}.steps.${known}`)
    : words(raw.replace(/^(webhook|receiver|api_gateway|workflow)[._:-]+/i, ''));
}

export function receiverOutcomeValue(result: ReceiverResult | null | undefined, t: Translate): string | null {
  const ackOutcome = String(result?.ack_outcome ?? '')
    .trim()
    .toLowerCase();
  const responseOutcome = String(result?.response_outcome ?? '')
    .trim()
    .toLowerCase();
  if (isReceiverAuthRejectionResult(result)) return t(`${LABELS}.outcomes.authRejected`);
  if (ackOutcome === 'ack_replayed' || responseOutcome === 'response_replayed') {
    return t(`${LABELS}.outcomes.duplicateReplayed`);
  }
  if (isReceiverFailedStatus(result?.webhook_processing_status))
    return t(`${LABELS}.outcomes.terminalFailure`);
  return (
    humanizeReceiverOutcome(result?.ack_outcome, t) ?? humanizeReceiverOutcome(result?.response_outcome, t)
  );
}

export function receiverOutcomeTone(result: ReceiverResult | null | undefined): ChipKind {
  const ackOutcome = String(result?.ack_outcome ?? '')
    .trim()
    .toLowerCase();
  const responseOutcome = String(result?.response_outcome ?? '')
    .trim()
    .toLowerCase();
  if (isReceiverAuthRejectionResult(result)) return 'danger';
  if (ackOutcome === 'ack_replayed' || responseOutcome === 'response_replayed') return 'warn';
  if (isReceiverFailedStatus(result?.webhook_processing_status)) return 'danger';
  const normalized = ackOutcome || responseOutcome;
  if (!normalized) return 'neutral';
  if (normalized === 'ack_sent' || normalized === 'accepted') return 'good';
  if (normalized.includes('fail') || normalized.includes('reject') || normalized.includes('invalid'))
    return 'danger';
  return 'info';
}

export function receiverStatusLabel(result: ReceiverResult, t: Translate): string {
  const status = result.ack_status_code ?? result.receiver_status ?? 202;
  const needsAttention =
    isReceiverAuthRejectionResult(result) || isReceiverFailedStatus(result.webhook_processing_status);
  return `${status} ${t(`${LABELS}.${needsAttention ? 'statusNeedsAttention' : 'statusOk'}`)}`;
}

export function receiverPostToast(
  result: ReceiverResult,
  t: Translate,
): [string, 'good' | 'warn' | 'danger' | 'info'] {
  const ackOutcome = String(result.ack_outcome ?? '')
    .trim()
    .toLowerCase();
  const responseOutcome = String(result.response_outcome ?? '')
    .trim()
    .toLowerCase();
  if (ackOutcome.includes('replayed') || responseOutcome.includes('replayed')) {
    return [t(`${LABELS}.toasts.duplicateReplayed`), 'warn'];
  }
  if (hasReceiverShipmentReadback(result)) {
    return [
      fill(t(`${LABELS}.toasts.shipmentCreated`), { value: result.tracking_number || result.shipment_id }),
      'good',
    ];
  }
  if (isReceiverAuthRejectionResult(result)) return [t(`${LABELS}.toasts.authRejected`), 'danger'];
  if (isReceiverFailedStatus(result.webhook_processing_status))
    return [t(`${LABELS}.toasts.failed`), 'danger'];
  if (result.is_terminal === true) return [t(`${LABELS}.toasts.noShipment`), 'warn'];
  return [t(`${LABELS}.toasts.queued`), 'info'];
}

export function receiverEventReference(value: unknown, t: Translate): string {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) return t(`${LABELS}.pending`);
  return text.length > 12 ? `${text.slice(0, 6)}...${text.slice(-4)}` : text;
}

export function linkedReplayOutcomeLabel(
  result: Record<string, unknown> | null | undefined,
  t: Translate,
): string {
  if (!result) return t(`${LABELS}.pending`);
  if (webhookReplayWasPreserved(result)) return t(`${LABELS}.outcomes.failurePreserved`);
  if (result.replay_queued === true) return t(`${LABELS}.outcomes.replayQueued`);
  const status = typeof result.status === 'string' && result.status.trim() ? result.status.trim() : null;
  return humanizeReceiverOutcome(status, t) ?? t(`${LABELS}.outcomes.replayReceived`);
}
