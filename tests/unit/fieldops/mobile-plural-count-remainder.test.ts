// The last FieldOps count messages with one fixed form pick their CLDR plural category (#1270):
// Arabic zero, one, two, few, many and other; English one and other. A count before a fixed noun
// or adjective names one and two in the word, with no numeral ("فاشلة واحدة", "فاشلتان"). In a
// done/total ratio the word follows the total and both numerals stay. Every expected value is typed.
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import {
  AR_STRINGS,
  EN_STRINGS,
  selectFieldOpsPluralForm,
  type FieldOpsStrings,
} from "../../../apps/fieldops/src/i18n";
import { resolveSyncBannerState } from "../../../apps/fieldops/src/mobile-v2-shell-helpers";

const APP = resolve(__dirname, "../../../apps/fieldops");
const COUNTS = [0, 1, 2, 3, 11, 100] as const;

type Fill = (count: number) => Readonly<Record<string, string>>;
const COUNT: Fill = (count) => ({ count: String(count) });

function render(
  strings: FieldOpsStrings,
  group: keyof FieldOpsStrings,
  prefix: string,
  locale: string,
  count: number,
  fill: Fill = COUNT,
): string {
  const forms = strings[group] as unknown as Readonly<Record<string, string>>;
  const values = fill(count);
  return selectFieldOpsPluralForm(forms, prefix, locale, count).replace(
    /\{(\w+)\}/g,
    (placeholder, key: string) => values[key] ?? placeholder,
  );
}

// [group, family, placeholders for a count, Arabic at 0, 1, 2, 3, 11, 100, English at 1 and 2]
type Family = readonly [keyof FieldOpsStrings, string, Fill, readonly string[], readonly [string, string]];

const FAILED = ["0 فاشلات", "فاشلة واحدة", "فاشلتان", "3 فاشلات", "11 فاشلة", "100 فاشلة"];
const PENDING = ["0 معلّقات", "معلّقة واحدة", "معلّقتان", "3 معلّقات", "11 معلّقة", "100 معلّقة"];
const ACTIVE = ["0 نشطات", "نشطة واحدة", "نشطتان", "3 نشطات", "11 نشطة", "100 نشطة"];

