// Mobile V2 Tasks — typed envelope shared by the task list and route reads.
// Filters, sorting and grouping can be tested without rendering JSX.

import {
  createFieldOpsTimeFormatter,
  formatFieldOpsDateTime,
  getStrings,
  isolateFieldOpsValue,
  resolveLocaleCode,
  selectFieldOpsPluralForm,
  type FieldOpsStrings,
} from "./i18n";
import {
  MOBILE_V2_DAMAGE_HOLD_DEFAULT_CATEGORIES,
  damageSeverityLabel,
} from "./mobile-v2-damage-hold-policy";
import type { MobileV2DamageSeverity } from "./mobile-v2-sheet-damage-hold";
import { formatMobileV2CurrencyCompact, formatMobileV2Number, formatMobileV2UnrecordedCod } from "./mobile-v2-ops-helpers";
import { localizeMobileV2ServerPart } from "./mobile-v2-server-text";
import { formatRouteStopKind, formatRouteStopNumber } from "./mobile-shell-surface-helpers";
import {
  MOBILE_V2_POD_DEFAULT_POLICY,
  resolveMobileV2PodFailReasonLabel,
  type MobileV2PodFailReason,
} from "./mobile-v2-pod-policy";

export type MobileV2TaskUrgency = "now" | "today" | "later";

export type MobileV2TaskTone =
  | "danger"
  | "warning"
  | "accent"
  | "info"
  | "neutral"
  | "success";

const STOP_CLOSEOUT_LABELS = {
  open: "closeoutOpen",
  delivered: "deliveryCompleted",
  failed: "deliveryFailed",
  partial: "partialDeliveryRecorded",
  held: "closeoutHeld",
  returned: "closeoutReturned",
  skipped: "closeoutSkipped",
  cancelled: "closeoutCancelled",
} as const;

export type MobileV2StopCloseoutState = keyof typeof STOP_CLOSEOUT_LABELS | "unknown";

export type MobileV2StopAllowedAction =
  | "reschedule_stop"
  | "flag_damage_hold"
  | "mark_return_received";

export function getMobileV2StopCloseoutStateLabel(state: MobileV2StopCloseoutState, strings: FieldOpsStrings): string {
  return state === "unknown" ? strings.shell.unavailable : strings.stop[STOP_CLOSEOUT_LABELS[state]];
}

export function isMobileV2StopClosedState(state: MobileV2StopCloseoutState): boolean {
  return state !== "open";
}

export function resolveMobileV2StopCloseoutState(
  closeout: MobileV2StopCloseout | undefined,
  legacyTerminalState?: "done" | "failed" | "partial" | null,
): MobileV2StopCloseoutState {
  if (closeout !== undefined) return closeout.state;
  if (legacyTerminalState === "done") return "delivered";
  if (legacyTerminalState === "failed") return "failed";
  if (legacyTerminalState === "partial") return "partial";
  return "open";
}

export function resolveMobileV2StopAllowedActions(
  closeout: MobileV2StopCloseout | undefined,
  legacyTerminalState?: "done" | "failed" | "partial" | null,
): ReadonlySet<string> {
  if (closeout !== undefined) {
    if (closeout.state === "unknown") return new Set();
    return new Set(closeout.allowed_actions);
  }
  if (legacyTerminalState !== undefined && legacyTerminalState !== null) {
    return new Set();
  }
  return new Set(["flag_damage_hold", "reschedule_stop"]);
}

export function resolveMobileV2StopCloseoutReasonLabel(
  reasonCode: string | null | undefined,
  strings: FieldOpsStrings,
  failReasons?: ReadonlyArray<MobileV2PodFailReason>,
  damageSeverities?: ReadonlyArray<MobileV2DamageSeverity>,
): string | null {
  const code = asString(reasonCode);
  if (code === null) return null;
  const policyMatch = failReasons?.find((entry) => entry.code === code);
  if (policyMatch !== undefined) {
    return resolveMobileV2PodFailReasonLabel(policyMatch, strings);
  }
  const defaultPodMatch = MOBILE_V2_POD_DEFAULT_POLICY.failReasons.find((entry) => entry.code === code);
  if (defaultPodMatch !== undefined) {
    return resolveMobileV2PodFailReasonLabel(defaultPodMatch, strings);
  }
  const policyDamageMatch = damageSeverities?.find((entry) => entry.id === code);
  if (policyDamageMatch !== undefined) {
    return damageSeverityLabel(policyDamageMatch, strings);
  }
  const damageMatch = MOBILE_V2_DAMAGE_HOLD_DEFAULT_CATEGORIES.find((entry) => entry.id === code);
  if (damageMatch !== undefined) {
    return damageSeverityLabel(damageMatch, strings);
  }
  if (Object.hasOwn(strings.pickupDetail.failureReasons, code)) {
    return strings.pickupDetail.failureReasons[code as keyof typeof strings.pickupDetail.failureReasons];
  }
  if (Object.hasOwn(strings.stop.closeoutReasons, code)) {
    return strings.stop.closeoutReasons[code as keyof typeof strings.stop.closeoutReasons];
  }
  return null;
}

