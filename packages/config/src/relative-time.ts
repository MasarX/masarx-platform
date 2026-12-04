// One relative-time rule for every app (#1453). Web apps render a step through
// Intl.RelativeTimeFormat; FieldOps runs on Hermes, which has no
// RelativeTimeFormat or PluralRules, so it renders the same step from catalog
// templates: abbreviated units in English, full words in Arabic (ICU plural
// forms, because Arabic has no conventional abbreviation for these units).

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** From this many days on, a relative time shows as a date. */
export const RELATIVE_TIME_DATE_FROM_DAYS = 7;

export type RelativeTimeStep =
  | { readonly unit: "now" }
  | { readonly unit: "minute" | "hour" | "day"; readonly value: number }
  | { readonly unit: "date"; readonly at: number };

/** The step for an instant seen at `nowMs`; null when either instant is not a finite number. */
export function resolveRelativeTimeStep(thenMs: number, nowMs: number): RelativeTimeStep | null {
  if (!Number.isFinite(thenMs) || !Number.isFinite(nowMs)) return null;
  // Past-only: a future instant (clock skew) reads as now.
  const elapsed = Math.max(0, nowMs - thenMs);
  if (elapsed < MINUTE_MS) return { unit: "now" };
  if (elapsed < HOUR_MS) return { unit: "minute", value: Math.floor(elapsed / MINUTE_MS) };
  if (elapsed < DAY_MS) return { unit: "hour", value: Math.floor(elapsed / HOUR_MS) };
  if (elapsed < RELATIVE_TIME_DATE_FROM_DAYS * DAY_MS) return { unit: "day", value: Math.floor(elapsed / DAY_MS) };
  return { unit: "date", at: thenMs };
}

/**
 * A Gregorian date (DESIGN.md; `ar-SA` may default to the Hijri calendar) in the given language and display time
 * zone; never the runtime's zone.
 */
export function formatRelativeDate(atMs: number, locale: string, timeZone: string): string {
  return new Intl.DateTimeFormat(locale, { year: "numeric", month: "short", day: "numeric", timeZone, calendar: "gregory" }).format(atMs);
}

/** One signed unit through Intl.RelativeTimeFormat, as every web relative time renders. */
export function formatRelativeUnit(value: number, unit: Intl.RelativeTimeFormatUnit, locale: string): string {
  return new Intl.RelativeTimeFormat(locale, { numeric: "auto", style: "narrow" }).format(value, unit);
}

/**
 * Web renderer: the rule's step through Intl.RelativeTimeFormat, and the 7-day date in the display time zone the
 * caller passes (never the runtime's); null for an unreadable instant.
 */
export function formatRelativeTime(thenMs: number, nowMs: number, locale: string, timeZone: string): string | null {
  const step = resolveRelativeTimeStep(thenMs, nowMs);
  if (!step) return null;
  if (step.unit === "date") return formatRelativeDate(step.at, locale, timeZone);
  return step.unit === "now" ? formatRelativeUnit(0, "second", locale) : formatRelativeUnit(-step.value, step.unit, locale);
}

/**
 * Catalog templates (`ui.relativeTime`): `now`, and `minute`, `hour` and `day`, each either a `{count}` template
 * or an ICU plural (`{count, plural, one {...} other {# ...}}`).
 */
export type RelativeTimeTemplates = { readonly now: string; readonly minute: string; readonly hour: string; readonly day: string };

// shortcut: CLDR cardinal rules for the shipped languages (en, ar) only, because Hermes has no Intl.PluralRules;
// use Intl.PluralRules when Hermes ships it or a third language is added.
function pluralCategory(locale: string, count: number): string {
  if (locale.toLowerCase().split("-")[0] !== "ar") return count === 1 ? "one" : "other";
  const rem = count % 100;
  return count === 0 ? "zero" : count === 1 ? "one" : count === 2 ? "two" : rem >= 3 && rem <= 10 ? "few" : rem >= 11 ? "many" : "other";
}

/** Fills a `{count}` template, or picks the count's form from an ICU plural template. */
function fillCountTemplate(template: string, count: number, locale: string): string {
  const formatted = new Intl.NumberFormat(locale).format(count);
  const plural = /^\{count, plural,(.*)\}$/.exec(template);
  if (!plural) return template.replace("{count}", formatted);
  // Split on "}" instead of a selector regex: linear on any input (CodeQL js/polynomial-redos).
  const forms = new Map<string, string>();
  for (const part of plural[1]!.split("}")) {
    const open = part.indexOf("{");
    // The selector is the last word before "{", as ICU reads it.
    if (open > 0) forms.set(part.slice(0, open).trim().split(" ").pop()!, part.slice(open + 1));
  }
  return (forms.get(pluralCategory(locale, count)) ?? forms.get("other") ?? "").replace("#", formatted);
}

/**
 * Template renderer for runtimes without Intl.RelativeTimeFormat, with the 7-day date in the display time zone the
 * caller passes; null for an unreadable instant.
 */
export function formatRelativeTimeFromTemplates(
  thenMs: number,
  nowMs: number,
  locale: string,
  templates: RelativeTimeTemplates,
  timeZone: string,
): string | null {
  const step = resolveRelativeTimeStep(thenMs, nowMs);
  if (!step) return null;
  if (step.unit === "date") return formatRelativeDate(step.at, locale, timeZone);
  if (step.unit === "now") return templates.now;
  return fillCountTemplate(templates[step.unit], step.value, locale);
}