const FAMILIES: readonly Family[] = [
  ["header", "returnsFailed", COUNT, FAILED, ["1 failed", "2 failed"]],
  ["header", "returnsReturned", COUNT,
    ["0 مرتجعات", "مرتجعة واحدة", "مرتجعتان", "3 مرتجعات", "11 مرتجعة", "100 مرتجعة"],
    ["1 returned", "2 returned"]],
  ["shell", "pendingOffline", COUNT,
    ["0 معلّقات · غير متصل", "معلّقة واحدة · غير متصل", "معلّقتان · غير متصل", "3 معلّقات · غير متصل", "11 معلّقة · غير متصل", "100 معلّقة · غير متصل"],
    ["1 pending · offline", "2 pending · offline"]],
  ["shell", "pendingSync", COUNT,
    ["0 معلّقات · مزامنة", "معلّقة واحدة · مزامنة", "معلّقتان · مزامنة", "3 معلّقات · مزامنة", "11 معلّقة · مزامنة", "100 معلّقة · مزامنة"],
    ["1 pending · sync", "2 pending · sync"]],
  ["shell", "tabPending", (count) => ({ label: "Tab", count: String(count) }),
    ["Tab، 0 معلّقات", "Tab، معلّقة واحدة", "Tab، معلّقتان", "Tab، 3 معلّقات", "Tab، 11 معلّقة", "Tab، 100 معلّقة"],
    ["Tab, 1 pending", "Tab, 2 pending"]],
  ["today", "pendingCount", COUNT, PENDING, ["1 pending", "2 pending"]],
  ["today", "failedCount", COUNT, FAILED, ["1 failed", "2 failed"]],
  ["loaderScan", "stickyPending", COUNT, PENDING, ["1 pending", "2 pending"]],
  ["loaderScan", "stickyActions", COUNT,
    ["0 إجراءات مفعّلة", "إجراء واحد مفعّل", "إجراءان مفعّلان", "3 إجراءات مفعّلة", "11 إجراءً مفعّلًا", "100 إجراء مفعّل"],
    ["1 action enabled", "2 actions enabled"]],
  ["more", "outboxFailed", COUNT,
    ["0 تغييرات لم تُرسل", "تغيير واحد لم يُرسل", "تغييران لم يُرسلا", "3 تغييرات لم تُرسل", "11 تغييرًا لم يُرسل", "100 تغيير لم يُرسل"],
    ["1 not sent", "2 not sent"]],
  ["header", "outboxActive", COUNT,
    ["0 للإرسال", "تغيير واحد للإرسال", "تغييران للإرسال", "3 تغييرات للإرسال", "11 تغييرًا للإرسال", "100 تغيير للإرسال"],
    ["1 to send", "2 to send"]],
  ["taskFiltersSheet", "activeSubtitle", COUNT, ACTIVE, ["1 active", "2 active"]],
  ["receiveSheet", "missingChip", COUNT,
    ["0 ناقصات", "ناقصة واحدة", "ناقصتان", "3 ناقصات", "11 ناقصة", "100 ناقصة"],
    ["1 missing", "2 missing"]],
  ["receiveSheet", "surplusChip", COUNT,
    ["0 فائضات ← مراجعة", "فائضة واحدة ← مراجعة", "فائضتان ← مراجعة", "3 فائضات ← مراجعة", "11 فائضة ← مراجعة", "100 فائضة ← مراجعة"],
    ["1 surplus → check", "2 surplus → check"]],
  ["receiveSheet", "verifiedChip", COUNT,
    ["0 مطابقات", "مطابقة واحدة", "مطابقتان", "3 مطابقات", "11 مطابقة", "100 مطابقة"],
    ["1 verified", "2 verified"]],
  // Ratios and the "/n" unit keep their numerals; the word follows the total.
  ["header", "pickupsSub", (count) => ({ pending: "4", picked: "1", expected: String(count) }),
    ["4 قيد الانتظار · 1/0 طرود", "4 قيد الانتظار · 1/1 طرد", "4 قيد الانتظار · 1/2 طردان", "4 قيد الانتظار · 1/3 طرود", "4 قيد الانتظار · 1/11 طردًا", "4 قيد الانتظار · 1/100 طرد"],
    ["4 pending · 1/1 parcel", "4 pending · 1/2 parcels"]],
  ["header", "vehiclePhotosStep", (count) => ({ captured: "1", total: String(count) }),
    ["تم 1 من 0", "تم 1 من 1", "تم 1 من 2", "تم 1 من 3", "تم 1 من 11", "تم 1 من 100"],
    ["1 of 1 taken", "1 of 2 taken"]],
  ["incident", "evidenceAttachedCount", (count) => ({ count: "1", max: String(count) }),
    ["تم إرفاق 1 من 0 صور", "تم إرفاق 1 من صورة واحدة", "تم إرفاق 1 من صورتين", "تم إرفاق 1 من 3 صور", "تم إرفاق 1 من 11 صورة", "تم إرفاق 1 من 100 صورة"],
    ["1 of 1 photo attached", "1 of 2 photos attached"]],
  ["eor", "mismatchUnit", COUNT,
    ["/0 غير مطابقات", "/1 غير مطابقة", "/2 غير مطابقتان", "/3 غير مطابقات", "/11 غير مطابقة", "/100 غير مطابقة"],
    ["/1 mismatch", "/2 mismatches"]],
  ["loaderScan", "actionsHeading", (count) => ({ enabled: "1", total: String(count) }),
    ["الإجراءات · 1/0 مفعّلة للمركز", "الإجراءات · 1/1 مفعّل للمركز", "الإجراءات · 1/2 مفعّلان للمركز", "الإجراءات · 1/3 مفعّلة للمركز", "الإجراءات · 1/11 مفعّلًا للمركز", "الإجراءات · 1/100 مفعّل للمركز"],
    ["Actions · 1/1 enabled for hub", "Actions · 1/2 enabled for hub"]],
  ["transferSheet", "parcelsSelectedHeading", (count) => ({ progress: `1/${count}` }),
    ["الطرود · 1/0 محدّدة", "الطرود · 1/1 محدّد", "الطرود · 1/2 محدّدان", "الطرود · 1/3 محدّدة", "الطرود · 1/11 محدّدًا", "الطرود · 1/100 محدّد"],
    ["Parcels · 1/1 selected", "Parcels · 1/2 selected"]],
  ["settingsScreen", "notificationsSub", (count) => ({ ratio: `1/${count}` }),
    ["1/0 مفعّلة", "1/1 مفعّل", "1/2 مفعّلان", "1/3 مفعّلة", "1/11 مفعّلًا", "1/100 مفعّل"],
    ["1/1 on", "1/2 on"]],
];

