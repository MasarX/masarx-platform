// Issue #1453: one relative-time rule in @masarx/config, rendered by the web
// renderer (Intl.RelativeTimeFormat) and the FieldOps template renderer
// (catalog templates). Expected text is written out by hand from a CI run on
// the .nvmrc Node; it is never built from Intl, the helpers or a catalog.
import * as fs from "fs";
import * as path from "path";
import {
  RELATIVE_TIME_DATE_FROM_DAYS,
  formatRelativeTime,
  formatRelativeTimeFromTemplates,
  resolveRelativeTimeStep,
} from "@masarx/config";
import * as en from "../../packages/config/messages/en.json";
import * as ar from "../../packages/config/messages/ar.json";
import { formatRelativeAge } from "../../apps/fieldops/src/mobile-outbox-aging";
import { deriveEntryDiagnostics } from "../../apps/fieldops/src/screens/outbox-screen-helpers";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
// 22:30 UTC is 01:30 the next day in Riyadh, so the date fallback shows which zone it used.
const NOW = Date.parse("2026-04-21T22:30:00.000Z");
const ZONE = "Asia/Riyadh";
const area = (lang: string, name: string) =>
  fs.readFileSync(path.join(__dirname, "../../apps/console-v2/src/lib/seed-raw/i18n/areas", lang, `${name}.ts`), "utf8");

describe("relative-time rule", () => {
  test.each([
    [0, { unit: "now" }],
    [30 * SECOND, { unit: "now" }],
    [MINUTE - 1, { unit: "now" }],
    [MINUTE, { unit: "minute", value: 1 }],
    [HOUR - 1, { unit: "minute", value: 59 }],
    [HOUR, { unit: "hour", value: 1 }],
    [DAY - 1, { unit: "hour", value: 23 }],
    [DAY, { unit: "day", value: 1 }],
    [7 * DAY - 1, { unit: "day", value: 6 }],
    [7 * DAY, { unit: "date", at: NOW - 7 * DAY }],
  ])("%s ms ago", (ago, step) => {
    expect(resolveRelativeTimeStep(NOW - ago, NOW)).toEqual(step);
  });

  test("a future instant and a negative interval read as now", () => {
    expect(resolveRelativeTimeStep(NOW + 5 * MINUTE, NOW)).toEqual({ unit: "now" });
    expect(resolveRelativeTimeStep(NOW + 3 * DAY, NOW)).toEqual({ unit: "now" });
  });

  test("an unreadable instant has no step", () => {
    expect(resolveRelativeTimeStep(Number.NaN, NOW)).toBeNull();
    expect(resolveRelativeTimeStep(NOW, Number.POSITIVE_INFINITY)).toBeNull();
    expect(formatRelativeTime(Number.NaN, NOW, "en", ZONE)).toBeNull();
    expect(formatRelativeTimeFromTemplates(Number.NaN, NOW, "en", en.ui.relativeTime, ZONE)).toBeNull();
  });

  test("dates start at seven days", () => {
    expect(RELATIVE_TIME_DATE_FROM_DAYS).toBe(7);
  });
});

describe.each([
  {
    locale: "en",
    web: { now: "now", minute: "5m ago", hour: "3h ago", day: "6d ago" },
    catalog: { now: "now", minute: "5m ago", hour: "3h ago", day: "6d ago" },
    date: "Apr 15, 2026",
  },
  {
    locale: "ar",
    web: { now: "الآن", minute: "قبل 5 دقائق", hour: "قبل 3 ساعات", day: "قبل 6 أيام" },
    catalog: { now: "الآن", minute: "قبل 5 دقائق", hour: "قبل 3 ساعات", day: "قبل 6 أيام" },
    date: "15 أبريل 2026",
  },
])("relative time in $locale", ({ locale, web, catalog, date }) => {
  // The template renderer reads the shared catalog's templates for this language.
  const templates = (locale === "ar" ? ar : en).ui.relativeTime;
  // Both renderers take the display time zone as a required argument (#1453 finding 2; https://github.com/MasarX/masarx-platform/pull/1592#issuecomment-7402126085, finding 5).
  const webInZone = (then: number, now: number) => formatRelativeTime(then, now, locale, ZONE);
  const fromTemplates = (then: number, now: number) => formatRelativeTimeFromTemplates(then, now, locale, templates, ZONE);
  test.each([
    ["web", webInZone, web],
    ["template", fromTemplates, catalog],
  ] as const)("%s renderer: steps, clamp and date fallback", (_name, render, text) => {
    expect(render(NOW, NOW)).toBe(text.now);
    expect(render(NOW + 5 * MINUTE, NOW)).toBe(text.now);
    expect(render(NOW - 5 * MINUTE, NOW)).toBe(text.minute);
    expect(render(NOW - 3 * HOUR, NOW)).toBe(text.hour);
    expect(render(NOW - 6 * DAY, NOW)).toBe(text.day);
    expect(render(NOW - 7 * DAY, NOW)).toBe(date);
  });
});

// DESIGN.md: dates are Gregorian. Some ICU versions default `ar-SA` to the Umm al-Qura (Hijri) calendar; the
// explicit Hijri tag shows the web renderer overrides it (without the override it reads "٢٧ شوال ١٤٤٧ هـ").
describe("the web 7-day date is Gregorian", () => {
  test.each([
    ["ar-SA", "١٥ أبريل ٢٠٢٦"],
    ["ar-SA-u-ca-islamic-umalqura", "١٥ أبريل ٢٠٢٦"],
  ])("%s", (locale, date) => {
    expect(formatRelativeTime(NOW - 7 * DAY, NOW, locale, ZONE)).toBe(date);
  });
});