/** Fallback texts the server and the reader send when a returned stop has no recorded reason. */
const RETURN_REASON_FALLBACKS: ReadonlySet<string> = new Set(["Customer unreachable", "Return required"]);

/** A returned stop's reason: a known code in words, no internal code, and free text as written. */
export function resolveMobileV2ReturnReasonLabel(
  reason: string,
  strings: FieldOpsStrings,
  failReasons?: ReadonlyArray<MobileV2PodFailReason>,
): string {
  const known = resolveMobileV2StopCloseoutReasonLabel(reason, strings, failReasons);
  if (known !== null) return known;
  return RETURN_REASON_FALLBACKS.has(reason) || /^[a-z0-9]+(?:_[a-z0-9]+)+$/.test(reason)
    ? strings.stop.returnReasonNotRecorded
    : reason;
}

export function formatMobileV2StopClosedAt(
  closedAt: string | null | undefined,
  displayLocale: string,
  timeZone: string | null = null,
): string | null {
  const trimmed = asString(closedAt);
  if (trimmed === null) return null;
  return formatFieldOpsDateTime(trimmed, displayLocale, timeZone);
}

export interface MobileV2StopCloseout {
  readonly state: MobileV2StopCloseoutState;
  readonly reason_code: string | null;
  readonly closed_at: string | null;
  readonly allowed_actions: readonly string[];
}

type MobileV2TaskMeta = Readonly<Record<string, unknown>> & {
  readonly closeout?: MobileV2StopCloseout;
  readonly window_end_at?: string;
  readonly district?: string;
  readonly street?: string;
  readonly customer_name?: string;
};

export interface MobileV2Task {
  readonly task_id: string;
  readonly type: string;
  readonly title: string;
  readonly sub: string | null;
  readonly urgency: MobileV2TaskUrgency;
  readonly cta: string;
  readonly route: string;
  readonly eta_iso: string | null;
  readonly priority: number;
  readonly area: string | null;
  readonly code: string | null;
  readonly action: string;
  readonly tone: MobileV2TaskTone;
  readonly meta: MobileV2TaskMeta;
}

export type MobileV2TaskCompletionState = "done" | "failed" | "partial";

const URGENCY_ORDER: Readonly<Record<MobileV2TaskUrgency, number>> = Object.freeze({
  now: 0,
  today: 1,
  later: 2,
});

const TONE_ALLOWED = new Set<string>([
  "danger",
  "warning",
  "accent",
  "info",
  "neutral",
  "success",
]);

const URGENCY_ALLOWED = new Set<string>(["now", "today", "later"]);

function asString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
}

function asNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function asTone(value: unknown): MobileV2TaskTone {
  if (typeof value === "string" && TONE_ALLOWED.has(value)) {
    return value as MobileV2TaskTone;
  }
  return "neutral";
}

function asUrgency(value: unknown): MobileV2TaskUrgency {
  if (typeof value === "string" && URGENCY_ALLOWED.has(value)) {
    return value as MobileV2TaskUrgency;
  }
  return "later";
}

export function parseMobileV2StopCloseout(value: unknown): MobileV2StopCloseout | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const rawState = asString(record.state);
  if (rawState === null) return undefined;
  const state = Object.hasOwn(STOP_CLOSEOUT_LABELS, rawState)
    ? (rawState as keyof typeof STOP_CLOSEOUT_LABELS)
    : "unknown";
  return Object.freeze({
    state,
    reason_code: asString(record.reason_code),
    closed_at: asString(record.closed_at),
    allowed_actions: Object.freeze(
      state !== "unknown" && Array.isArray(record.allowed_actions)
        ? record.allowed_actions.filter((action): action is string => typeof action === "string")
        : [],
    ),
  });
}