// Each caller picks its family's form from the count it shows.
const CALLERS: ReadonlyArray<readonly [string, string]> = [
  ["src/mobile-v2-shell-helpers.ts", 'selectFieldOpsPluralForm(strings, "pendingOffline", locale ?? "en", count)'],
  ["src/mobile-v2-shell-helpers.ts", 'selectFieldOpsPluralForm(strings, "pendingSync", locale ?? "en", count)'],
  ["src/mobile-v2-shell.tsx", 'selectFieldOpsPluralForm(shellStrings, "tabPending", ctx.locale, badgeCount)'],
  ["src/mobile-v2-preview-screen.tsx", 'selectFieldOpsPluralForm(strings.header, "pickupsSub", ctx.locale, expected)'],
  ["src/mobile-v2-preview-screen.tsx", 'selectFieldOpsPluralForm(strings.header, "returnsFailed", ctx.locale, liveReturns.failed.length)'],
  ["src/mobile-v2-preview-screen.tsx", 'selectFieldOpsPluralForm(strings.header, "returnsReturned", ctx.locale, liveReturns.returned.length)'],
  ["src/mobile-v2-preview-screen.tsx", 'selectFieldOpsPluralForm(strings.header, "vehiclePhotosStep", ctx.locale, liveVehicleAngles.length)'],
  ["src/mobile-v2-preview-screen.tsx", 'selectFieldOpsPluralForm(strings.header, "outboxActive", ctx.locale, outboxEntries.length)'],
  ["src/mobile-v2-more-screen.tsx", 'selectFieldOpsPluralForm(t, "outboxFailed", displayLocale, failedCount)'],
  ["src/mobile-v2-today-screen.tsx", 'selectFieldOpsPluralForm(t, "pendingCount", locale, props.pending)'],
  ["src/mobile-v2-today-screen.tsx", 'selectFieldOpsPluralForm(t, "failedCount", locale, props.failed)'],
  ["src/mobile-v2-loader-scan-screen.tsx", 'selectFieldOpsPluralForm(copy, "stickyPending", resolveLocaleCode(props.locale), pendingScanCount)'],
  ["src/mobile-v2-loader-scan-screen.tsx", 'selectFieldOpsPluralForm(copy, "stickyActions", resolveLocaleCode(props.locale), enabledActions.length)'],
  ["src/mobile-v2-loader-scan-screen.tsx", 'selectFieldOpsPluralForm(copy, "actionsHeading", resolveLocaleCode(props.locale), policy.actions.length)'],
  ["src/mobile-v2-sheet-incident.tsx", 'selectFieldOpsPluralForm(copy, "evidenceAttachedCount", displayLocale, maxEvidenceItems)'],
  ["src/mobile-v2-eor-screen.tsx", 'selectFieldOpsPluralForm(copy, "mismatchUnit", displayLocale, lastRecon.mismatchCount)'],
  ["src/mobile-v2-sheet-receive.tsx", 'selectFieldOpsPluralForm(copy, "missingChip", displayLocale, props.missingCount)'],
  ["src/mobile-v2-sheet-receive.tsx", 'selectFieldOpsPluralForm(copy, "surplusChip", displayLocale, props.surplusCount)'],
  ["src/mobile-v2-sheet-receive.tsx", 'selectFieldOpsPluralForm(copy, "verifiedChip", displayLocale, props.verifiedCount)'],
  ["src/mobile-v2-sheet-task-filters.tsx", 'selectFieldOpsPluralForm(copy, "activeSubtitle", displayLocale, props.activeCount)'],
  ["src/mobile-v2-sheet-transfer.tsx", 'selectFieldOpsPluralForm(copy, "parcelsSelectedHeading", displayLocale, props.parcels.length)'],
  ["src/mobile-v2-settings-screen.tsx", 'selectFieldOpsPluralForm(copy, "notificationsSub", displayLocale, notifications.totalCount)'],
];

// A count placeholder, then an Arabic word. Words that never agree with a number are allowed:
// prepositions and adverbs (من، في، قيد، الآن، حتى، بعد، لدور، أقل) and unit abbreviations (د، س، ث، م، كم).
const COUNT_WORD =
  /\{(?:count|n|total|expected|max|captured|enabled|pending|failed|returned|actions|digits|progress|ratio|picked|scanned|delivered|visible|steps|confirmed)\}\s+([؀-ۿ]+)/g;
const NO_AGREEMENT = new Set(["من", "في", "قيد", "الآن", "حتى", "بعد", "لدور", "أقل", "د", "س", "ث", "م", "كم"]);
const FORM = /(?:Zero|One|Two|Few|Many|Other)$/;

