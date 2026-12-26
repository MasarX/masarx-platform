import type { Tone } from "../../_kit/parts";

export type Json = Record<string, unknown>;

export const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
export const record = (value: unknown): Json =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : {};
export const records = (value: unknown): Json[] =>
  Array.isArray(value) ? value.filter((entry) => entry && typeof entry === "object" && !Array.isArray(entry)) : [];
/** Text people typed keeps its own direction inside a sentence of the other one. */
export const isolate = (value: string) => (value ? `\u2068${value}\u2069` : "");
/** One line of short facts, each with its own direction. */
export const joinFacts = (...parts: unknown[]) => parts.filter(Boolean).map((part) => isolate(String(part))).join(" · ");
export const words = (value: unknown) => text(value).replace(/[_-]+/g, " ");

/** Grey not started or closed, blue moving, green done, amber needs an answer, red in trouble. */
const TONES: Record<string, Tone> = {
  pending_acceptance: "warning",
  active: "success",
  ready: "info",
  materialized: "info",
  executing: "info",
  in_execution: "info",
  completed: "success",
  settled: "success",
  accepted: "success",
  submitted: "info",
  countered: "warning",
  open: "warning",
  under_review: "warning",
  resolved: "success",
  rejected: "danger",
  disputed: "danger",
};

export const statusTone = (status: unknown): Tone => TONES[text(status)] ?? "neutral";

export const OPEN_DISPUTE = ["open", "under_review"];
/** The server finishes a work package only from one of these. */
export const FINISHABLE_WORK = ["ready", "materialized", "executing", "in_execution"];
export const OPEN_REQUEST = ["published", "negotiation"];

export type Price = { amount: number; currency: string; basis: string };

/**
 * The agreed amount, looked up in the order the server uses when it records the payment. Two companies share this
 * record, so a missing currency stays empty: either one's own default could be wrong for the other.
 */
export function agreedPrice(source: { offer?: unknown; award?: unknown; contract?: unknown; request?: unknown }): Price | null {
  const pricing = record(record(source.offer).pricing);
  const award = record(record(source.award).award_terms);
  const terms = record(record(source.contract).terms);
  const details = record(record(source.request).request_details);
  const filled = (...values: unknown[]) => values.find((value) => value !== null && value !== undefined && value !== "");
  const amount = Number(filled(pricing.amount, award.amount, terms.amount, details.amount, details.budget_amount) ?? NaN);
  if (!Number.isFinite(amount)) return null;
  const currency = String(filled(pricing.currency, award.currency, terms.currency, details.currency) ?? "");
  return { amount, currency, basis: text(pricing.rate_basis) };
}

const wasReversed = (work: Json) => Boolean(record(record(work.metadata).settlement_reversal).reversed_at);

export type PaymentState = "waiting" | "ready" | "disputed" | "manual" | "paid" | "reversed";

/** Where the payment for one work package stands. The server checks all of this again. */
export function paymentState(work: Json, contract: Json, disputes: Json[]): PaymentState {
  const status = text(work.status);
  if (status === "settled") return "paid";
  if (wasReversed(work)) return "reversed";
  if (status !== "completed") return "waiting";
  if (disputes.some((dispute) => OPEN_DISPUTE.includes(text(dispute.status)))) return "disputed";
  return text(contract.settlement_mode_key) === "auto_recorded_internal" ? "ready" : "manual";
}

/** A payment row belongs to one company: money out, money in, or either one taken back. */
export function settlementKind(batch: Json): "pay" | "receive" | "payReversed" | "receiveReversed" | null {
  const direction = text(record(batch.metadata).direction);
  if (text(batch.kind) === "billing") return direction === "credit" ? "payReversed" : "pay";
  if (text(batch.kind) === "payout") return direction === "debit" ? "receiveReversed" : "receive";
  return null;
}

/** The recorded amount behind a payment row, or null when the server did not return one. */
export function settlementAmount(batch: Json, financeEvents: Json[]): { amount: number; currency: string } | null {
  const meta = record(batch.metadata);
  const event = financeEvents.find((entry) => {
    const other = record(entry.metadata);
    return (
      entry.organization_id === batch.organization_id &&
      entry.direction === meta.direction &&
      other.marketplace_work_package_id === meta.marketplace_work_package_id
    );
  });
  const amount = Number(event?.amount ?? NaN);
  return event && Number.isFinite(amount) ? { amount, currency: text(event.currency) } : null;
}

export type PoolAnswer = "notSent" | "offer" | "won" | "declined" | "noOffer" | "waiting";

export function poolAnswer(requestStatus: unknown, offerStatus: unknown): PoolAnswer {
  const offer = text(offerStatus);
  if (offer === "accepted") return "won";
  if (offer === "withdrawn" || offer === "rejected") return "declined";
  if (offer) return "offer";
  const request = text(requestStatus);
  if (request === "draft") return "notSent";
  return OPEN_REQUEST.includes(request) ? "waiting" : "noOffer";
}

/** Requests a partner can still answer. Anything past its closing time is refused by the server. */
export function isOpenRequest(request: Json, organizationId: string | undefined, now = Date.now()) {
  if (!OPEN_REQUEST.includes(text(request.status)) || request.requester_organization_id === organizationId) return false;
  const closes = text(request.expires_at);
  return !closes || new Date(closes).getTime() > now;
}

const WALL_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/;

function offsetAt(instant: number, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
  }).formatToParts(instant);
  const part = (type: string) => Number(parts.find((entry) => entry.type === type)?.value);
  return Date.UTC(part("year"), part("month") - 1, part("day"), part("hour"), part("minute")) - Math.floor(instant / 60000) * 60000;
}

/** A date and time typed in the organization's time zone, as an exact moment. */
export function wallTimeToIso(value: string, timeZone: string): string | null {
  const match = WALL_TIME.exec(value);
  if (!match) return null;
  const [year, month, day, hour, minute] = match.slice(1).map(Number) as [number, number, number, number, number];
  const wall = Date.UTC(year, month - 1, day, hour, minute);
  const guess = wall - offsetAt(wall, timeZone);
  return new Date(wall - offsetAt(guess, timeZone)).toISOString();
}

export function isoToWallTime(value: unknown, timeZone: string): string {
  const instant = new Date(text(value)).getTime();
  return Number.isNaN(instant) ? "" : new Date(instant + offsetAt(instant, timeZone)).toISOString().slice(0, 16);
}

export const splitList = (value: unknown) =>
  String(value ?? "").split(/[,،\n]/u).map((entry) => entry.trim()).filter(Boolean);

/** Typed prices may use Arabic digits and separators. */
export function parseAmount(value: unknown): number | null {
  const plain = String(value ?? "")
    .replace(/[٠-٩]/g, (digit) => String(digit.charCodeAt(0) - 0x660))
    .replace(/٫/g, ".")
    .replace(/[,٬\s]/g, "");
  return /^\d+(\.\d+)?$/.test(plain) ? Number(plain) : null;
}

/** A refusal the server explained with a code. */
export class RefusedError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

export async function accepted<T extends { ok?: boolean }>(call: Promise<T>): Promise<T> {
  const result = await call;
  if (result?.ok === false) throw new RefusedError(text(record((result as Json).error).code));
  return result;
}
