// FieldOps count messages pick their CLDR plural category (#1270): Arabic zero, one, two,
// few, many and other; English one and other. Arabic one and two name the count in the noun
// ("طرد واحد", "طردان"), so those forms carry no numeral. Every expected value is typed here.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

import {
  AR_STRINGS,
  EN_STRINGS,
  selectFieldOpsPluralCategory,
  selectFieldOpsPluralForm,
  selectFieldOpsPluralText,
  type FieldOpsStrings,
} from "../../../apps/fieldops/src/i18n";
import { formatAuthErrorMessage } from "../../../apps/fieldops/src/mobile-auth-errors";
import { formatMobileV2StopIncidentEvidenceCount } from "../../../apps/fieldops/src/mobile-v2-incident-evidence";

const APP = resolve(__dirname, "../../../apps/fieldops");
const COUNTS = [0, 1, 2, 3, 11, 100] as const;

function sources(): string[] {
  const files = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) return files(path);
      return /\.tsx?$/.test(name) ? [path] : [];
    });
  return [join(APP, "App.tsx"), ...files(join(APP, "src"))];
}

// A count compared with 1 on either side (===, !==, ==, !=, <, >, <=, >=), optionally in brackets,
// read directly or through a call with arguments, then a ternary choice. Both source guards share it.
const COUNT = String.raw`[\w.]+(?:\([^()]*\)[\w.]*)*`;
const COMPARE = String.raw`(?:[=!]==?|[<>]=?)`;
const COUNT_CHOICE = String.raw`\(?\s*(?:${COUNT}\s*${COMPARE}\s*1\b|\b1\s*${COMPARE}\s*${COUNT})\s*\)?\s*\?\s*`;

function countChoice(branches: string): RegExp {
  return new RegExp(COUNT_CHOICE + branches, "g");
}

function choiceSites(pattern: RegExp): Record<string, number> {
  return Object.fromEntries(
    sources()
      .map((path) => [relative(APP, path), readFileSync(path, "utf8").match(pattern)?.length ?? 0] as const)
      .filter(([, count]) => count > 0),
  );
}

// One typed sample per form the guards must catch.
const KEY_SAMPLES = [
  "n === 1 ? copy.parcelOne : copy.parcelOther",
  "1 === n ? copy.parcelOne : copy.parcelOther",
  "n == 1 ? copy.parcelOne : copy.parcelOther",
  "(n === 1) ? copy.parcelOne : copy.parcelOther",
  "n !== 1 ? copy.parcelOther : copy.parcelOne",
  "n > 1 ? copy.parcelOther : copy.parcelOne",
  "rows.filter(Boolean).length <= 1 ? t.rowOne : t.rowOther",
];
const SUFFIX_SAMPLES = [
  '${n === 1 ? "" : "s"}',
  '${n !== 1 ? "s" : ""}',
  '${n===1?"":"s"}',
  '${ 1 === n ? "box" : "boxes" }',
  '${(n === 1) ? "" : "s"}',
  '${n === 1 ? "Item" : "Items"}',
  '${rows.filter(Boolean).length === 1 ? "" : "s"}',
  'const noun = n === 1 ? "parcel" : "parcels"',
  "n == 1 ? 'stop' : 'stops'",
  "n > 1 ? `items` : `item`",
];

function render(strings: FieldOpsStrings, group: keyof FieldOpsStrings, prefix: string, locale: string, count: number): string {
  const forms = strings[group] as unknown as Readonly<Record<string, string>>;
  return selectFieldOpsPluralForm(forms, prefix, locale, count).replace(/\{(?:count|n|days|minutes|months)\}/, String(count));
}

