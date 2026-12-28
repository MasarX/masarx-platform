"use server";

import { revalidatePath } from "next/cache";
import { createServerClient } from "@masarx/auth/server";
import { createUiTranslator } from "@masarx/ui";
import { readLocale } from "../../../_frame/read-locale";
import { readShipmentAmendCancelOptions } from "../../../../../../packages/ui/src/shipment-amend-cancel-page";
import { getShipmentModifyAllowedFields } from "../../../../../../packages/ui/src/shipment-amend-cancel-policy";
import { assertShipmentAddressCapture, normalizeShipmentAddressCapture } from "../../../../../../packages/ui/src/shipment-address-capture";
import { formatUiError } from "../../../../../../packages/ui/src/utils";
import {
  blockedReason,
  isShipmentOperation,
  readAddress,
  readChanges,
  type ChangeState,
  type ShipmentAmendCancelOptions,
} from "./operations";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const NOT_DONE = ["failed", "error", "blocked", "cancelled", "canceled"];

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
const text = (value: unknown) => (typeof value === "string" ? value : "");

/** One change to one shipment. The server checks access and rules again; an uncertain result locks the form. */
export async function changeShipment(_previous: ChangeState, formData: FormData): Promise<ChangeState> {
  const words = createUiTranslator("ui.shipmentAmendCancel", { locale: (await readLocale()) ?? undefined });
  const shipmentId = String(formData.get("shipment_id") ?? "").trim();
  const operation = String(formData.get("operation") ?? "").trim().toLowerCase();
  if (!UUID.test(shipmentId)) return { status: "error", code: "shipment" };
  if (!isShipmentOperation(operation)) return { status: "error", code: "operation" };
  const fail = (rest: Omit<ChangeState, "status">): ChangeState => ({ status: "error", operation, ...rest });

  let sent = false;
  try {
    const client = createServerClient({ allowCookieSet: false }).schema("api");
    const { data: optionsData, error: optionsError } = await readShipmentAmendCancelOptions(shipmentId, client);
    if (optionsError) return fail({ message: formatUiError(optionsError, words("policyUnavailable")) });
    const options = (record(optionsData) ?? {}) as unknown as ShipmentAmendCancelOptions;
    const blocked = blockedReason(operation, options);
    if (blocked) {
      if (blocked.key === "routeFrozen") {
        revalidatePath("/operations/shipment-amend-cancel");
        return fail({ code: "routeFrozen" });
      }
      return fail({ code: "blocked" });
    }

    const input: Record<string, unknown> = { shipment_id: shipmentId, operation, surface: "portal" };
    const capture = () =>
      normalizeShipmentAddressCapture(
        String(formData.get("sa_short_code") ?? ""),
        String(formData.get("latitude") ?? ""),
        String(formData.get("longitude") ?? "")
      );
    if (operation === "modify") {
      let changes: Record<string, unknown>;
      try {
        changes = readChanges(formData);
      } catch {
        return fail({ code: "json" });
      }
      if (!Object.keys(changes).length) return fail({ code: "nothing" });
      const allowed = getShipmentModifyAllowedFields(options);
      const refused = Object.keys(changes).filter((field) => !allowed.has(field));
      if (refused.length) return fail({ code: "fields", fields: refused });
      input.changes = changes;
    } else if (operation === "reschedule") {
      const day = String(formData.get("slot_date") ?? "").trim();
      if (!day) return fail({ code: "day" });
      input.slot_date = day;
    } else if (operation === "address") {
      const address = { ...capture(), ...readAddress(formData) } as Record<string, unknown>;
      if (!address.line1 || !address.city || !address.country) return fail({ code: "address" });
      input.address = address;
    } else {
      input.reason = String(formData.get("reason") ?? "").trim() || null;
    }

    sent = true;
    const { data, error } = await client.rpc(
      operation === "return" ? "shipment_return_request_v1" : "shipment_amend_cancel_v1",
      { p_input: input }
    );
    if (error) return fail({ message: formatUiError(error, words("amendCancelFailedMessage")), locked: true });
    const payload = record(data);
    const problem = record(payload?.error);
    if (payload?.ok === false || problem) {
      if (text(problem?.code) === "shipment_route_frozen") {
        revalidatePath("/operations/shipment-amend-cancel");
        return fail({ code: "routeFrozen" });
      }
      return fail({ message: formatUiError(problem, words("amendCancelFailedMessage")) });
    }

    const workflow = text(payload?.workflow_status).toLowerCase();
    if ([workflow, text(payload?.status).toLowerCase()].some((status) => NOT_DONE.includes(status))) {
      return fail({ code: "notDone", locked: true });
    }
    const completed = workflow === "completed";
    if (operation === "address" && completed) assertShipmentAddressCapture(capture(), payload?.destination_address_capture);
    const runId = text(payload?.workflow_run_id);
    if (!completed && !runId) return fail({ code: "unknown", locked: true });
    revalidatePath("/operations/shipment-amend-cancel");
    if (completed) return { status: "success", operation, code: payload?.already_processed === true ? "already" : `done.${operation}` };
    return { status: "success", operation, code: "running", runId, locked: true };
  } catch (error) {
    const message = formatUiError(error, words("amendCancelFailedMessage"));
    return sent ? fail({ message: words("failedDoNotResubmit", { error: message }), locked: true }) : fail({ message });
  }
}