describe("template renderer plural forms", () => {
  const ago = (ms: number, lang: "en" | "ar") =>
    formatRelativeTimeFromTemplates(NOW - ms, NOW, lang, (lang === "ar" ? ar : en).ui.relativeTime, ZONE);

  test("Arabic spells each unit out in its plural form, never a one-letter abbreviation", () => {
    expect([1, 2, 3, 10, 11, 59].map((n) => ago(n * MINUTE, "ar"))).toEqual([
      "قبل دقيقة واحدة", "قبل دقيقتين", "قبل 3 دقائق", "قبل 10 دقائق", "قبل 11 دقيقة", "قبل 59 دقيقة",
    ]);
    expect([1, 2, 3, 11, 23].map((n) => ago(n * HOUR, "ar"))).toEqual([
      "قبل ساعة واحدة", "قبل ساعتين", "قبل 3 ساعات", "قبل 11 ساعة", "قبل 23 ساعة",
    ]);
    expect([1, 2, 3, 6].map((n) => ago(n * DAY, "ar"))).toEqual(["أمس", "أول أمس", "قبل 3 أيام", "قبل 6 أيام"]);
  });

  test("English keeps the abbreviated units, and one day reads yesterday as on the web", () => {
    expect([1, 2, 11].map((n) => ago(n * MINUTE, "en"))).toEqual(["1m ago", "2m ago", "11m ago"]);
    expect([1, 2].map((n) => ago(n * DAY, "en"))).toEqual(["yesterday", "2d ago"]);
  });

  test("a malformed plural template reads in linear time (CodeQL js/polynomial-redos)", () => {
    // The earlier selector regex backtracked quadratically on a long run of word characters with no "{".
    const zeros = "0".repeat(100_000);
    const render = (minute: string) =>
      formatRelativeTimeFromTemplates(NOW - 5 * MINUTE, NOW, "en", { ...en.ui.relativeTime, minute }, ZONE);
    const started = Date.now();
    expect(render(`{count, plural, ${zeros}}`)).toBe("");
    expect(render(`{count, plural, ${zeros} other {# min}}`)).toBe("5 min");
    expect(render(`{count, plural, one {# min} other {${zeros}}}`)).toBe(zeros);
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});

describe("FieldOps callers", () => {
  test("the outbox age shows its 7-day date in the given time zone", () => {
    expect(formatRelativeAge(7 * DAY, "en", "UTC", NOW)).toBe("Apr 14, 2026");
    expect(formatRelativeAge(7 * DAY, "en", ZONE, NOW)).toBe("Apr 15, 2026");
    expect(formatRelativeAge(7 * DAY, "ar", ZONE, NOW)).toBe("١٥ أبريل ٢٠٢٦");
  });

  test("outbox diagnostics take the reader's language and the FieldOps digits", () => {
    const entry = { id: "a", created_at: NOW - 5 * MINUTE };
    expect(deriveEntryDiagnostics(entry, NOW, "ar", ZONE).createdAtRelative).toBe("قبل ٥ دقائق");
    expect(deriveEntryDiagnostics(entry, NOW, "en", ZONE).createdAtRelative).toBe("5m ago");
  });
});

describe("catalogs after the consolidation", () => {
  test("the shared catalogs drop the table-cell copies and hold the templates in both languages", () => {
    for (const catalog of [en, ar]) {
      expect((catalog.ui.resourceTable as Record<string, unknown>).cell).toBeUndefined();
      expect(Object.keys(catalog.ui.relativeTime).sort()).toEqual(["day", "hour", "minute", "now"]);
    }
    for (const unit of ["now", "minute", "hour", "day"] as const) {
      expect(ar.ui.relativeTime[unit]).not.toBe(en.ui.relativeTime[unit]);
    }
  });

  test.each(["en", "ar"])("Console V2 %s catalogs drop the hand-written relative-time keys", (lang) => {
    const removed = /\b(justNow|minutesAgo|hoursAgo|daysAgo|seenJustNow|seenMinutes|seenHours|seenDays|secondsAgo|inDays)\s*:/;
    for (const name of ["shell", "fleet", "finance"]) expect(area(lang, name)).not.toMatch(removed);
  });

  test("the live chip and dispute copy take the rule's {time}, not a hand-written '{age} ago'", () => {
    for (const lang of ["en", "ar"]) expect(area(lang, "operate-live")).not.toMatch(/\{age\}/);
    expect(area("en", "operate-live")).toMatch(/connectedTitle: 'Connected\. Last change \{time\}\.'[\s\S]*lastUpdate: 'last update \{time\}'/);
    expect(area("ar", "operate-live")).toMatch(/connectedTitle: 'متصل\. آخر تغيير \{time\}\.'[\s\S]*lastUpdate: 'آخر تحديث \{time\}'/);
    expect(area("en", "finance")).toContain("agingTitle: 'Filed {time} · SLA {hours}h'");
    expect(area("ar", "finance")).toContain("agingTitle: 'قُدّم {time} · المهلة {hours} ساعة'");
  });
});
