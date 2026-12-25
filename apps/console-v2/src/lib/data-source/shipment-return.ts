// Asks for a return of a shipment. The server starts the configured return workflow, which creates a new shipment
// linked to this one; the original shipment stays as it is.
import { liveRpc, objectRecord, requireLiveRpcRecord, seed } from '../data-source';
import { shipment_amend_cancel_options_v1 } from './shipments';
import { asNonEmptyString } from './shared';

export interface ShipmentReturnRequest {
  shipmentId: string;
  reason?: string;
  /** Resend the same key after a lost reply; a new attempt after a refusal needs a new key. */
  idempotencyKey: string;
}

export interface ShipmentReturnResult {
  alreadyRequested: boolean;
  completed: boolean;
  returnShipmentId: string | null;
  returnTrackingNumber: string | null;
}

/** `code` is set only when the server refused, so without it the outcome is unknown. */
export type ShipmentReturnError = Error & { code?: string };

const COMPLETED = ['completed', 'succeeded'];

function outcome(rec: Record<string, unknown>): ShipmentReturnResult {
  if (rec.ok === false) {
    const code = asNonEmptyString(objectRecord(rec.error).code) ?? 'shipment_return_failed';
    throw Object.assign(new Error(code), { code }) satisfies ShipmentReturnError;
  }
  if (rec.ok !== true || !asNonEmptyString(rec.workflow_run_id)) {
    throw new Error('shipment_return_request_v1 returned no workflow run');
  }
  return {
    alreadyRequested: rec.already_processed === true,
    completed: COMPLETED.includes(String(rec.workflow_status ?? '').toLowerCase()),
    returnShipmentId: asNonEmptyString(rec.return_shipment_id) ?? null,
    returnTrackingNumber: asNonEmptyString(rec.return_tracking_number) ?? null,
  };
}

export async function requestShipmentReturn(request: ShipmentReturnRequest): Promise<ShipmentReturnResult> {
  const reason = request.reason?.trim();
  const live = await liveRpc<Record<string, unknown>>('shipment_return_request_v1', {
    p_input: {
      shipment_id: request.shipmentId,
      operation: 'return',
      surface: 'console',
      idempotency_key: request.idempotencyKey,
      ...(reason ? { reason } : {}),
    },
  });
  if (live) return outcome(requireLiveRpcRecord(live.data, 'shipment_return_request_v1 returned no outcome'));

  const options = await shipment_amend_cancel_options_v1(request.shipmentId);
  const guard = objectRecord(objectRecord(options.operations).return);
  if (guard.allowed !== true) return outcome({ ok: false, error: { code: 'shipment_status_not_allowed' } });
  const shipments = (seed.shipments ?? []) as Array<Record<string, unknown>>;
  if (shipments.some((row) => objectRecord(row.metadata).original_shipment_id === request.shipmentId)) {
    return outcome({ ok: false, error: { code: 'shipment_return_already_completed' } });
  }
  const original = shipments.find((row) => row.id === request.shipmentId)!;
  const now = new Date().toISOString();
  const created = {
    ...original,
    id: `${request.shipmentId}_return`,
    tracking_number: `${String(original.tracking_number)}-R`,
    service_type: 'rto',
    status: 'pending',
    cod_amount: 0,
    created_at: now,
    updated_at: now,
    metadata: { original_shipment_id: request.shipmentId, return_reason: reason ?? null },
  };
  shipments.unshift(created);
  return outcome({
    ok: true,
    workflow_run_id: `wfr_${created.id}`,
    workflow_status: 'completed',
    return_shipment_id: created.id,
    return_tracking_number: created.tracking_number,
  });
}