// [group, family, Arabic at 0, 1, 2, 3, 11, 100, English at 1 and 2]
const FAMILIES: ReadonlyArray<readonly [keyof FieldOpsStrings, string, readonly string[], readonly [string, string]]> = [
  ["header", "customersWaiting",
    ["0 عملاء بالانتظار", "عميل واحد بالانتظار", "عميلان بالانتظار", "3 عملاء بالانتظار", "11 عميلًا بالانتظار", "100 عميل بالانتظار"],
    ["1 customer waiting", "2 customers waiting"]],
  ["header", "hold",
    ["0 طرود تحتاج إلى قرار", "طرد واحد يحتاج إلى قرار", "طردان يحتاجان إلى قرار", "3 طرود تحتاج إلى قرار", "11 طردًا تحتاج إلى قرار", "100 طرد تحتاج إلى قرار"],
    ["1 parcel needs a decision", "2 parcels need a decision"]],
  ["header", "settlements",
    ["0 دفعات - فرق {amount} {currency}", "دفعة واحدة - فرق {amount} {currency}", "دفعتان - فرق {amount} {currency}", "3 دفعات - فرق {amount} {currency}", "11 دفعة - فرق {amount} {currency}", "100 دفعة - فرق {amount} {currency}"],
    ["1 batch - {amount} {currency} variance", "2 batches - {amount} {currency} variance"]],
  ["header", "preShift",
    ["الوردية {shift} - 0 محطات", "الوردية {shift} - محطة واحدة", "الوردية {shift} - محطتان", "الوردية {shift} - 3 محطات", "الوردية {shift} - 11 محطة", "الوردية {shift} - 100 محطة"],
    ["Shift {shift} - 1 stop", "Shift {shift} - 2 stops"]],
  ["header", "loaderStagingSub",
    ["المستودع · 0 مسارات قيد التجهيز", "المستودع · مسار واحد قيد التجهيز", "المستودع · مساران قيد التجهيز", "المستودع · 3 مسارات قيد التجهيز", "المستودع · 11 مسارًا قيد التجهيز", "المستودع · 100 مسار قيد التجهيز"],
    ["Warehouse · 1 route staging", "Warehouse · 2 routes staging"]],
  ["header", "batches",
    ["0 دفعات", "دفعة واحدة", "دفعتان", "3 دفعات", "11 دفعة", "100 دفعة"],
    ["1 batch", "2 batches"]],
  ["today", "slaRisk",
    ["محطات معرّضة لخطر تجاوز مهلة الخدمة: 0", "محطة واحدة معرّضة لخطر تجاوز مهلة الخدمة", "محطتان معرّضتان لخطر تجاوز مهلة الخدمة", "محطات معرّضة لخطر تجاوز مهلة الخدمة: 3", "محطات معرّضة لخطر تجاوز مهلة الخدمة: 11", "محطات معرّضة لخطر تجاوز مهلة الخدمة: 100"],
    ["1 stop at SLA risk", "2 stops at SLA risk"]],
  ["stop", "actionLogged",
    ["تم تسجيل الإجراء: {status} - 0 تحديثات", "تم تسجيل الإجراء: {status} - تحديث واحد", "تم تسجيل الإجراء: {status} - تحديثان", "تم تسجيل الإجراء: {status} - 3 تحديثات", "تم تسجيل الإجراء: {status} - 11 تحديثًا", "تم تسجيل الإجراء: {status} - 100 تحديث"],
    ["Action logged: {status} - 1 update", "Action logged: {status} - 2 updates"]],
  ["loaderScan", "submitScan",
    ["إرسال 0 عمليات مسح", "إرسال عملية مسح واحدة", "إرسال عمليتي مسح", "إرسال 3 عمليات مسح", "إرسال 11 عملية مسح", "إرسال 100 عملية مسح"],
    ["Submit 1 scan", "Submit 2 scans"]],
  ["loaderScan", "confirmScans",
    ["تأكيد 0 عمليات مسح", "تأكيد عملية مسح واحدة", "تأكيد عمليتي مسح", "تأكيد 3 عمليات مسح", "تأكيد 11 عملية مسح", "تأكيد 100 عملية مسح"],
    ["Confirm 1 scan", "Confirm 2 scans"]],
  ["incident", "evidenceCount",
    ["0 صور أدلة", "صورة دليل واحدة", "صورتا دليل", "3 صور أدلة", "11 صورة دليل", "100 صورة دليل"],
    ["1 evidence photo", "2 evidence photos"]],
  ["incident", "stopHistoryCount",
    ["0 بلاغات", "بلاغ واحد", "بلاغان", "3 بلاغات", "11 بلاغًا", "100 بلاغ"],
    ["1 reported", "2 reported"]],
  ["eor", "checklistParcels",
    ["الطرود في المركبة: 0", "طرد واحد في المركبة", "طردان في المركبة", "الطرود في المركبة: 3", "الطرود في المركبة: 11", "الطرود في المركبة: 100"],
    ["1 parcel in vehicle", "2 parcels in vehicle"]],
  ["eor", "checklistSyncPending",
    ["عمليات بانتظار المزامنة: 0", "عملية واحدة بانتظار المزامنة", "عمليتان بانتظار المزامنة", "عمليات بانتظار المزامنة: 3", "عمليات بانتظار المزامنة: 11", "عمليات بانتظار المزامنة: 100"],
    ["1 write pending", "2 writes pending"]],
  ["composer", "minProofItems",
    ["يلزم 0 عناصر إثبات على الأقل.", "يلزم عنصر إثبات واحد على الأقل.", "يلزم عنصرا إثبات على الأقل.", "يلزم 3 عناصر إثبات على الأقل.", "يلزم 11 عنصر إثبات على الأقل.", "يلزم 100 عنصر إثبات على الأقل."],
    ["At least 1 proof item is required.", "At least 2 proof items are required."]],
  ["signIn", "passwordMinimum",
    ["يجب أن تتكون كلمة المرور من 0 أحرف على الأقل.", "يجب أن تتكون كلمة المرور من حرف واحد على الأقل.", "يجب أن تتكون كلمة المرور من حرفين على الأقل.", "يجب أن تتكون كلمة المرور من 3 أحرف على الأقل.", "يجب أن تتكون كلمة المرور من 11 حرفًا على الأقل.", "يجب أن تتكون كلمة المرور من 100 حرف على الأقل."],
    ["Password should be at least 1 character.", "Password should be at least 2 characters."]],
  ["pickupDetail", "continueScanning",
    ["متابعة المسح · 0 متبقية", "متابعة المسح · متبقٍ واحد", "متابعة المسح · متبقيان", "متابعة المسح · 3 متبقية", "متابعة المسح · 11 متبقيًا", "متابعة المسح · 100 متبقٍ"],
    ["Continue scanning · 1 left", "Continue scanning · 2 left"]],
  ["trips", "subManifestCount",
    ["0 بيانات فرعية", "بيان فرعي واحد", "بيانان فرعيان", "3 بيانات فرعية", "11 بيانًا فرعيًا", "100 بيان فرعي"],
    ["1 sub-manifest", "2 sub-manifests"]],
  ["returnsScreen", "parcelCount",
    ["0 طرود", "طرد واحد", "طردان", "3 طرود", "11 طردًا", "100 طرد"],
    ["1 parcel", "2 parcels"]],
  ["loaderToday", "parcelsLeft",
    ["0 طرود متبقية", "طرد واحد متبقٍ", "طردان متبقيان", "3 طرود متبقية", "11 طردًا متبقيًا", "100 طرد متبقٍ"],
    ["1 parcel left", "2 parcels left"]],
];

