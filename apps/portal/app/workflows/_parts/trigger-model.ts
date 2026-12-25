import type { Rec } from "./data";
import { text } from "./data";

export type ScheduleKind = "interval" | "daily" | "weekly";
export type IntervalUnit = "minutes" | "hours" | "days" | "seconds";
export type ScheduleForm = { kind: ScheduleKind; every: string; unit: IntervalUnit; at: string; days: number[]; zone: string };

export const UNIT_SECONDS: Record<IntervalUnit, number> = { seconds: 1, minutes: 60, hours: 3600, days: 86400 };
/** The week as people here read it. */
export const WEEK = [0, 1, 2, 3, 4, 5, 6];

const positive = (value: unknown) => {
  const amount = Number(value);
  return Number.isFinite(amount) && amount > 0 ? Math.trunc(amount) : null;
};

/** hh:mm, or null when it is not a time of day. */
export function clock(value: unknown): string | null {
  const match = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(text(value));
  if (!match || Number(match[1]) > 23 || Number(match[2]) > 59) return null;
  return `${match[1]!.padStart(2, "0")}:${match[2]}`;
}

function atOf(schedule: Rec): string | null {
  if (text(schedule.at_time)) return clock(schedule.at_time);
  if (schedule.hour === undefined || schedule.minute === undefined) return null;
  return clock(`${schedule.hour}:${String(schedule.minute).padStart(2, "0")}`);
}

function daysOf(schedule: Rec): number[] {
  const list = Array.isArray(schedule.days_of_week) ? schedule.days_of_week : schedule.weekday === undefined ? [] : [schedule.weekday];
  return [...new Set(list.map(Number).filter((day) => WEEK.includes(day)))].sort((a, b) => a - b);
}

export function readSchedule(value: unknown, zone: string): ScheduleForm {
  const schedule = (value && typeof value === "object" && !Array.isArray(value) ? value : {}) as Rec;
  const type = text(schedule.type).toLowerCase();
  const seconds = positive(schedule.interval_seconds) ?? positive(schedule.every_seconds);
  const unit = seconds ? (["days", "hours", "minutes"] as const).find((key) => seconds % UNIT_SECONDS[key] === 0) ?? "seconds" : "hours";
  const days = daysOf(schedule);
  return {
    kind: type === "daily" || type === "weekly" ? type : "interval",
    every: seconds ? String(seconds / UNIT_SECONDS[unit]) : value ? "" : "1",
    unit,
    at: atOf(schedule) ?? "09:00",
    days: days.length ? days : [0],
    zone: text(schedule.timezone) || zone,
  };
}

/** The stored schedule, or the field that has to be fixed first. */
export function writeSchedule(form: ScheduleForm): { schedule: Rec } | { wrong: "every" | "at" | "days" } {
  if (form.kind === "interval") {
    const every = Number(form.every);
    const seconds = form.every.trim() && Number.isFinite(every) ? Math.trunc(every * UNIT_SECONDS[form.unit]) : 0;
    return seconds > 0 ? { schedule: { type: "interval", interval_seconds: seconds, timezone: form.zone } } : { wrong: "every" };
  }
  const at = clock(form.at);
  if (!at) return { wrong: "at" };
  if (form.kind === "daily") return { schedule: { type: "daily", at_time: at, timezone: form.zone } };
  return form.days.length
    ? { schedule: { type: "weekly", days_of_week: [...form.days].sort((a, b) => a - b), at_time: at, timezone: form.zone } }
    : { wrong: "days" };
}

/** Every time zone this browser knows: the organization's first, then the one already saved. */
export const zoneChoices = (organization: string, saved: string) => [...new Set([organization, saved, "UTC", ...Intl.supportedValuesOf("timeZone")])];
export const zoneKey = (zone: string) => zone.replace(/\W+/g, "_").toLowerCase();

/** A zone without a name of its own in the messages, such as "France Time · Europe/Paris". */
export function zoneLabel(zone: string, locale: string) {
  try {
    const name = new Intl.DateTimeFormat(locale, { timeZone: zone, timeZoneName: "shortGeneric" }).formatToParts().find((part) => part.type === "timeZoneName")?.value;
    return name ? `${name} · \u2066${zone}\u2069` : zone;
  } catch {
    return zone;
  }
}
