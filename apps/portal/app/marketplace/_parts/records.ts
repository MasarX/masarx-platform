export type Rec = Record<string, unknown>;

export const rec = (value: unknown): Rec =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Rec)
    : {};
export const recs = (value: unknown): Rec[] =>
  Array.isArray(value)
    ? value.filter(
        (entry) => entry && typeof entry === "object" && !Array.isArray(entry),
      )
    : [];
export const str = (value: unknown) =>
  typeof value === "string" ? value.trim() : "";
export const isUuid = (value: string) =>
  /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);

/** Statuses in which partners can still offer and the request can still be awarded, shared or closed. */
export const OPEN = ["published", "negotiation"];
export const WON = [
  "awarded",
  "award_pending_acceptance",
  "provider_accepted",
  "materialized",
  "in_execution",
  "executing",
  "completed",
  "settled",
  "disputed",
];
export const ENDED = ["cancelled", "expired"];
export const LIVE_OFFER = ["submitted", "countered"];
export const LOST_AWARD = ["rejected", "revoked", "cancelled", "expired"];

export type Visibility = "private_pool" | "curated_network" | "public";

/** Same defaults as the server: all partners unless turned off, public only when turned on. */
export function allowedVisibility(policy: Rec | undefined): Visibility[] {
  return [
    "private_pool",
    ...(policy?.allow_curated_network_release === false
      ? []
      : (["curated_network"] as const)),
    ...(policy?.allow_public_release === true ? (["public"] as const) : []),
  ];
}

/** A marketplace call that answers `ok: false` failed; its code picks the words to show. */
export class MarketplaceError extends Error {
  constructor(
    readonly code: string,
    readonly record: Rec,
  ) {
    super(code);
  }
}

export function accepted(result: Rec): Rec {
  const error = rec(result?.error);
  if (result?.ok === false || Object.keys(error).length)
    throw new MarketplaceError(str(error.code), error);
  return result;
}

/** Offers with a price in one currency and for one unit can be ranked; anything else cannot. */
export function lowestOfferId(offers: Rec[]): string | null {
  const live = offers.filter((offer) => LIVE_OFFER.includes(str(offer.status)));
  if (live.length < 2) return null;
  const units = new Set(
    live.map(
      ({ pricing }) =>
        `${str(rec(pricing).currency)}|${str(rec(pricing).rate_basis)}`,
    ),
  );
  const amounts = live.map((offer) => amountOf(offer));
  if (units.size !== 1 || amounts.some((amount) => amount === null))
    return null;
  const low = Math.min(...(amounts as number[]));
  return amounts.filter((amount) => amount === low).length === 1
    ? str(live[amounts.indexOf(low)]!.id)
    : null;
}

export function amountOf(offer: Rec): number | null {
  const amount = rec(offer.pricing).amount;
  if (amount === null || amount === undefined || amount === "") return null;
  return Number.isFinite(Number(amount)) ? Number(amount) : null;
}

export type TimelineEntry = {
  at: string;
  event: string;
  partner?: string;
  note?: string;
};

/** What happened, newest first, from the times kept on the request and its offers, awards, contracts and work. */
export function timeline(workspace: Rec): TimelineEntry[] {
  const request = rec(workspace.request);
  const entries: TimelineEntry[] = [];
  const add = (
    at: unknown,
    event: string,
    partner?: unknown,
    note?: unknown,
  ) => {
    if (str(at))
      entries.push({
        at: str(at),
        event,
        partner: str(partner) || undefined,
        note: str(note) || undefined,
      });
  };
  add(request.created_at, "created");
  add(request.published_at, "posted");
  for (const offer of recs(workspace.offers)) {
    const status = str(offer.status);
    add(
      offer.submitted_at,
      "offered",
      offer.supplier_organization_id,
      status === "countered" ? "" : offer.message,
    );
    if (status === "countered")
      add(
        offer.responded_at,
        "countered",
        offer.supplier_organization_id,
        offer.message,
      );
    add(offer.withdrawn_at, "withdrawn", offer.supplier_organization_id);
  }
  for (const award of recs(workspace.awards)) {
    add(
      award.created_at,
      "awarded",
      award.supplier_organization_id,
      award.award_reason,
    );
    add(award.accepted_at, "accepted", award.supplier_organization_id);
    add(award.rejected_at, "rejected", award.supplier_organization_id);
  }
  for (const work of recs(workspace.work_packages)) {
    add(work.materialized_at, "workStarted", work.supplier_organization_id);
    add(work.completed_at, "workDone", work.supplier_organization_id);
    add(work.cancelled_at, "workCancelled", work.supplier_organization_id);
  }
  for (const dispute of recs(workspace.disputes)) {
    add(
      dispute.created_at,
      "disputeOpened",
      dispute.opened_by_organization_id,
      dispute.title,
    );
    add(dispute.resolved_at, "disputeClosed", undefined, dispute.resolution);
  }
  if (ENDED.includes(str(request.status))) {
    add(
      request.closed_at,
      str(request.status) === "expired" ? "expired" : "closed",
      undefined,
      rec(request.decision_metadata).cancel_reason,
    );
  }
  // Steps saved together share one time; the later step still comes first.
  return entries.reverse().sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
}

/** A date and time typed in the organization's time zone, as an exact moment. */
export function toInstant(local: string, timeZone: string): string | null {
  const wall = Date.parse(`${local.length === 16 ? `${local}:00` : local}Z`);
  if (Number.isNaN(wall)) return null;
  const offset = (at: number) => {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat("en-US", {
        timeZone,
        hourCycle: "h23",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      })
        .formatToParts(at)
        .map(({ type, value }) => [type, value]),
    );
    return (
      Date.parse(
        `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}Z`,
      ) - at
    );
  };
  return new Date(wall - offset(wall - offset(wall))).toISOString();
}

export const splitList = (value: string) => [
  ...new Set(
    value
      .split(/[,،\n]/)
      .map((entry) => entry.trim())
      .filter(Boolean),
  ),
];

/** Arabic-Indic digits and separators typed on an Arabic keyboard count as numbers. */
export function parseNumber(value: string): number | null {
  const plain = value
    .replace(/[٠-٩]/g, (digit) => String(digit.charCodeAt(0) - 0x660))
    .replace(/٫/g, ".")
    .replace(/[٬,\s]/g, "");
  return plain && Number.isFinite(Number(plain)) ? Number(plain) : null;
}

export const isPast = (at: string) => Date.parse(at) <= Date.now();