// Families that already had six forms: their Arabic one and two now drop the numeral.
const ONE_TWO: ReadonlyArray<readonly [keyof FieldOpsStrings, string, string, string]> = [
  ["lookupScreen", "matches", "نتيجة واحدة", "نتيجتان"],
  ["settlements", "statusBatches", "تشمل آخر حالة دفعة واحدة", "تشمل آخر حالة دفعتين"],
  ["a11yDiagnostics", "findingCount", "ملاحظة واحدة", "ملاحظتان"],
  ["hubPickupScreen", "heldDaysChip", "محتجز يومًا واحدًا", "محتجز يومين"],
  ["pickupsScreen", "pickupCount", "استلام واحد", "استلامان"],
  ["profileScreen", "streakDays", "سلسلة يوم واحد", "سلسلة يومين"],
  ["profileScreen", "expiryInDays", "تنتهي خلال يوم واحد", "تنتهي خلال يومين"],
  ["profileScreen", "expiryInMonths", "تنتهي خلال شهر واحد", "تنتهي خلال شهرين"],
  ["loaderToday", "driversWaiting", "سائق واحد بالانتظار", "سائقان بالانتظار"],
  ["loaderToday", "liveRoutes", "نشط واحد", "نشطان"],
  ["bayDetailScreen", "slotsRemaining", "خانة واحدة متبقية", "خانتان متبقيتان"],
  ["inboundDockScreen", "todayArrivals", "اليوم · عملية وصول واحدة", "اليوم · عمليتا وصول"],
  ["cleaningScreen", "loggedItems", "تم تسجيل عنصر واحد - {state}", "تم تسجيل عنصرين - {state}"],
  ["settingsScreen", "takeBreakSub", "إلزامية لمدة دقيقة واحدة", "إلزامية لمدة دقيقتين"],
  ["preShiftGateScreen", "cadenceSummary", "الجدول الزمني يحدده مشرف المركز · الصور كل يوم، والتنظيف {cleaning}.", "الجدول الزمني يحدده مشرف المركز · الصور كل يومين، والتنظيف {cleaning}."],
  ["preShiftGateScreen", "remainingSteps", "خطوة واحدة متبقية", "خطوتان متبقيتان"],
  ["kycVehiclePhotosScreen", "photoCount", "صورة واحدة", "صورتان"],
];