function countWords(value: unknown, path: string, found: Record<string, string[]>): void {
  if (typeof value === "string") {
    if (FORM.test(path)) return;
    const words = [...value.matchAll(COUNT_WORD)].map((match) => match[1]!).filter((word) => !NO_AGREEMENT.has(word));
    if (words.length > 0) found[path] = words;
    return;
  }
  if (value === null || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value)) countWords(child, path ? `${path}.${key}` : key, found);
}

describe("FieldOps fixed-form count messages pick a CLDR category (#1270)", () => {
  test.each(FAMILIES)("%s.%s", (group, prefix, fill, arabic, english) => {
    expect(COUNTS.map((count) => render(AR_STRINGS, group, prefix, "ar-SA", count, fill))).toEqual(arabic);
    expect([1, 2].map((count) => render(EN_STRINGS, group, prefix, "en", count, fill))).toEqual(english);
  });

  test("messages with two counts pick each count's own form", () => {
    const returns = (strings: FieldOpsStrings, locale: string, failed: number, returned: number) =>
      strings.header.returnsSub
        .replace("{failed}", render(strings, "header", "returnsFailed", locale, failed))
        .replace("{returned}", render(strings, "header", "returnsReturned", locale, returned));
    expect(returns(AR_STRINGS, "ar", 2, 11)).toBe("فاشلتان، 11 مرتجعة");
    expect(returns(AR_STRINGS, "ar", 1, 3)).toBe("فاشلة واحدة، 3 مرتجعات");
    expect(returns(EN_STRINGS, "en", 1, 2)).toBe("1 failed, 2 returned");

    const today = (strings: FieldOpsStrings, locale: string, pending: number, failed: number) =>
      strings.today.pendingFailed
        .replace("{pending}", render(strings, "today", "pendingCount", locale, pending))
        .replace("{failed}", render(strings, "today", "failedCount", locale, failed));
    expect(today(AR_STRINGS, "ar", 3, 1)).toBe("3 معلّقات · فاشلة واحدة");
    expect(today(EN_STRINGS, "en", 2, 1)).toBe("2 pending · 1 failed");

    // The loader sticky bar joins its mode and both counts with lookupScreen.metaPair.
    const sticky = (strings: FieldOpsStrings, locale: string, pending: number, actions: number) =>
      strings.lookupScreen.metaPair
        .replace("{primary}", render(strings, "loaderScan", "stickyPending", locale, pending))
        .replace("{secondary}", render(strings, "loaderScan", "stickyActions", locale, actions));
    expect(sticky(AR_STRINGS, "ar", 2, 11)).toBe("معلّقتان · 11 إجراءً مفعّلًا");
    expect(sticky(EN_STRINGS, "en", 2, 1)).toBe("2 pending · 1 action enabled");
  });

  test("the sync banner names each category with FieldOps digits", () => {
    const offline = (count: number, locale: string, strings: FieldOpsStrings) =>
      resolveSyncBannerState({ online: false, syncing: false, queueCount: count }, strings.shell, locale).label;
    const arabic = [1, 2, 3, 11, 100].map((count) => offline(count, "ar-SA", AR_STRINGS));
    expect(arabic).toEqual([
      "معلّقة واحدة · غير متصل",
      "معلّقتان · غير متصل",
      "٣ معلّقات · غير متصل",
      "١١ معلّقة · غير متصل",
      "١٠٠ معلّقة · غير متصل",
    ]);
    for (const label of arabic) expect(label).not.toMatch(/[0-9]/);
    expect(resolveSyncBannerState({ online: true, syncing: false, queueCount: 2 }, AR_STRINGS.shell, "ar-SA").label)
      .toBe("معلّقتان · مزامنة");
    expect([1, 2].map((count) => offline(count, "en-SA", EN_STRINGS))).toEqual(["1 pending · offline", "2 pending · offline"]);
  });

  test.each(CALLERS)("%s: %s picks the form from its count", (file, call) => {
    expect(readFileSync(join(APP, file), "utf8")).toContain(call);
  });

  test("no Arabic catalog string outside a plural family puts a count before a word that agrees with it", () => {
    const found: Record<string, string[]> = {};
    countWords(AR_STRINGS, "", found);
    expect(found).toEqual({
      // The code length is always six (mobile-v2-signup-screen.tsx), a few-category count, so "أرقام" is right.
      "signupScreen.otpSentPrefix": ["أرقام"],
    });
  });
});