function asMeta(value: unknown): MobileV2TaskMeta {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return Object.freeze({});
  }
  const { closeout: rawCloseout, ...meta } = value as Record<string, unknown>;
  for (const key of ["window_end_at", "district", "street", "customer_name"]) {
    const text = asString(meta[key]);
    if (text === null) delete meta[key];
    else meta[key] = text;
  }
  const closeout = parseMobileV2StopCloseout(rawCloseout);
  return Object.freeze(closeout === undefined ? meta : { ...meta, closeout });
}

/** Parse one task row, including optional v2 stop metadata. */
export function parseMobileV2Task(value: unknown): MobileV2Task | null {
  if (value === null || typeof value !== "object") return null;
  const r = value as Record<string, unknown>;
  const task_id = asString(r.task_id);
  const title = asString(r.title);
  const route = asString(r.route);
  if (task_id === null || title === null || route === null) return null;
  const meta = asMeta(r.meta);
  const completionState = normalizeMobileV2TaskCompletionState(meta);
  const cta =
    completionState === "done"
      ? "Done"
      : completionState === "failed"
        ? "Failed"
        : completionState === "partial"
          ? "Partial"
          : (asString(r.cta) ?? "Open");
  const tone: MobileV2TaskTone =
    completionState === "done"
      ? "success"
      : completionState === "failed"
        ? "danger"
        : completionState === "partial"
          ? "warning"
          : asTone(r.tone);
  return Object.freeze({
    task_id,
    type: asString(r.type) ?? "task",
    title,
    sub: asString(r.sub),
    urgency: asUrgency(r.urgency),
    cta,
    route,
    eta_iso: asString(r.eta_iso),
    priority: Math.max(0, Math.min(100, Math.round(asNumber(r.priority) ?? 50))),
    area: asString(r.area),
    code: asString(r.code),
    action: asString(r.action) ?? "open",
    tone,
    meta,
  });
}

export function parseMobileV2TaskList(value: unknown): ReadonlyArray<MobileV2Task> {
  if (!Array.isArray(value)) return [];
  const out: MobileV2Task[] = [];
  for (const entry of value) {
    const task = parseMobileV2Task(entry);
    if (task !== null) out.push(task);
  }
  return Object.freeze(out);
}

// ---------------------------------------------------------------------------
// Display derivation
//
// The design ScrTasks `TaskRow` (flow-tasks.jsx:723-764) renders, below the
// `sub` line, a chip row of a "Priority" chip + a meta chip. In the design's
// static task object `priority` is a string ('high'|'normal'|'low') and
// `meta` is a pre-baked right-side string. The production envelope instead
// carries `priority` as a 0..100 INT (resolve_fieldops_tasks_v1) and `meta`
// as a structured JSONB object — so the screen derives the chip inputs from
// those typed fields here (pure + unit-tested) rather than in JSX.
// ---------------------------------------------------------------------------

/**
 * Priority threshold for the "Priority" chip. Mirrors the resolver tone
 * ladder (`fieldops_v2_resolve_tone`: `priority >= 75` is the high band
 * that flips the row tone to `warning`). A task at/above this score gets
 * the design's danger "Priority" chip.
 */
export const MOBILE_V2_TASK_HIGH_PRIORITY_THRESHOLD = 75;

/** True when a task is in the high-priority band (design "Priority" chip). */
export function isMobileV2TaskHighPriority(task: MobileV2Task): boolean {
  return task.priority >= MOBILE_V2_TASK_HIGH_PRIORITY_THRESHOLD;
}

function metaNumber(meta: Readonly<Record<string, unknown>>, key: string): number | null {
  const v = meta[key];
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string") {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function metaString(meta: Readonly<Record<string, unknown>>, key: string): string | null {
  const v = meta[key];
  if (typeof v !== "string") return null;
  const trimmed = v.trim();
  return trimmed.length === 0 ? null : trimmed;
}

/** The server resolves the task's collection currency. Null means unrecorded. */
export function deriveMobileV2TaskCodCurrency(task: MobileV2Task): string | null {
  return metaString(task.meta, "cod_currency")?.toUpperCase() ?? null;
}

