// #1453 (https://github.com/MasarX/masarx-platform/pull/1592#issuecomment-7388857930, findings 1, 2 and 4): FieldOps relative times take the FieldOps numeral policy's digits, the
// organization time zone for the 7-day date, and the web's wording. Expected text is written out by hand from the
// .nvmrc Node's output; it is never built from Intl, the helpers or a catalog. Every case passes its language,
// time zone and "now".
import { formatRelativeTime } from "@masarx/config";
import { formatClockTime, formatRelativeAge } from "../../../apps/fieldops/src/mobile-outbox-aging";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
// 7 days before this "now" is 2026-04-14 22:30 UTC: Apr 15 in Riyadh, Apr 14 in UTC and New York.
const NOW = Date.parse("2026-04-21T22:30:00.000Z");
const ORG_ZONE = "Asia/Riyadh";

// The full display locale (language plus region) sets the digits (Design ruling on #1774, 7400976623): `ar-AE` is
// Latin and `ar-SA` Arabic-Indic, and `ar-SA` keeps the Gregorian calendar (DESIGN.md), not its Hijri default.
describe("FieldOps digits follow the FieldOps numeral policy", () => {
  test.each([
    ["ar", "قبل ٥ دقائق", "قبل ٣ أيام", "١٥ أبريل ٢٠٢٦"],
    ["ar_AE", "قبل 5 دقائق", "قبل 3 أيام", "15 أبريل 2026"],
    ["ar-AE", "قبل 5 دقائق", "قبل 3 أيام", "15 أبريل 2026"],
    ["ar-SA", "قبل ٥ دقائق", "قبل ٣ أيام", "١٥ أبريل ٢٠٢٦"],
    ["en", "5m ago", "3d ago", "Apr 15, 2026"],
    // A display language with no FieldOps catalog reads its catalog language (English), never Urdu month names.
    ["ur-PK", "5m ago", "3d ago", "Apr 15, 2026"],
  ])("%s", (locale, minutes, days, date) => {
    expect(formatRelativeAge(5 * MINUTE, locale, ORG_ZONE, NOW)).toBe(minutes);
    expect(formatRelativeAge(3 * DAY, locale, ORG_ZONE, NOW)).toBe(days);
    expect(formatRelativeAge(7 * DAY, locale, ORG_ZONE, NOW)).toBe(date);
  });
});

describe("the 7-day date uses the organization time zone it is given", () => {
  test("a near-midnight instant lands on the organization's calendar day", () => {
    expect(formatRelativeAge(7 * DAY, "en", "Asia/Riyadh", NOW)).toBe("Apr 15, 2026");
    expect(formatRelativeAge(7 * DAY, "en", "America/New_York", NOW)).toBe("Apr 14, 2026");
    expect(formatRelativeAge(7 * DAY, "ar", "Asia/Riyadh", NOW)).toBe("١٥ أبريل ٢٠٢٦");
    expect(formatRelativeAge(7 * DAY, "ar", "America/New_York", NOW)).toBe("١٤ أبريل ٢٠٢٦");
  });

  test("an organization with no zone reads UTC, the server default, not the device zone", () => {
    expect(formatRelativeAge(7 * DAY, "en", null, NOW)).toBe("Apr 14, 2026");
    expect(formatRelativeAge(7 * DAY, "en", undefined, NOW)).toBe("Apr 14, 2026");
  });

  // An organization zone this device's Intl does not know, or an empty one, reads UTC instead of throwing.
  test.each([
    ["en", "Not/A_Zone", "Apr 14, 2026"],
    ["en", "", "Apr 14, 2026"],
    ["en", "  ", "Apr 14, 2026"],
    ["ar", "Not/A_Zone", "١٤ أبريل ٢٠٢٦"],
    ["ar", "", "١٤ أبريل ٢٠٢٦"],
    ["ar_AE", "Not/A_Zone", "14 أبريل 2026"],
    ["ar_AE", "", "14 أبريل 2026"],
  ])("%s with the zone %p reads the UTC date", (locale, zone, date) => {
    expect(formatRelativeAge(7 * DAY, locale, zone, NOW)).toBe(date);
  });
});