describe("FieldOps CLDR plural selector (#1270)", () => {
  test.each(["en", "ar"] as const)("matches Intl.PluralRules for %s from 0 to 200", (locale) => {
    const rules = new Intl.PluralRules(locale);
    for (let count = 0; count <= 200; count += 1) {
      expect({ count, category: selectFieldOpsPluralCategory(locale, count) }).toEqual({ count, category: rules.select(count) });
    }
  });
});

describe("FieldOps count messages use one form per CLDR category (#1270)", () => {
  test.each(FAMILIES)("%s.%s", (group, prefix, arabic, english) => {
    expect(COUNTS.map((count) => render(AR_STRINGS, group, prefix, "ar-SA", count))).toEqual(arabic);
    expect([1, 2].map((count) => render(EN_STRINGS, group, prefix, "en", count))).toEqual(english);
  });

  test.each(ONE_TWO)("%s.%s names one and two in the noun", (group, prefix, one, two) => {
    expect([1, 2].map((count) => render(AR_STRINGS, group, prefix, "ar", count))).toEqual([one, two]);
  });

  test("catalog count functions pick each category", () => {
    expect(COUNTS.map((count) => AR_STRINGS.tasks.itemsCount(count))).toEqual(
      ["0 عناصر", "عنصر واحد", "عنصران", "3 عناصر", "11 عنصرًا", "100 عنصر"]);
    expect(COUNTS.map((count) => AR_STRINGS.route.subtitle(count))).toEqual(
      ["0 محطات", "محطة واحدة", "محطتان", "3 محطات", "11 محطة", "100 محطة"]);
    expect(COUNTS.map((count) => AR_STRINGS.realMap.group(count))).toEqual(
      ["عرض مجموعة من 0 عناصر", "عرض مجموعة من عنصر واحد", "عرض مجموعة من عنصرين", "عرض مجموعة من 3 عناصر", "عرض مجموعة من 11 عنصرًا", "عرض مجموعة من 100 عنصر"]);
    expect(COUNTS.map((count) => AR_STRINGS.actionFeedback.selectedCount(count))).toEqual(
      ["⁨0⁩ سجلات محددة", "سجل واحد محدد", "سجلان محددان", "⁨3⁩ سجلات محددة", "⁨11⁩ سجلًا محددًا", "⁨100⁩ سجل محدد"]);
    expect([1, 2].map((count) => EN_STRINGS.tasks.itemsCount(count))).toEqual(["1 item", "2 items"]);
    expect([1, 2].map((count) => EN_STRINGS.route.subtitle(count))).toEqual(["1 stop", "2 stops"]);
    expect([1, 2].map((count) => EN_STRINGS.realMap.group(count))).toEqual(["View group of 1 item", "View group of 2 items"]);
    expect([1, 2].map((count) => EN_STRINGS.actionFeedback.selectedCount(count))).toEqual(["1 selected record", "2 selected records"]);
    expect(EN_STRINGS.realMap.excluded(1)).toMatch(/^1 item is not plotted because its address/);
    expect(EN_STRINGS.realMap.excluded(2)).toMatch(/^2 items are not plotted because their address/);
  });

  test("callers choose the form from the count", () => {
    expect(formatMobileV2StopIncidentEvidenceCount(2, "ar-SA", AR_STRINGS)).toBe("صورتا دليل");
    expect(formatMobileV2StopIncidentEvidenceCount(11, "ar-AE", AR_STRINGS)).toBe("11 صورة دليل");
    expect(formatAuthErrorMessage(new Error("Password should be at least 11 characters"), AR_STRINGS))
      .toContain("يجب أن تتكون كلمة المرور من 11 حرفًا على الأقل.");
  });

  test("inbox online status names one minute in the noun", () => {
    const oneMinute = render(AR_STRINGS, "breakSheet", "durationMin", "ar-SA", 1);
    expect(oneMinute).toBe("دقيقة واحدة");
    expect(AR_STRINGS.inboxScreen.onlineStatus.replace("{minutes}", oneMinute)).toBe("متصل · يرد عادة خلال دقيقة واحدة");
    expect(EN_STRINGS.inboxScreen.onlineStatus.replace("{minutes}", render(EN_STRINGS, "breakSheet", "durationMin", "en", 1)))
      .toBe("Online · usually replies in 1 min");
  });

  test("an overdue banner ETA keeps its minus sign", () => {
    const app = readFileSync(join(APP, "App.tsx"), "utf8");
    expect(app).toContain(
      'eta_minutes: (count: number) => selectFieldOpsPluralForm(strings.breakSheet, "durationMin", selectedLocaleMode, count).replace("{minutes}", String(count)),');
    expect([-1, -2].map((count) => render(AR_STRINGS, "breakSheet", "durationMin", "ar-SA", count))).toEqual(["-1 دقيقة", "-2 دقيقة"]);
    expect([-1, -2].map((count) => render(EN_STRINGS, "breakSheet", "durationMin", "en", count))).toEqual(["-1 min", "-2 min"]);
    expect(selectFieldOpsPluralText("ar", -2, { two: "طردان", other: "{n} طرد" })).toBe("{n} طرد");
  });

  test("no FieldOps source picks a One or Other form with a count comparison", () => {
    const key = countChoice(String.raw`[\w.]+(?:One|Other)\b`);
    expect(KEY_SAMPLES.map((text) => text.match(key)?.length ?? 0)).toEqual(KEY_SAMPLES.map(() => 1));
    expect(choiceSites(key)).toEqual({});
  });

  test("only the tracked English count texts and two non-text codes choose between words with a count comparison", () => {
    const suffix = countChoice(String.raw`(["'\x60])[A-Za-z ]*\1\s*:\s*(["'\x60])[A-Za-z ]*\2`);
    expect(SUFFIX_SAMPLES.map((text) => text.match(suffix)?.length ?? 0)).toEqual(SUFFIX_SAMPLES.map(() => 1));
    expect(choiceSites(suffix)).toEqual({
      // English-only count text: #852 tracks the loader submit label, #2222 the other two.
      "src/mobile-v2-loader-submit-control.ts": 1,
      "src/mobile-v2-preview-screen.tsx": 1,
      "src/mobile-v2-tasks-types.ts": 1,
      // Not shown text: the English branch of the plural selector itself returns "one" or "other".
      "src/i18n/plural.ts": 1,
      // Not shown text: a reschedule slot's fit code, "good" or "ok".
      "src/mobile-v2-reschedule-policy.ts": 1,
    });
  });
});