function normalizeMobileV2TaskCompletionState(
  meta: Readonly<Record<string, unknown>>,
): MobileV2TaskCompletionState | null {
  const raw = metaString(meta, "route_stop_status")?.toLowerCase() ?? null;
  if (raw === "done" || raw === "delivered" || raw === "completed") return "done";
  if (raw === "failed" || raw === "returned" || raw === "cancelled") return "failed";
  if (raw === "partial") return "partial";
  return null;
}

export function deriveMobileV2TaskCompletionState(
  task: MobileV2Task,
): MobileV2TaskCompletionState | null {
  return normalizeMobileV2TaskCompletionState(task.meta);
}

/**
 * Derive the design `TaskRow` meta-chip label from the typed task
 * envelope. Mirrors the design `buildTasks` right-side `meta` strings
 * (`${s.cod} ﷼ COD`, `${p.expectedQty} parcels`, queue counts, …)
 * resolved from the structured `meta` JSONB the RPC actually returns.
 *
 * Precedence: COD amount (delivery/pickup cash) → parcel/box count →
 * queued-writes count. Returns `null` when no meta signal is present, so
 * the screen suppresses the chip (design renders it only when `meta` is
 * truthy).
 */
export function deriveMobileV2TaskMetaLabel(task: MobileV2Task, locale = "en"): string | null {
  const meta = task.meta;
  const completionState = deriveMobileV2TaskCompletionState(task);
  const labels = getStrings(resolveLocaleCode(locale));
  if (completionState !== null) return labels.route.stopStatuses[completionState];
  const cod = metaNumber(meta, "cod_amount");
  if (cod !== null && cod > 0) {
    const currency = deriveMobileV2TaskCodCurrency(task);
    return currency === null
      ? formatMobileV2UnrecordedCod(cod, locale)
      : labels.taskControls.codAmount.replace("{amount}", () =>
          formatMobileV2CurrencyCompact(cod, currency, { grouped: false, locale }));
  }
  const boxes = metaNumber(meta, "box_count");
  if (boxes !== null && boxes > 0) {
    return selectFieldOpsPluralForm(labels.taskControls, "boxCount", locale, boxes)
      .replace("{count}", () => formatMobileV2Number(boxes, locale));
  }
  const queued = metaNumber(meta, "queued");
  if (queued !== null && queued > 0) {
    return labels.taskControls.queuedCount.replace("{count}", () => formatMobileV2Number(queued, locale));
  }
  return null;
}

/** The text a Tasks row or Board card shows: a human title, the code once and the second line. */
export interface MobileV2TaskRowText {
  readonly title: string;
  /** The tracking code, or null when there is none or the title already shows it. */
  readonly code: string | null;
  /**
   * The stop number, the stop's place when the title is not that place, then the parts of the
   * read's `sub` the row does not already show; null when nothing is left.
   */
  readonly sub: string | null;
  /** The planned window in the organization zone as one range value, or its start alone; null without a start. */
  readonly window: string | null;
}

// Meta keys of the task list read that hold the task's own references.
const TASK_REFERENCE_META_KEYS = [
  "display_reference",
  "tracking_number",
  "client_reference_number",
  "parcel_barcode",
] as const;

