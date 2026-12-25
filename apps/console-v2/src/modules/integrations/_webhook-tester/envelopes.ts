import { lookupRow } from '@/lib/api';
import { englishT, type Translate } from '@/lib/i18n-catalog';

export interface WebhookTesterPlugin {
  id: string;
  [key: string]: unknown;
}

export interface TraceStep {
  name: string;
  ms: number;
  ok: boolean;
  failure_class?: string | null;
  [k: string]: unknown;
}

export type ForcedStatus = string;

export interface RequestEnvelope {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string;
}

export interface ResponseEnvelope {
  status: number | null;
  ok: boolean;
  unclassifiedFailure: boolean;
  failureClass: string | null;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

/**
 * Resolve a failed trace step's canonical HTTP status solely from the
 * `trace_step_failure_class` database lookup (`metadata.http_status`).
 * Returns `null` when `failure_class` is absent or unknown so callers surface
 * an explicit unclassified failure instead of guessing from step names.
 */
export function resolveTraceStepFailureStatus(step: TraceStep): number | null {
  const failureClass =
    typeof step.failure_class === 'string' ? step.failure_class.trim() : '';
  if (!failureClass) return null;

  const row = lookupRow('trace_step_failure_class', failureClass) as
    | { metadata?: { http_status?: unknown } }
    | null;
  const code = row?.metadata?.http_status;
  return typeof code === 'number' && Number.isFinite(code) ? code : null;
}

/**
 * Derive an HTTP status code from a plugin trace:
 * - `0` when no steps are recorded (idle)
 * - `200` when every step succeeded
 * - `trace_step_failure_class[failure_class].metadata.http_status` when the
 *   first failed step carries a canonical `failure_class`
 * - `null` when a failed step has a missing or unrecognized `failure_class`
 *   (unclassified failure; never guessed from step names)
 */
export function deriveResponseStatus(steps: TraceStep[]): number | null {
  if (!steps.length) return 0;
  const failed = steps.find((s) => !s.ok);
  if (!failed) return 200;
  return resolveTraceStepFailureStatus(failed);
}

export function buildRequestEnvelope(
  plugin: WebhookTesterPlugin | undefined,
  payloadJson: string,
): RequestEnvelope {
  return {
    method: 'POST',
    url: 'https://<project>.supabase.co/functions/v1/webhook-receiver',
    headers: {
      'content-type': 'application/json',
      'idempotency-key': '<unique-event-id>',
      'x-correlation-id': '<uuid>',
      'x-webhook-token': '<source-token>',
      'x-plugin-diagnostic': plugin?.id ?? '',
    },
    body: payloadJson,
  };
}

export function buildResponseEnvelope(
  steps: TraceStep[],
  durationMs: number,
  forcedStatus: ForcedStatus,
  t: Translate = englishT,
): ResponseEnvelope {
  const failedStep = steps.find((s) => !s.ok) ?? null;
  const status = forcedStatus === 'auto' ? deriveResponseStatus(steps) : Number(forcedStatus);
  const ok = typeof status === 'number' && status >= 200 && status < 300;
  const unclassifiedFailure = forcedStatus === 'auto' && Boolean(failedStep) && status === null;
  const failureClass =
    failedStep && typeof failedStep.failure_class === 'string' && failedStep.failure_class.trim()
      ? failedStep.failure_class.trim()
      : null;

  const body =
    status === 0
      ? { ok: false, message: t('consoleFinal.webhookEnvelope.noRunYet') }
      : ok
        ? { accepted: true, processed_steps: steps.length, duration_ms: durationMs }
        : unclassifiedFailure
          ? {
              accepted: false,
              status: null,
              failure_classification: 'unclassified',
              message: t('consoleFinal.webhookEnvelope.unclassifiedFailure'),
              failed_step: failedStep?.name ?? null,
              failure_class: failureClass,
              duration_ms: durationMs,
            }
          : {
              accepted: false,
              status,
              failed_step: failedStep?.name ?? null,
              ...(failureClass ? { failure_class: failureClass } : {}),
              duration_ms: durationMs,
            };

  return {
    status,
    ok,
    unclassifiedFailure,
    failureClass,
    headers: {
      'content-type': 'application/json',
      'x-correlation-id': '<uuid>',
      'x-trace-step-count': String(steps.length),
    },
    body,
  };
}
