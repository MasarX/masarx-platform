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
    ["0 عملاء ينتظرون", "عميل واحد ينتظر", "عميلان ينتظران", "3 عملاء ينتظرون", "11 عميلًا ينتظرون", "100 عميل ينتظرون"],
    ["1 customer waiting", "2 customers waiting"]],
  ["header", "hold",
    ["0 طرود تحتاج قرارًا", "طرد واحد يحتاج قرارًا", "طردان يحتاجان قرارًا", "3 طرود تحتاج قرارًا", "11 طردًا تحتاج قرارًا", "100 طرد تحتاج قرارًا"],
    ["1 parcel needs a decision", "2 parcels need a decision"]],
  ["header", "settlements",
    ["0 دفعات - فرق {amount} {currency}", "دفعة واحدة - فرق {amount} {currency}", "دفعتان - فرق {amount} {currency}", "3 دفعات - فرق {amount} {currency}", "11 دفعة - فرق {amount} {currency}", "100 دفعة - فرق {amount} {currency}"],
    ["1 batch - {amount} {currency} variance", "2 batches - {amount} {currency} variance"]],
  ["header", "preShift",
    ["الوردية {shift} - 0 محطات", "الوردية {shift} - محطة واحدة", "الوردية {shift} - محطتان", "الوردية {shift} - 3 محطات", "الوردية {shift} - 11 محطة", "الوردية {shift} - 100 محطة"],
    ["Shift {shift} - 1 stop", "Shift {shift} - 2 stops"]],
  ["header", "loaderStagingSub",
    ["0 مسارات قيد التحميل", "مسار واحد قيد التحميل", "مساران قيد التحميل", "3 مسارات قيد التحميل", "11 مسارًا قيد التحميل", "100 مسار قيد التحميل"],
    ["1 route being loaded", "2 routes being loaded"]],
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
    ["حفظ 0 عمليات", "حفظ عملية واحدة", "حفظ عمليتين", "حفظ 3 عمليات", "حفظ 11 عملية", "حفظ 100 عملية"],
    ["Save 1 scan", "Save 2 scans"]],
  ["loaderScan", "confirmScans",
    ["مراجعة 0 عمليات وحفظها", "مراجعة عملية وحفظها", "مراجعة عمليتين وحفظهما", "مراجعة 3 عمليات وحفظها", "مراجعة 11 عملية وحفظها", "مراجعة 100 عملية وحفظها"],
    ["Check and save 1 scan", "Check and save 2 scans"]],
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
    ["امسح التالي، بقي 0", "امسح التالي، بقي طرد واحد", "امسح التالي، بقي طردان", "امسح التالي، بقي 3", "امسح التالي، بقي 11", "امسح التالي، بقي 100"],
    ["Scan next, 1 left", "Scan next, 2 left"]],
  ["returnsScreen", "parcelCount",
    ["0 طرود", "طرد واحد", "طردان", "3 طرود", "11 طردًا", "100 طرد"],
    ["1 parcel", "2 parcels"]],
  ["loaderToday", "parcelsLeft",
    ["بقي 0 طرود", "بقي طرد واحد", "بقي طردان", "بقي 3 طرود", "بقي 11 طردًا", "بقي 100 طرد"],
    ["1 parcel left", "2 parcels left"]],
];

// Families that already had six forms: their Arabic one and two now drop the numeral.
const ONE_TWO: ReadonlyArray<readonly [keyof FieldOpsStrings, string, string, string]> = [
  ["lookupScreen", "matches", "نتيجة واحدة", "نتيجتان"],
  ["settlements", "statusBatches", "تشمل آخر حالة دفعة واحدة", "تشمل آخر حالة دفعتين"],
  ["hubPickupScreen", "heldDaysChip", "محفوظ يومًا واحدًا", "محفوظ يومين"],
  ["pickupsScreen", "pickupCount", "استلام واحد", "استلامان"],
  ["profileScreen", "streakDays", "سلسلة يوم واحد", "سلسلة يومين"],
  ["profileScreen", "expiryInDays", "تنتهي خلال يوم واحد", "تنتهي خلال يومين"],
  ["profileScreen", "expiryInMonths", "تنتهي خلال شهر واحد", "تنتهي خلال شهرين"],
  ["loaderToday", "driversWaiting", "سائق واحد ينتظر", "سائقان ينتظران"],
  ["bayDetailScreen", "slotsRemaining", "بقي مكان واحد", "بقي مكانان"],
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

  test("a one minute break names the minute in the noun", () => {
    expect(render(AR_STRINGS, "breakSheet", "durationMin", "ar-SA", 1)).toBe("دقيقة واحدة");
    expect(render(EN_STRINGS, "breakSheet", "durationMin", "en", 1)).toBe("1 min");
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

  test("only the tracked English count text and two non-text codes choose between words with a count comparison", () => {
    const suffix = countChoice(String.raw`(["'\x60])[A-Za-z ]*\1\s*:\s*(["'\x60])[A-Za-z ]*\2`);
    expect(SUFFIX_SAMPLES.map((text) => text.match(suffix)?.length ?? 0)).toEqual(SUFFIX_SAMPLES.map(() => 1));
    expect(choiceSites(suffix)).toEqual({
      // English-only count text: #852 tracks the loader submit label.
      "src/mobile-v2-loader-submit-control.ts": 1,
      // Not shown text: the English branch of the plural selector itself returns "one" or "other".
      "src/i18n/plural.ts": 1,
      // Not shown text: a reschedule slot's fit code, "good" or "ok".
      "src/mobile-v2-reschedule-policy.ts": 1,
    });
  });
});