function sameText(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

// The separator the read already puts between `sub` parts (`CONCAT_WS(' ' || chr(183) || ' ', ...)`).
const ROW_TEXT_SEPARATOR = " · ";

/** Join row text parts, dropping empty parts and parts that repeat an earlier one or an excluded text. */
function joinRowTextParts(parts: ReadonlyArray<string | null>, exclude: ReadonlyArray<string> = []): string | null {
  const kept: string[] = [];
  for (const part of parts) {
    if (part === null || part.trim() === "") continue;
    if ([...exclude, ...kept].some((shown) => sameText(shown, part))) continue;
    kept.push(part.trim());
  }
  return kept.length === 0 ? null : kept.join(ROW_TEXT_SEPARATOR);
}

function parseInstant(value: string | null): Date | null {
  if (value === null) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

/**
 * The task's planned window (`eta_iso` to `meta.window_end_at`) in the organization zone, with the
 * display locale's digits and isolated for Arabic: one `formatRange` value when the window has an end
 * after its start, else the start alone. Null when the task has no start or the zone is not valid.
 */
export function formatMobileV2TaskWindow(task: MobileV2Task, locale = "en", timeZone: string | null = null): string | null {
  const start = parseInstant(task.eta_iso);
  if (start === null) return null;
  const clock = createFieldOpsTimeFormatter(locale, timeZone);
  if (clock.timeZone === null) return null;
  const end = parseInstant(metaString(task.meta, "window_end_at"));
  const text = end !== null && end.getTime() > start.getTime() ? clock.formatRange(start, end) : clock.format(start);
  return isolateFieldOpsValue(text, locale);
}

/**
 * Row text for a task (#2321). The driver list read titles each stop with its shipment
 * reference, which the row also shows as the tracking code, so the title is: the customer
 * name, else the read's title when it is not one of the task's references, else the stop's
 * place (district and street, else area), else the task kind from the catalog. The code shows
 * only when it differs from the title. The second line leads with the stop number, then the
 * place when the title is not the place, then the read's `sub` parts the row does not already show.
 */
export function deriveMobileV2TaskRowText(task: MobileV2Task, locale = "en", timeZone: string | null = null): MobileV2TaskRowText {
  const references = [task.code, ...TASK_REFERENCE_META_KEYS.map((key) => metaString(task.meta, key))]
    .filter((value): value is string => value !== null);
  const readTitle = references.some((reference) => sameText(reference, task.title)) ? null : task.title;
  const district = metaString(task.meta, "district");
  const street = metaString(task.meta, "street");
  const place = joinRowTextParts([district, street]) ?? task.area;
  const title =
    metaString(task.meta, "customer_name") ??
    readTitle ??
    place ??
    formatRouteStopKind(task.type, locale) ??
    task.title;
  const code = task.code !== null && !sameText(task.code, title) ? task.code : null;
  const sequence = metaNumber(task.meta, "sequence_order");
  const stopNumber = sequence !== null && sequence > 0 ? formatRouteStopNumber(Math.round(sequence), locale) : null;
  const shownPlace = place !== null && !sameText(place, title) ? place : null;
  const placeParts = [title, place, district, street].filter((part): part is string => part !== null);
  const readSubParts = (task.sub?.split(ROW_TEXT_SEPARATOR.trim()) ?? []).map((part) => localizeMobileV2ServerPart(part, locale));
  const readSub = joinRowTextParts(readSubParts, placeParts);
  const sub = joinRowTextParts([stopNumber, shownPlace, readSub], [title]);
  return { title, code, sub, window: formatMobileV2TaskWindow(task, locale, timeZone) };
}

/** The row's second line: the window first, so a narrow row never cuts it off, then the stop and place. */
export function joinMobileV2TaskSecondLine(text: MobileV2TaskRowText): string | null {
  return joinRowTextParts([text.window, text.sub]);
}

// ---------------------------------------------------------------------------
// Sorting + grouping
// ---------------------------------------------------------------------------

/** Smart default order — urgency × priority desc × eta asc × code asc. */
export function sortMobileV2TasksSmart(
  tasks: ReadonlyArray<MobileV2Task>,
): ReadonlyArray<MobileV2Task> {
  const copy = [...tasks];
  copy.sort((a, b) => {
    const u = URGENCY_ORDER[a.urgency] - URGENCY_ORDER[b.urgency];
    if (u !== 0) return u;
    if (a.priority !== b.priority) return b.priority - a.priority;
    const aEta = a.eta_iso !== null ? Date.parse(a.eta_iso) : Number.POSITIVE_INFINITY;
    const bEta = b.eta_iso !== null ? Date.parse(b.eta_iso) : Number.POSITIVE_INFINITY;
    if (aEta !== bEta) return aEta - bEta;
    return (a.code ?? a.task_id).localeCompare(b.code ?? b.task_id);
  });
  return Object.freeze(copy);
}

export type MobileV2TaskSortMode = "smart" | "eta" | "priority" | "area";

/** Cycle through available sort modes (smart → eta → priority → area → smart). */
export const MOBILE_V2_TASK_SORT_MODES: ReadonlyArray<MobileV2TaskSortMode> = Object.freeze([
  "smart",
  "eta",
  "priority",
  "area",
]);

export function nextMobileV2TaskSortMode(current: MobileV2TaskSortMode): MobileV2TaskSortMode {
  const idx = MOBILE_V2_TASK_SORT_MODES.indexOf(current);
  const next = MOBILE_V2_TASK_SORT_MODES[(idx + 1) % MOBILE_V2_TASK_SORT_MODES.length];
  return next ?? "smart";
}

const SORT_MODE_LABELS: Readonly<Record<MobileV2TaskSortMode, string>> = Object.freeze({
  smart: "Smart",
  eta: "ETA",
  priority: "Priority",
  area: "Area",
});

export function getMobileV2TaskSortModeLabel(mode: MobileV2TaskSortMode): string {
  return SORT_MODE_LABELS[mode] ?? "Smart";
}

export function sortMobileV2TasksBy(
  tasks: ReadonlyArray<MobileV2Task>,
  mode: MobileV2TaskSortMode,
): ReadonlyArray<MobileV2Task> {
  if (mode === "smart") return sortMobileV2TasksSmart(tasks);
  const copy = [...tasks];
  if (mode === "eta") {
    copy.sort((a, b) => {
      const aEta = a.eta_iso !== null ? Date.parse(a.eta_iso) : Number.POSITIVE_INFINITY;
      const bEta = b.eta_iso !== null ? Date.parse(b.eta_iso) : Number.POSITIVE_INFINITY;
      if (aEta !== bEta) return aEta - bEta;
      return (a.code ?? a.task_id).localeCompare(b.code ?? b.task_id);
    });
  } else if (mode === "priority") {
    copy.sort((a, b) => {
      if (a.priority !== b.priority) return b.priority - a.priority;
      return (a.code ?? a.task_id).localeCompare(b.code ?? b.task_id);
    });
  } else if (mode === "area") {
    copy.sort((a, b) => {
      const aArea = a.area ?? "";
      const bArea = b.area ?? "";
      const c = aArea.localeCompare(bArea);
      if (c !== 0) return c;
      return (a.code ?? a.task_id).localeCompare(b.code ?? b.task_id);
    });
  }
  return Object.freeze(copy);
}

export interface MobileV2TaskGroup {
  readonly key: MobileV2TaskUrgency;
  readonly label: string;
  readonly count: number;
  readonly tasks: ReadonlyArray<MobileV2Task>;
}

const GROUP_LABELS: Readonly<Record<MobileV2TaskUrgency, string>> = Object.freeze({
  now: "Now",
  today: "Today",
  later: "Later",
});

/** Aggregated KPI counts driving the Tasks hero strip
 *  (Now / Today / Later / Total). Mirrors the design's ScrTasks counts. */
export interface MobileV2TaskKpiCounts {
  readonly now: number;
  readonly today: number;
  readonly later: number;
  readonly all: number;
}

/** Count tasks by urgency bucket. Pure helper — no react state, easy to test. */
export function computeMobileV2TaskKpiCounts(
  tasks: ReadonlyArray<MobileV2Task>,
): MobileV2TaskKpiCounts {
  let now = 0;
  let today = 0;
  let later = 0;
  for (const t of tasks) {
    if (t.urgency === "now") now += 1;
    else if (t.urgency === "today") today += 1;
    else later += 1;
  }
  return Object.freeze({ now, today, later, all: tasks.length });
}

/** Group tasks by urgency. Empty groups are dropped. */
export function groupMobileV2TasksByUrgency(
  tasks: ReadonlyArray<MobileV2Task>,
): ReadonlyArray<MobileV2TaskGroup> {
  const buckets: Record<MobileV2TaskUrgency, MobileV2Task[]> = {
    now: [],
    today: [],
    later: [],
  };
  for (const task of tasks) {
    buckets[task.urgency].push(task);
  }
  const out: MobileV2TaskGroup[] = [];
  for (const key of ["now", "today", "later"] as const) {
    const list = buckets[key];
    if (list.length === 0) continue;
    out.push(
      Object.freeze({
        key,
        label: GROUP_LABELS[key],
        count: list.length,
        tasks: Object.freeze(list),
      }),
    );
  }
  return Object.freeze(out);
}

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

/**
 * Filter tasks by a search query. Matches against title, sub, code, area, and
 * task_id (case-insensitive substring). Empty / whitespace query is a passthrough.
 */
export function filterMobileV2TasksByQuery(
  tasks: ReadonlyArray<MobileV2Task>,
  query: string,
): ReadonlyArray<MobileV2Task> {
  const trimmed = query.trim().toLowerCase();
  if (trimmed.length === 0) return tasks;
  const out: MobileV2Task[] = [];
  for (const task of tasks) {
    const haystack = [
      task.title,
      task.sub ?? "",
      task.code ?? "",
      task.area ?? "",
      task.task_id,
      task.type,
    ]
      .join(" ")
      .toLowerCase();
    if (haystack.includes(trimmed)) out.push(task);
  }
  return Object.freeze(out);
}
