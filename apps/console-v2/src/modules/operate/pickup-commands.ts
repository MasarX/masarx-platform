// pickup-commands.ts: strict wrappers around the pickup create RPCs, which report some failures inside a 200 response.
import * as api from '@/lib/api';

export type CreatePickupWaveResult = {
  ok?: boolean;
  wave_id?: string;
  route_run_id?: string;
  created?: boolean;
  error?: unknown;
  error_code?: unknown;
  code?: unknown;
  message?: unknown;
  data?: unknown;
};

export type CreatePickupRequestResult = {
  ok?: boolean;
  shipment_id?: string;
  tracking_number?: string;
  created?: boolean;
  operation?: string;
  error?: unknown;
  error_code?: unknown;
  code?: unknown;
  message?: unknown;
  data?: unknown;
};

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

export function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value : null;
}

function pickupWaveErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  if (isRecord(error)) {
    return (
      nonEmptyString(error.message)
      ?? nonEmptyString(error.error_description)
      ?? nonEmptyString(error.code)
      ?? JSON.stringify(error)
    );
  }
  return 'unknown error';
}

function createPickupWaveEnvelopeError(rec: CreatePickupWaveResult): string | null {
  if (rec.error != null) return pickupWaveErrorMessage(rec.error);
  if (rec.ok === false) {
    return (
      nonEmptyString(rec.message)
      ?? nonEmptyString(rec.error_code)
      ?? nonEmptyString(rec.code)
      ?? 'ok=false'
    );
  }
  return null;
}

export async function createPickupWaveStrict(payload: unknown): Promise<CreatePickupWaveResult & { wave_id: string }> {
  const res = (await api.create_pickup_wave_v1(payload)) as unknown;
  if (!isRecord(res)) {
    throw new Error('invalid response');
  }
  const rec = res as CreatePickupWaveResult;
  const body = isRecord(rec.data) ? (rec.data as CreatePickupWaveResult) : rec;
  const envelopeError = createPickupWaveEnvelopeError(rec) ?? createPickupWaveEnvelopeError(body);
  if (envelopeError) {
    throw new Error(envelopeError);
  }
  const waveId =
    nonEmptyString(body.wave_id)
    ?? nonEmptyString(body.route_run_id)
    ?? nonEmptyString(rec.wave_id)
    ?? nonEmptyString(rec.route_run_id);
  if (!waveId) {
    throw new Error('response missing route_run_id');
  }
  return { ...rec, ...body, wave_id: waveId };
}

export async function createPickupRequestStrict(payload: unknown): Promise<CreatePickupRequestResult & { shipment_id: string }> {
  const res = (await api.create_pickup_request_v1(payload)) as unknown;
  if (!isRecord(res)) {
    throw new Error('invalid response');
  }
  const rec = res as CreatePickupRequestResult;
  const body = isRecord(rec.data) ? (rec.data as CreatePickupRequestResult) : rec;
  const envelopeError = createPickupWaveEnvelopeError(rec) ?? createPickupWaveEnvelopeError(body);
  if (envelopeError) {
    throw new Error(envelopeError);
  }
  const shipmentId =
    nonEmptyString(body.shipment_id)
    ?? nonEmptyString(rec.shipment_id);
  if (!shipmentId) {
    throw new Error('response missing shipment_id');
  }
  return { ...rec, ...body, shipment_id: shipmentId };
}
