// The reasons api.receive_fieldops_piece_v1 and its sister functions give for
// refusing a scan or a finish. They arrive in the error's details, or in the
// stored text of a queued scan that was refused when it was sent later.

import type { FieldOpsStrings } from "./i18n";
import { readRpcErrorFields } from "./mobile-display-error";

export const RECEIVE_PIECE_RPC = "receive_fieldops_piece_v1";

const REFUSALS = [
  "receiving_unknown",
  "receiving_not_expected",
  "receiving_already_received",
  "receiving_closed",
  "receiving_not_ready",
  "receiving_reason_required",
  "receiving_changed",
] as const;

export type ReceivingRefusal = (typeof REFUSALS)[number];

const REFUSAL_PATTERN = new RegExp(`\\b(${REFUSALS.join("|")})\\b`);

/** The refusal in an RPC error object or in stored error text, or null for any other failure. */
export function readReceivingRefusal(error: unknown): ReceivingRefusal | null {
  if (error === null || error === undefined) return null;
  const { details, message } = typeof error === "object"
    ? error as { details?: unknown; message?: unknown }
    : { details: error, message: undefined };
  for (const value of [details, message]) {
    const match = typeof value === "string" ? REFUSAL_PATTERN.exec(value) : null;
    if (match) return match[1] as ReceivingRefusal;
  }
  return null;
}

export function receivingRefusalText(refusal: ReceivingRefusal, strings: FieldOpsStrings): string {
  return strings.receiving.refusals[refusal];
}

/** Keeps the reason readable in the outbox, whose redactor withholds most error text (see storableRouteLoadRefusal). */
export function storableReceivingRefusal(error: unknown): unknown {
  const refusal = readReceivingRefusal(error);
  if (refusal === null) return error;
  return Object.assign(new Error(refusal), {
    stack: refusal,
    code: readRpcErrorFields(error).code ?? "P0001",
    details: refusal,
  });
}