describe("a language tag Intl rejects reads its FieldOps language instead of throwing", () => {
  test.each([
    ["ar-u-nu-latn", "قبل ٥ دقائق", "١٥ أبريل ٢٠٢٦"],
    ["not a locale", "5m ago", "Apr 15, 2026"],
  ])("%p", (locale, minutes, date) => {
    expect(formatRelativeAge(5 * MINUTE, locale, ORG_ZONE, NOW)).toBe(minutes);
    expect(formatRelativeAge(7 * DAY, locale, ORG_ZONE, NOW)).toBe(date);
  });
});

// The inbox chat time (https://github.com/MasarX/masarx-platform/pull/1592#issuecomment-7402710753, finding 3): display language, FieldOps digits and the organization zone, never the
// device's locale or zone. 06:05 UTC is 09:05 in Riyadh.
describe("FieldOps clock time", () => {
  const AT = Date.parse("2026-04-21T06:05:00.000Z");
  test.each([
    ["en", ORG_ZONE, "09:05 AM"],
    ["ar", ORG_ZONE, "٠٩:٠٥ ص"],
    ["ar-AE", ORG_ZONE, "09:05 ص"],
    ["ur-PK", ORG_ZONE, "09:05 AM"],
    ["en", null, "06:05 AM"],
    ["en", "Not/A_Zone", "06:05 AM"],
  ])("%s in %p", (locale, zone, time) => {
    expect(formatClockTime(AT, locale, zone)).toBe(time);
  });

  test("an unreadable instant reads as a dash", () => {
    expect(formatClockTime(Number.NaN, "en", ORG_ZONE)).toBe("—");
  });
});

describe("FieldOps and the web rule give the same words at every step", () => {
  const webRule = (ago: number, locale: string) =>
    formatRelativeTime(NOW - ago, NOW, locale, ORG_ZONE);

  // [time before now, English (web and FieldOps), Arabic web (bare `ar`), Arabic FieldOps (Arabic-Indic digits)].
  // A negative time is a future instant, which reads as now.
  test.each([
    [0, "now", "الآن", "الآن"],
    [30 * SECOND, "now", "الآن", "الآن"],
    [MINUTE - 1, "now", "الآن", "الآن"],
    [MINUTE, "1m ago", "قبل دقيقة واحدة", "قبل دقيقة واحدة"],
    [2 * MINUTE, "2m ago", "قبل دقيقتين", "قبل دقيقتين"],
    [5 * MINUTE, "5m ago", "قبل 5 دقائق", "قبل ٥ دقائق"],
    [11 * MINUTE, "11m ago", "قبل 11 دقيقة", "قبل ١١ دقيقة"],
    [HOUR - 1, "59m ago", "قبل 59 دقيقة", "قبل ٥٩ دقيقة"],
    [HOUR, "1h ago", "قبل ساعة واحدة", "قبل ساعة واحدة"],
    [2 * HOUR, "2h ago", "قبل ساعتين", "قبل ساعتين"],
    [3 * HOUR, "3h ago", "قبل 3 ساعات", "قبل ٣ ساعات"],
    [DAY - 1, "23h ago", "قبل 23 ساعة", "قبل ٢٣ ساعة"],
    [DAY, "yesterday", "أمس", "أمس"],
    [2 * DAY, "2d ago", "أول أمس", "أول أمس"],
    [3 * DAY, "3d ago", "قبل 3 أيام", "قبل ٣ أيام"],
    [7 * DAY - 1, "6d ago", "قبل 6 أيام", "قبل ٦ أيام"],
    [7 * DAY, "Apr 15, 2026", "15 أبريل 2026", "١٥ أبريل ٢٠٢٦"],
    [30 * DAY, "Mar 23, 2026", "23 مارس 2026", "٢٣ مارس ٢٠٢٦"],
    [400 * DAY, "Mar 18, 2025", "18 مارس 2025", "١٨ مارس ٢٠٢٥"],
    [-5 * MINUTE, "now", "الآن", "الآن"],
    [-3 * DAY, "now", "الآن", "الآن"],
  ])("%p ms before now", (ago, en, arWeb, arFieldOps) => {
    expect(webRule(ago, "en")).toBe(en);
    expect(formatRelativeAge(ago, "en", ORG_ZONE, NOW)).toBe(en);
    expect(webRule(ago, "ar")).toBe(arWeb);
    expect(formatRelativeAge(ago, "ar", ORG_ZONE, NOW)).toBe(arFieldOps);
  });
});
