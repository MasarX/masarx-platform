import type { Tone } from "./parts";

/** Grey not started or closed, blue moving, green done, amber needs attention, red failed or overdue. */
const SHIPMENT_TONES: Record<string, Tone> = {
  assigned: "info",
  picked_up: "info",
  in_transit: "info",
  at_hub: "info",
  out_for_delivery: "info",
  dispatched: "info",
  in_warehouse: "info",
  delivered: "success",
  on_hold: "warning",
  return_to_origin: "warning",
  hold_at_branch: "warning",
  delivery_attempted: "warning",
  pickup_failed: "danger",
  lost: "danger",
  delivery_failed: "danger",
  failed: "danger",
};

export function shipmentTone(status: unknown): Tone {
  return SHIPMENT_TONES[String(status ?? "").toLowerCase()] ?? "neutral";
}
