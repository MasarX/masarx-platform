import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { selectCardinalPlural } from "../../../packages/config/src/cardinal-plural";
import { formatAuthErrorMessage } from "../../../apps/fieldops/src/mobile-auth-errors";
import { resolveSyncBannerState } from "../../../apps/fieldops/src/mobile-v2-shell-helpers";
import { formatFieldOpsCount, formatFieldOpsMessage, getStrings, type FieldOpsStrings, type LocaleCode } from "../../../apps/fieldops/src/i18n";

const arCounts = [0, 1, 2, 3, 11, 100];
const enCounts = [0, 1, 2];
type Expected = readonly [readonly string[], readonly string[]];

test.each(["en", "ar"] as const)("matches CLDR cardinal categories for %s on counts 0 through 200", locale => {
  const reference = new Intl.PluralRules(locale);
  for (let count = 0; count <= 200; count += 1) {
    expect(selectCardinalPlural(locale, count)).toBe(reference.select(count));
  }
});

const countCopy: Record<keyof FieldOpsStrings["countCopy"], Expected> = {
  galleryCounts: [["Audit canvas · 0 screens · 0 sheets", "Audit canvas · 1 screen · 1 sheet", "Audit canvas · 2 screens · 2 sheets"],
    ["معرض المراجعة · ٠ شاشات · ٠ لوحات", "معرض المراجعة · ١ شاشة · ١ لوحة", "معرض المراجعة · ٢ شاشتان · ٢ لوحتان", "معرض المراجعة · ٣ شاشات · ٣ لوحات", "معرض المراجعة · ١١ شاشة · ١١ لوحة", "معرض المراجعة · ١٠٠ شاشة · ١٠٠ لوحة"]],
  mapItems: [["0 items with coordinates", "1 item with coordinates", "2 items with coordinates"],
    ["٠ عناصر بإحداثيات", "١ عنصر بإحداثيات", "٢ عنصران بإحداثيات", "٣ عناصر بإحداثيات", "١١ عنصرًا بإحداثيات", "١٠٠ عنصر بإحداثيات"]],
  mapClusters: [["0 items with coordinates - 0 clusters", "1 item with coordinates - 1 cluster", "2 items with coordinates - 2 clusters"],
    ["٠ عناصر بإحداثيات - ٠ مجموعات", "١ عنصر بإحداثيات - ١ مجموعة", "٢ عنصران بإحداثيات - ٢ مجموعتان", "٣ عناصر بإحداثيات - ٣ مجموعات", "١١ عنصرًا بإحداثيات - ١١ مجموعة", "١٠٠ عنصر بإحداثيات - ١٠٠ مجموعة"]],
  photos: [["0 photos", "1 photo", "2 photos"],
    ["٠ صور", "١ صورة", "٢ صورتان", "٣ صور", "١١ صورة", "١٠٠ صورة"]],
  captureAngles: [["Capture all 0 angles (0/0)", "Capture 1 angle (0/1)", "Capture all 2 angles (0/2)"],
    ["التقط كل الزوايا (٠/٠)", "التقط ١ زاوية (٠/١)", "التقط الزاويتين (٠/٢)", "التقط كل الزوايا (٠/٣)", "التقط كل الزوايا (٠/١١)", "التقط كل الزوايا (٠/١٠٠)"]],
  captureAnglesA11y: [["Capture all 0 angles, 0 so far", "Capture 1 angle, 0 so far", "Capture all 2 angles, 0 so far"],
    ["التقط كل الزوايا: ٠ من ٠ زوايا", "التقط الزاوية: ٠ من ١ زاوية", "التقط الزاويتين: ٠ من ٢ زاويتين", "التقط كل الزوايا: ٠ من ٣ زوايا", "التقط كل الزوايا: ٠ من ١١ زاوية", "التقط كل الزوايا: ٠ من ١٠٠ زاوية"]],
  loaderStatus: [["0 parcels left · 0 drivers waiting", "1 parcel left · 1 driver waiting", "2 parcels left · 2 drivers waiting"],
    ["٠ طرود متبقية · ٠ سائقين ينتظرون", "١ طرد متبقٍ · ١ سائق ينتظر", "٢ طردان متبقيان · ٢ سائقان ينتظران", "٣ طرود متبقية · ٣ سائقين ينتظرون", "١١ طردًا متبقيًا · ١١ سائقًا ينتظر", "١٠٠ طرد متبقٍ · ١٠٠ سائق ينتظر"]],
  collectedPickups: [["0 pickups · 0 parcels collected", "1 pickup · 1 parcel collected", "2 pickups · 2 parcels collected"],
    ["٠ طلبات استلام · تم جمع ٠ طرود", "١ طلب استلام · تم جمع ١ طرد", "٢ طلبا استلام · تم جمع ٢ طردين", "٣ طلبات استلام · تم جمع ٣ طرود", "١١ طلب استلام · تم جمع ١١ طردًا", "١٠٠ طلب استلام · تم جمع ١٠٠ طرد"]],
  returnParcels: [["0 parcels · scan each one at the return desk", "1 parcel · scan it at the return desk", "2 parcels · scan each one at the return desk"],
    ["٠ طرود · امسح كل طرد عند مكتب المرتجعات", "١ طرد · امسح كل طرد عند مكتب المرتجعات", "٢ طردان · امسح كل طرد عند مكتب المرتجعات", "٣ طرود · امسح كل طرد عند مكتب المرتجعات", "١١ طردًا · امسح كل طرد عند مكتب المرتجعات", "١٠٠ طرد · امسح كل طرد عند مكتب المرتجعات"]],
  remainingStops: [["0 stops", "1 stop", "2 stops"],
    ["٠ محطات متاحة", "١ محطة متاحة", "٢ محطتان متاحتان", "٣ محطات متاحة", "١١ محطة متاحة", "١٠٠ محطة متاحة"]],
  cleaningConfirmed: [["Cleaning confirmed - 0 items", "Cleaning confirmed - 1 item", "Cleaning confirmed - 2 items"],
    ["تم تأكيد التنظيف - ٠ عناصر", "تم تأكيد التنظيف - ١ عنصر", "تم تأكيد التنظيف - ٢ عنصران", "تم تأكيد التنظيف - ٣ عناصر", "تم تأكيد التنظيف - ١١ عنصرًا", "تم تأكيد التنظيف - ١٠٠ عنصر"]],
  pickupsProgress: [["0 pending · 0/0 parcels", "0 pending · 0/1 parcel", "0 pending · 0/2 parcels"],
    ["٠ قيد الانتظار · ٠/٠ طرود", "٠ قيد الانتظار · ٠/١ طرد", "٠ قيد الانتظار · ٠/٢ طردان", "٠ قيد الانتظار · ٠/٣ طرود", "٠ قيد الانتظار · ٠/١١ طردًا", "٠ قيد الانتظار · ٠/١٠٠ طرد"]],
  vehicleAnglesProgress: [["Step 3 of 4 - 0/0 angles", "Step 3 of 4 - 0/1 angle", "Step 3 of 4 - 0/2 angles"],
    ["الخطوة ٣ من ٤ - ٠/٠ زوايا", "الخطوة ٣ من ٤ - ٠/١ زاوية", "الخطوة ٣ من ٤ - ٠/٢ زاويتان", "الخطوة ٣ من ٤ - ٠/٣ زوايا", "الخطوة ٣ من ٤ - ٠/١١ زاوية", "الخطوة ٣ من ٤ - ٠/١٠٠ زاوية"]],
  stagingRoutes: [["Warehouse · 0 routes staging", "Warehouse · 1 route staging", "Warehouse · 2 routes staging"],
    ["المستودع · ٠ مسارات قيد التجهيز", "المستودع · ١ مسار قيد التجهيز", "المستودع · ٢ مساران قيد التجهيز", "المستودع · ٣ مسارات قيد التجهيز", "المستودع · ١١ مسارًا قيد التجهيز", "المستودع · ١٠٠ مسار قيد التجهيز"]],
  batches: [["0 batches", "1 batch", "2 batches"],
    ["٠ دفعات", "١ دفعة", "٢ دفعتان", "٣ دفعات", "١١ دفعة", "١٠٠ دفعة"]],
  missingSubmittedScans: [["Confirmation missing 0 submitted scans", "Confirmation missing 1 submitted scan", "Confirmation missing 2 submitted scans"],
    ["٠ عمليات مسح مرسلة بلا تأكيد", "١ عملية مسح مرسلة بلا تأكيد", "٢ عمليتا مسح مرسلتان بلا تأكيد", "٣ عمليات مسح مرسلة بلا تأكيد", "١١ عملية مسح مرسلة بلا تأكيد", "١٠٠ عملية مسح مرسلة بلا تأكيد"]],
  remainingSlots: [["0 slots remaining", "1 slot remaining", "2 slots remaining"],
    ["٠ أماكن متبقية", "١ مكان متبقٍ", "٢ مكانان متبقيان", "٣ أماكن متبقية", "١١ مكانًا متبقيًا", "١٠٠ مكان متبقٍ"]],
  outboxBacklog: [["0 pending actions in outbox, sync when online.", "1 pending action in outbox, sync when online.", "2 pending actions in outbox, sync when online."],
    ["٠ إجراءات معلّقة في صندوق الصادر، زامنها عند الاتصال.", "١ إجراء معلّق في صندوق الصادر، زامنه عند الاتصال.", "٢ إجراءان معلّقان في صندوق الصادر، زامنهما عند الاتصال.", "٣ إجراءات معلّقة في صندوق الصادر، زامنها عند الاتصال.", "١١ إجراءً معلّقًا في صندوق الصادر، زامنه عند الاتصال.", "١٠٠ إجراء معلّق في صندوق الصادر، زامنه عند الاتصال."]],
  newAlerts: [["0 new alerts", "1 new alert", "2 new alerts"],
    ["٠ تنبيهات جديدة", "١ تنبيه جديد", "٢ تنبيهان جديدان", "٣ تنبيهات جديدة", "١١ تنبيهًا جديدًا", "١٠٠ تنبيه جديد"]],
  parcels: [["0 parcels", "1 parcel", "2 parcels"],
    ["٠ طرود", "١ طرد", "٢ طردان", "٣ طرود", "١١ طردًا", "١٠٠ طرد"]],
  boxes: [["0 boxes", "1 box", "2 boxes"],
    ["٠ صناديق", "١ صندوق", "٢ صندوقان", "٣ صناديق", "١١ صندوقًا", "١٠٠ صندوق"]],
  packages: [["0 packages", "1 package", "2 packages"],
    ["٠ حزم", "١ حزمة", "٢ حزمتان", "٣ حزم", "١١ حزمة", "١٠٠ حزمة"]],
  queuedRetry: [["0 actions queued for retry", "1 action queued for retry", "2 actions queued for retry"],
    ["٠ إجراءات في قائمة إعادة المحاولة", "١ إجراء في قائمة إعادة المحاولة", "٢ إجراءان في قائمة إعادة المحاولة", "٣ إجراءات في قائمة إعادة المحاولة", "١١ إجراءً في قائمة إعادة المحاولة", "١٠٠ إجراء في قائمة إعادة المحاولة"]],
  outboxRetryable: [["Outbox sync left 0 retryable failures.", "Outbox sync left 1 retryable failure.", "Outbox sync left 2 retryable failures."],
    ["خلّفت مزامنة صندوق الصادر ٠ حالات فشل قابلة لإعادة المحاولة.", "خلّفت مزامنة صندوق الصادر ١ حالة فشل قابلة لإعادة المحاولة.", "خلّفت مزامنة صندوق الصادر ٢ حالتي فشل قابلتين لإعادة المحاولة.", "خلّفت مزامنة صندوق الصادر ٣ حالات فشل قابلة لإعادة المحاولة.", "خلّفت مزامنة صندوق الصادر ١١ حالة فشل قابلة لإعادة المحاولة.", "خلّفت مزامنة صندوق الصادر ١٠٠ حالة فشل قابلة لإعادة المحاولة."]],
  outboxTerminal: [["Outbox sync left 0 terminal failures.", "Outbox sync left 1 terminal failure.", "Outbox sync left 2 terminal failures."],
    ["خلّفت مزامنة صندوق الصادر ٠ حالات فشل نهائية.", "خلّفت مزامنة صندوق الصادر ١ حالة فشل نهائية.", "خلّفت مزامنة صندوق الصادر ٢ حالتي فشل نهائيتين.", "خلّفت مزامنة صندوق الصادر ٣ حالات فشل نهائية.", "خلّفت مزامنة صندوق الصادر ١١ حالة فشل نهائية.", "خلّفت مزامنة صندوق الصادر ١٠٠ حالة فشل نهائية."]],
  outboxAttempted: [["Outbox sync completed only 0 of 0 attempted entries.", "Outbox sync completed only 0 of 1 attempted entry.", "Outbox sync completed only 0 of 2 attempted entries."],
    ["أكملت مزامنة صندوق الصادر ٠ من أصل ٠ إدخالات.", "أكملت مزامنة صندوق الصادر ٠ من أصل ١ إدخال.", "أكملت مزامنة صندوق الصادر ٠ من أصل ٢ إدخالين.", "أكملت مزامنة صندوق الصادر ٠ من أصل ٣ إدخالات.", "أكملت مزامنة صندوق الصادر ٠ من أصل ١١ إدخالًا.", "أكملت مزامنة صندوق الصادر ٠ من أصل ١٠٠ إدخال."]],
  outboxExpired: [["0 outbox items failed permanently; purge to clear.", "1 outbox item failed permanently; purge to clear.", "2 outbox items failed permanently; purge to clear."],
    ["٠ إدخالات منتهية مؤهلة للمسح.", "١ إدخال منتهٍ مؤهل للمسح.", "٢ إدخالان منتهيان مؤهلان للمسح.", "٣ إدخالات منتهية مؤهلة للمسح.", "١١ إدخالًا منتهيًا مؤهلًا للمسح.", "١٠٠ إدخال منتهٍ مؤهل للمسح."]],
  outboxOverdue: [["0 outbox items are overdue; sync when online.", "1 outbox item is overdue; sync when online.", "2 outbox items are overdue; sync when online."],
    ["تأخر ٠ عناصر في صندوق الصادر؛ زامنها عند الاتصال.", "تأخر ١ عنصر في صندوق الصادر؛ زامنه عند الاتصال.", "تأخر ٢ عنصران في صندوق الصادر؛ زامنهما عند الاتصال.", "تأخر ٣ عناصر في صندوق الصادر؛ زامنها عند الاتصال.", "تأخر ١١ عنصرًا في صندوق الصادر؛ زامنه عند الاتصال.", "تأخر ١٠٠ عنصر في صندوق الصادر؛ زامنه عند الاتصال."]],
  releaseParcels: [["Release 0 parcels", "Release 1 parcel", "Release 2 parcels"],
    ["تسليم ٠ طرود", "تسليم ١ طرد", "تسليم ٢ طردين", "تسليم ٣ طرود", "تسليم ١١ طردًا", "تسليم ١٠٠ طرد"]],
  todayArrivals: [["Today · 0 arrivals", "Today · 1 arrival", "Today · 2 arrivals"],
    ["اليوم · ٠ حالات وصول", "اليوم · حالة وصول", "اليوم · حالتا وصول", "اليوم · ٣ حالات وصول", "اليوم · ١١ حالة وصول", "اليوم · ١٠٠ حالة وصول"]],
  matches: [["0 matches", "1 match", "2 matches"],
    ["٠ نتائج مطابقة", "١ نتيجة مطابقة", "٢ نتيجتان مطابقتان", "٣ نتائج مطابقة", "١١ نتيجة مطابقة", "١٠٠ نتيجة مطابقة"]],
  remainingSteps: [["0 steps remaining", "1 step remaining", "2 steps remaining"],
    ["٠ خطوات متبقية", "١ خطوة متبقية", "٢ خطوتان متبقيتان", "٣ خطوات متبقية", "١١ خطوة متبقية", "١٠٠ خطوة متبقية"]],
  waitingCustomers: [["0 customers waiting", "1 customer waiting", "2 customers waiting"],
    ["٠ عملاء ينتظرون", "١ عميل ينتظر", "٢ عميلان ينتظران", "٣ عملاء ينتظرون", "١١ عميلًا ينتظر", "١٠٠ عميل ينتظر"]],
  parcelsNeedDecision: [["0 parcels need a decision", "1 parcel needs a decision", "2 parcels need a decision"],
    ["٠ طرود تحتاج إلى قرار", "١ طرد يحتاج إلى قرار", "٢ طردان يحتاجان إلى قرار", "٣ طرود تحتاج إلى قرار", "١١ طردًا يحتاج إلى قرار", "١٠٠ طرد يحتاج إلى قرار"]],
  settlementVariance: [["0 batches - cash SAR variance", "1 batch - cash SAR variance", "2 batches - cash SAR variance"],
    ["٠ دفعات - الفرق cash SAR", "١ دفعة - الفرق cash SAR", "٢ دفعتان - الفرق cash SAR", "٣ دفعات - الفرق cash SAR", "١١ دفعة - الفرق cash SAR", "١٠٠ دفعة - الفرق cash SAR"]],
  shiftStops: [["Shift open - 0 stops", "Shift open - 1 stop", "Shift open - 2 stops"],
    ["الوردية open - ٠ محطات", "الوردية open - ١ محطة", "الوردية open - ٢ محطتان", "الوردية open - ٣ محطات", "الوردية open - ١١ محطة", "الوردية open - ١٠٠ محطة"]],
  galleryShiftStops: [["Shift open · 0 stops", "Shift open · 1 stop", "Shift open · 2 stops"],
    ["الوردية open · ٠ محطات", "الوردية open · ١ محطة", "الوردية open · ٢ محطتان", "الوردية open · ٣ محطات", "الوردية open · ١١ محطة", "الوردية open · ١٠٠ محطة"]],
  scanConfirmed: [["Load confirmed - 0 scans", "Load confirmed - 1 scan", "Load confirmed - 2 scans"],
    ["تم تأكيد Load - ٠ عمليات مسح", "تم تأكيد Load - ١ عملية مسح", "تم تأكيد Load - ٢ عمليتا مسح", "تم تأكيد Load - ٣ عمليات مسح", "تم تأكيد Load - ١١ عملية مسح", "تم تأكيد Load - ١٠٠ عملية مسح"]],
  settlementBatches: [["Latest status includes 0 batches", "Latest status includes 1 batch", "Latest status includes 2 batches"],
    ["تتضمن الحالة الأخيرة ٠ دفعات", "تتضمن الحالة الأخيرة ١ دفعة", "تتضمن الحالة الأخيرة ٢ دفعتين", "تتضمن الحالة الأخيرة ٣ دفعات", "تتضمن الحالة الأخيرة ١١ دفعة", "تتضمن الحالة الأخيرة ١٠٠ دفعة"]],
  transferParcels: [["Transfer 0 parcels", "Transfer 1 parcel", "Transfer 2 parcels"],
    ["نقل ٠ طرود", "نقل ١ طرد", "نقل ٢ طردين", "نقل ٣ طرود", "نقل ١١ طردًا", "نقل ١٠٠ طرد"]],
  auditFindings: [["0 findings", "1 finding", "2 findings"],
    ["٠ نتائج", "١ نتيجة", "٢ نتيجتان", "٣ نتائج", "١١ نتيجة", "١٠٠ نتيجة"]],
  cleanedItems: [["0 items logged - ready", "1 item logged - ready", "2 items logged - ready"],
    ["تم تسجيل ٠ عناصر - ready", "تم تسجيل ١ عنصر - ready", "تم تسجيل ٢ عنصرين - ready", "تم تسجيل ٣ عناصر - ready", "تم تسجيل ١١ عنصرًا - ready", "تم تسجيل ١٠٠ عنصر - ready"]],
  outboxMixed: [["Outbox sync left 0 retryable and 0 terminal failures.", "Outbox sync left 1 retryable and 1 terminal failure.", "Outbox sync left 2 retryable and 2 terminal failures."],
    ["خلّفت مزامنة صندوق الصادر ٠ حالات فشل قابلة لإعادة المحاولة و٠ حالات فشل نهائية.", "خلّفت مزامنة صندوق الصادر ١ حالة فشل قابلة لإعادة المحاولة و١ حالة فشل نهائية.", "خلّفت مزامنة صندوق الصادر ٢ حالتي فشل قابلتين لإعادة المحاولة و٢ حالتي فشل نهائيتين.", "خلّفت مزامنة صندوق الصادر ٣ حالات فشل قابلة لإعادة المحاولة و٣ حالات فشل نهائية.", "خلّفت مزامنة صندوق الصادر ١١ حالة فشل قابلة لإعادة المحاولة و١١ حالة فشل نهائية.", "خلّفت مزامنة صندوق الصادر ١٠٠ حالة فشل قابلة لإعادة المحاولة و١٠٠ حالة فشل نهائية."]],
};

function checkCounts(render: (locale: LocaleCode, count: number) => string, [en, ar]: Expected) {
  expect(enCounts.map(count => render("en", count))).toEqual(en);
  const arabic = arCounts.map(count => render("ar", count));
  expect(arabic).toEqual(ar);
  expect(arabic.join(" ")).not.toMatch(/[0-9]/);
}

test.each(Object.entries(countCopy))("renders the cardinal categories for FieldOps count copy %s", (key, expected) => {
  checkCounts((locale, count) => formatFieldOpsMessage(locale, getStrings(locale).countCopy[key as keyof typeof countCopy], {
    count, retryable: count, terminal: count, completed: 0, amount: "cash", currency: "SAR",
    shift: "open", action: "Load", state: "ready", items: count, drivers: count, parcels: count,
    captured: 0, pending: 0, picked: 0, step: 3, steps: 4, sheets: count,
  }), expected);
});

test("FieldOps has no inline singular/plural copy switches", () => {
  const app = join(__dirname, "../../../apps/fieldops");
  const paths = ["App.tsx", ...readdirSync(join(app, "src"), { recursive: true })
    .filter(path => typeof path === "string" && /\.tsx?$/.test(path))
    .map(path => join("src", path))];
  const inlinePlural = /={2,3}\s*1\s*\?\s*(?:[^\r\n?:]*One\b|["\x27]{2}\s*:\s*["\x27](?:s|es)["\x27]|"(?:box|عنصر|محطة)"\s*:)/u;
  expect(paths.filter(path => inlinePlural.test(readFileSync(join(app, path), "utf8")))).toEqual([]);
});

test("FieldOps plural branches hold no named argument or bare word, so English and Arabic name the same placeholders", () => {
  const block = /\{\w+, plural, ((?:(?:zero|one|two|few|many|other) \{(?:[^{}]|\{\w+\})*\} ?)+)\}/gu;
  for (const file of ["strings-en.ts", "strings-ar.ts"]) {
    const source = readFileSync(join(__dirname, "../../../apps/fieldops/src/i18n", file), "utf8");
    const branches = Array.from(source.matchAll(block), ([, forms]) => forms);
    expect(branches.length).toBeGreaterThan(0);
    expect(branches.filter(forms => /\{\w+\}/u.test(forms))).toEqual([]);
  }
});

type CatalogCase = readonly [(copy: FieldOpsStrings, locale: LocaleCode, count: number) => string, Expected];

const catalog: Record<string, CatalogCase> = {
  "trips.manifestSummary": [(copy, locale, count) => formatFieldOpsMessage(locale, copy.trips.manifestSummary, { parcels: count, manifests: count }), [
    ["0 parcels · 0 sub-manifests", "1 parcel · 1 sub-manifest", "2 parcels · 2 sub-manifests"],
    ["٠ طرود · ٠ بيانات فرعية", "١ طرد · ١ بيان فرعي", "٢ طردان · ٢ بيانان فرعيان", "٣ طرود · ٣ بيانات فرعية", "١١ طردًا · ١١ بيانًا فرعيًا", "١٠٠ طرد · ١٠٠ بيان فرعي"]]],
  "tasksScreen.mapSummary": [(copy, locale, count) => formatFieldOpsMessage(locale, copy.tasksScreen.mapSummary, { areas: count, tasks: count }), [
    ["0 areas · 0 tasks", "1 area · 1 task", "2 areas · 2 tasks"],
    ["٠ مناطق · ٠ مهام", "١ منطقة · ١ مهمة", "٢ منطقتان · ٢ مهمتان", "٣ مناطق · ٣ مهام", "١١ منطقة · ١١ مهمة", "١٠٠ منطقة · ١٠٠ مهمة"]]],
  "loaderScan.stickySub": [(copy, locale, count) => formatFieldOpsMessage(locale, copy.loaderScan.stickySub, { mode: "scan", pending: count, actions: count }), [
    ["scan · 0 pending · 0 actions enabled", "scan · 1 pending · 1 action enabled", "scan · 2 pending · 2 actions enabled"],
    ["scan · ٠ معلّقة · ٠ إجراءات مفعّلة", "scan · ١ معلّقة · ١ إجراء مفعّل", "scan · ٢ معلّقتان · ٢ إجراءان مفعّلان", "scan · ٣ معلّقة · ٣ إجراءات مفعّلة", "scan · ١١ معلّقة · ١١ إجراءً مفعّلًا", "scan · ١٠٠ معلّقة · ١٠٠ إجراء مفعّل"]]],
  "tasks.itemsCount": [(copy, _locale, count) => copy.tasks.itemsCount(count), [
    ["0 items", "1 item", "2 items"],
    ["٠ عناصر", "١ عنصر", "٢ عنصران", "٣ عناصر", "١١ عنصرًا", "١٠٠ عنصر"]]],
  "route.subtitle": [(copy, _locale, count) => copy.route.subtitle(count), [
    ["0 stops", "1 stop", "2 stops"],
    ["٠ محطات", "١ محطة", "٢ محطتان", "٣ محطات", "١١ محطة", "١٠٠ محطة"]]],
  "outbox.pending": [(copy, _locale, count) => copy.outbox.pending(count), [
    ["Pending: 0", "Pending: 1", "Pending: 2"],
    ["قيد الانتظار: ٠", "قيد الانتظار: ١", "قيد الانتظار: ٢", "قيد الانتظار: ٣", "قيد الانتظار: ١١", "قيد الانتظار: ١٠٠"]]],
  "actionFeedback.selectedCount": [(copy, _locale, count) => copy.actionFeedback.selectedCount(count), [
    ["0 selected records", "1 selected record", "2 selected records"],
    ["٠ سجلات محددة", "١ سجل محدد", "٢ سجلان محددان", "٣ سجلات محددة", "١١ سجلًا محددًا", "١٠٠ سجل محدد"]]],
  "actionFeedback.attempts": [(copy, _locale, count) => copy.actionFeedback.attempts(count), [
    ["Attempts: 0", "Attempts: 1", "Attempts: 2"],
    ["المحاولات: ٠", "المحاولات: ١", "المحاولات: ٢", "المحاولات: ٣", "المحاولات: ١١", "المحاولات: ١٠٠"]]],
  "actionFeedback.incidentDetails": [(copy, _locale, count) => copy.actionFeedback.incidentDetails("A", "open", "B", count, "C", "active"), [
    ["Review task A (open) · event B · 0 evidence items · route stop C · source task active",
      "Review task A (open) · event B · 1 evidence item · route stop C · source task active",
      "Review task A (open) · event B · 2 evidence items · route stop C · source task active"],
    ["مهمة المراجعة A (open) · الحدث B · الأدلة ٠ · توقف المسار C · حالة المهمة الأصلية active",
      "مهمة المراجعة A (open) · الحدث B · الأدلة ١ · توقف المسار C · حالة المهمة الأصلية active",
      "مهمة المراجعة A (open) · الحدث B · الأدلة ٢ · توقف المسار C · حالة المهمة الأصلية active",
      "مهمة المراجعة A (open) · الحدث B · الأدلة ٣ · توقف المسار C · حالة المهمة الأصلية active",
      "مهمة المراجعة A (open) · الحدث B · الأدلة ١١ · توقف المسار C · حالة المهمة الأصلية active",
      "مهمة المراجعة A (open) · الحدث B · الأدلة ١٠٠ · توقف المسار C · حالة المهمة الأصلية active"]]],
  "actionAccessibility.pending": [(copy, _locale, count) => copy.actionAccessibility.pending(count), [
    ["0 queued actions.", "1 queued action.", "2 queued actions."],
    ["الإجراءات المنتظرة: ٠.", "الإجراء المنتظر: ١.", "الإجراءان المنتظران: ٢.", "الإجراءات المنتظرة: ٣.", "الإجراء المنتظر: ١١.", "الإجراء المنتظر: ١٠٠."]]],
  "actionAccessibility.routeLoad": [(copy, _locale, count) => copy.actionAccessibility.routeLoad(count, 1, 2), [
    ["Reconcile route load before departure. Missing stops: 0; unexpected scans: 1; duplicate scans: 2.",
      "Reconcile route load before departure. Missing stops: 1; unexpected scans: 1; duplicate scans: 2.",
      "Reconcile route load before departure. Missing stops: 2; unexpected scans: 1; duplicate scans: 2."],
    ["طابق حمولة المسار قبل المغادرة. التوقفات الناقصة: ٠؛ المسحات غير المتوقعة: ١؛ المسحات المكررة: ٢.",
      "طابق حمولة المسار قبل المغادرة. التوقفات الناقصة: ١؛ المسحات غير المتوقعة: ١؛ المسحات المكررة: ٢.",
      "طابق حمولة المسار قبل المغادرة. التوقفات الناقصة: ٢؛ المسحات غير المتوقعة: ١؛ المسحات المكررة: ٢.",
      "طابق حمولة المسار قبل المغادرة. التوقفات الناقصة: ٣؛ المسحات غير المتوقعة: ١؛ المسحات المكررة: ٢.",
      "طابق حمولة المسار قبل المغادرة. التوقفات الناقصة: ١١؛ المسحات غير المتوقعة: ١؛ المسحات المكررة: ٢.",
      "طابق حمولة المسار قبل المغادرة. التوقفات الناقصة: ١٠٠؛ المسحات غير المتوقعة: ١؛ المسحات المكررة: ٢."]]],
  "realMap.excluded": [(copy, _locale, count) => copy.realMap.excluded(count), [
    ["0 items are not plotted because their address data is unavailable, unapproved, or outside the supported map projection.",
      "1 item is not plotted because its address data is unavailable, unapproved, or outside the supported map projection.",
      "2 items are not plotted because their address data is unavailable, unapproved, or outside the supported map projection."],
    ["لم تُعرض ٠ عناصر لعدم توفر بيانات عنوان معتمدة أو لخروج الإحداثيات عن نطاق عرض الخريطة.",
      "لم يُعرض ١ عنصر لعدم توفر بيانات عنوان معتمدة أو لخروج الإحداثيات عن نطاق عرض الخريطة.",
      "لم يُعرض ٢ عنصران لعدم توفر بيانات عنوان معتمدة أو لخروج الإحداثيات عن نطاق عرض الخريطة.",
      "لم تُعرض ٣ عناصر لعدم توفر بيانات عنوان معتمدة أو لخروج الإحداثيات عن نطاق عرض الخريطة.",
      "لم يُعرض ١١ عنصرًا لعدم توفر بيانات عنوان معتمدة أو لخروج الإحداثيات عن نطاق عرض الخريطة.",
      "لم يُعرض ١٠٠ عنصر لعدم توفر بيانات عنوان معتمدة أو لخروج الإحداثيات عن نطاق عرض الخريطة."]]],
  "realMap.group": [(copy, _locale, count) => copy.realMap.group(count), [
    ["View group of 0 items", "View group of 1 item", "View group of 2 items"],
    ["عرض مجموعة من ٠ عناصر", "عرض مجموعة من ١ عنصر", "عرض مجموعة من ٢ عنصرين", "عرض مجموعة من ٣ عناصر", "عرض مجموعة من ١١ عنصرًا", "عرض مجموعة من ١٠٠ عنصر"]]],
  "today.slaRisk": [(copy, locale, count) => formatFieldOpsMessage(locale, copy.today.slaRisk, { count }), [
    ["0 stops at SLA risk", "1 stop at SLA risk", "2 stops at SLA risk"],
    ["٠ محطات معرّضة لخطر تجاوز مهلة الخدمة", "١ محطة معرّضة لخطر تجاوز مهلة الخدمة", "٢ محطتان معرّضتان لخطر تجاوز مهلة الخدمة", "٣ محطات معرّضة لخطر تجاوز مهلة الخدمة", "١١ محطة معرّضة لخطر تجاوز مهلة الخدمة", "١٠٠ محطة معرّضة لخطر تجاوز مهلة الخدمة"]]],
  "stop.actionLogged": [(copy, locale, count) => formatFieldOpsMessage(locale, copy.stop.actionLogged, { count, status: "synced" }), [
    ["Action logged: synced - 0 updates", "Action logged: synced - 1 update", "Action logged: synced - 2 updates"],
    ["تم تسجيل الإجراء: synced - ٠ تحديثات", "تم تسجيل الإجراء: synced - ١ تحديث", "تم تسجيل الإجراء: synced - ٢ تحديثان", "تم تسجيل الإجراء: synced - ٣ تحديثات", "تم تسجيل الإجراء: synced - ١١ تحديثًا", "تم تسجيل الإجراء: synced - ١٠٠ تحديث"]]],
  "pickupDetail.parcelsRemaining": [(copy, locale, count) => formatFieldOpsMessage(locale, copy.pickupDetail.parcelsRemaining, { count }), [
    ["0 parcels remaining", "1 parcel remaining", "2 parcels remaining"],
    ["٠ طرود متبقية", "١ طرد متبقٍ", "٢ طردان متبقيان", "٣ طرود متبقية", "١١ طردًا متبقيًا", "١٠٠ طرد متبقٍ"]]],
  "loaderScan.submitScan": [(copy, locale, count) => formatFieldOpsMessage(locale, copy.loaderScan.submitScan, { count }), [
    ["Submit 0 scans", "Submit 1 scan", "Submit 2 scans"],
    ["إرسال ٠ عمليات مسح", "إرسال ١ عملية مسح", "إرسال ٢ عمليتي مسح", "إرسال ٣ عمليات مسح", "إرسال ١١ عملية مسح", "إرسال ١٠٠ عملية مسح"]]],
  "loaderScan.confirmScans": [(copy, locale, count) => formatFieldOpsMessage(locale, copy.loaderScan.confirmScans, { count }), [
    ["Confirm 0 scans", "Confirm 1 scan", "Confirm 2 scans"],
    ["تأكيد ٠ عمليات مسح", "تأكيد ١ عملية مسح", "تأكيد ٢ عمليتي مسح", "تأكيد ٣ عمليات مسح", "تأكيد ١١ عملية مسح", "تأكيد ١٠٠ عملية مسح"]]],
  "composer.minProofItems": [(copy, locale, count) => formatFieldOpsMessage(locale, copy.composer.minProofItems, { count }), [
    ["At least 0 proof items are required.", "At least 1 proof item is required.", "At least 2 proof items are required."],
    ["يلزم ٠ عناصر إثبات على الأقل.", "يلزم ١ عنصر إثبات على الأقل.", "يلزم ٢ عنصرا إثبات على الأقل.", "يلزم ٣ عناصر إثبات على الأقل.", "يلزم ١١ عنصر إثبات على الأقل.", "يلزم ١٠٠ عنصر إثبات على الأقل."]]],
  "signIn.passwordMinimum": [(copy, locale, count) => formatFieldOpsMessage(locale, copy.signIn.passwordMinimum, { count }), [
    ["Password should be at least 0 characters.", "Password should be at least 1 character.", "Password should be at least 2 characters."],
    ["يجب أن تتكون كلمة المرور من ٠ أحرف على الأقل.", "يجب أن تتكون كلمة المرور من ١ حرف على الأقل.", "يجب أن تتكون كلمة المرور من ٢ حرفين على الأقل.", "يجب أن تتكون كلمة المرور من ٣ أحرف على الأقل.", "يجب أن تتكون كلمة المرور من ١١ حرفًا على الأقل.", "يجب أن تتكون كلمة المرور من ١٠٠ حرف على الأقل."]]],
  "eor.mismatchUnit": [(copy, locale, count) => formatFieldOpsMessage(locale, copy.eor.mismatchUnit, { count }), [
    ["/0 mismatches", "/1 mismatch", "/2 mismatches"],
    ["/٠ غير مطابقة", "/١ غير مطابق", "/٢ غير مطابقين", "/٣ غير مطابقة", "/١١ غير مطابق", "/١٠٠ غير مطابق"]]],
  "shell.queuedRequests": [(copy, locale, count) => formatFieldOpsMessage(locale, copy.shell.queuedRequests, { count }), [
    ["0 POSTs queued", "1 POST queued", "2 POSTs queued"],
    ["٠ طلبات في الانتظار", "١ طلب في الانتظار", "٢ طلبان في الانتظار", "٣ طلبات في الانتظار", "١١ طلبًا في الانتظار", "١٠٠ طلب في الانتظار"]]],
  "riderToday.trips": [(copy, locale, count) => formatFieldOpsMessage(locale, copy.riderToday.trips, { count }), [
    ["0 trips", "1 trip", "2 trips"],
    ["٠ رحلات", "١ رحلة", "٢ رحلتان", "٣ رحلات", "١١ رحلة", "١٠٠ رحلة"]]],
  "today.parcels": [(copy, locale, count) => formatFieldOpsMessage(locale, copy.today.parcels, { count }), [
    ["0× parcels", "1× parcel", "2× parcels"],
    ["٠× طرود", "١× طرد", "٢× طردان", "٣× طرود", "١١× طردًا", "١٠٠× طرد"]]],
  "cashDrop.ledgerSubtitle": [(copy, locale, count) => formatFieldOpsMessage(locale, copy.cashDrop.ledgerSubtitle, { count, amount: "cash" }), [
    ["0 cash stops - cash expected", "1 cash stop - cash expected", "2 cash stops - cash expected"],
    ["٠ محطات تحصيل نقدي - المتوقع cash", "١ محطة تحصيل نقدي - المتوقع cash", "٢ محطتان للتحصيل النقدي - المتوقع cash", "٣ محطات تحصيل نقدي - المتوقع cash", "١١ محطة تحصيل نقدي - المتوقع cash", "١٠٠ محطة تحصيل نقدي - المتوقع cash"]]],
  "currentStopBanner.eta_minutes": [(copy, locale, count) => formatFieldOpsMessage(locale, copy.currentStopBanner.eta_minutes, { n: count }), [
    ["0 min", "1 min", "2 min"],
    ["٠ دقائق", "١ دقيقة", "٢ دقيقتان", "٣ دقائق", "١١ دقيقة", "١٠٠ دقيقة"]]],
  "pickupDetail.continueScanning": [(copy, locale, count) => formatFieldOpsMessage(locale, copy.pickupDetail.continueScanning, { n: count }), [
    ["Continue scanning · 0 left", "Continue scanning · 1 left", "Continue scanning · 2 left"],
    ["متابعة المسح · ٠ متبقية", "متابعة المسح · ١ متبقٍ", "متابعة المسح · ٢ متبقيان", "متابعة المسح · ٣ متبقية", "متابعة المسح · ١١ متبقيًا", "متابعة المسح · ١٠٠ متبقٍ"]]],
  "shell.syncingCount": [(copy, locale, count) => formatFieldOpsMessage(locale, copy.shell.syncingCount, { count }), [
    ["Syncing 0…", "Syncing 1…", "Syncing 2…"],
    ["جارٍ مزامنة ٠ إجراءات…", "جارٍ مزامنة ١ إجراء…", "جارٍ مزامنة ٢ إجراءين…", "جارٍ مزامنة ٣ إجراءات…", "جارٍ مزامنة ١١ إجراءً…", "جارٍ مزامنة ١٠٠ إجراء…"]]],
  "shell.pendingOffline": [(copy, locale, count) => formatFieldOpsMessage(locale, copy.shell.pendingOffline, { count }), [
    ["0 pending · offline", "1 pending · offline", "2 pending · offline"],
    ["٠ معلّقة · غير متصل", "١ معلّق · غير متصل", "٢ معلّقان · غير متصل", "٣ معلّقة · غير متصل", "١١ معلّقًا · غير متصل", "١٠٠ معلّق · غير متصل"]]],
  "shell.pendingSync": [(copy, locale, count) => formatFieldOpsMessage(locale, copy.shell.pendingSync, { count }), [
    ["0 pending · sync", "1 pending · sync", "2 pending · sync"],
    ["٠ معلّقة · مزامنة", "١ معلّق · مزامنة", "٢ معلّقان · مزامنة", "٣ معلّقة · مزامنة", "١١ معلّقًا · مزامنة", "١٠٠ معلّق · مزامنة"]]],
  "shell.tabPending": [(copy, locale, count) => formatFieldOpsMessage(locale, copy.shell.tabPending, { label: "Tab", count }), [
    ["Tab, 0 pending", "Tab, 1 pending", "Tab, 2 pending"],
    ["Tab، ٠ معلّقة", "Tab، ١ معلّق", "Tab، ٢ معلّقان", "Tab، ٣ معلّقة", "Tab، ١١ معلّقًا", "Tab، ١٠٠ معلّق"]]],
  "more.outboxQueued": [(copy, locale, count) => formatFieldOpsMessage(locale, copy.more.outboxQueued, { count }), [
    ["0 queued", "1 queued", "2 queued"],
    ["٠ إجراءات في الانتظار", "١ إجراء في الانتظار", "٢ إجراءان في الانتظار", "٣ إجراءات في الانتظار", "١١ إجراءً في الانتظار", "١٠٠ إجراء في الانتظار"]]],
  "more.outboxInFlight": [(copy, locale, count) => formatFieldOpsMessage(locale, copy.more.outboxInFlight, { count }), [
    ["0 in-flight", "1 in-flight", "2 in-flight"],
    ["٠ إجراءات قيد الإرسال", "١ إجراء قيد الإرسال", "٢ إجراءان قيد الإرسال", "٣ إجراءات قيد الإرسال", "١١ إجراءً قيد الإرسال", "١٠٠ إجراء قيد الإرسال"]]],
  "more.outboxFailed": [(copy, locale, count) => formatFieldOpsMessage(locale, copy.more.outboxFailed, { count }), [
    ["0 failed", "1 failed", "2 failed"],
    ["٠ حالات فشل", "١ حالة فشل", "٢ حالتا فشل", "٣ حالات فشل", "١١ حالة فشل", "١٠٠ حالة فشل"]]],
  "today.pendingFailed": [(copy, locale, count) => formatFieldOpsMessage(locale, copy.today.pendingFailed, { pending: count, failed: count }), [
    ["0 pending · 0 failed", "1 pending · 1 failed", "2 pending · 2 failed"],
    ["٠ معلّقة · ٠ حالات فشل", "١ معلّق · ١ حالة فشل", "٢ معلّقان · ٢ حالتا فشل", "٣ معلّقة · ٣ حالات فشل", "١١ معلّقًا · ١١ حالة فشل", "١٠٠ معلّق · ١٠٠ حالة فشل"]]],
};

test.each(Object.entries(catalog))("renders the cardinal categories for FieldOps %s", (_key, [format, expected]) => {
  checkCounts((locale, count) => format(getStrings(locale), locale, count), expected);
});

test("the sync banner takes its locale from the caller", () => {
  expect(resolveSyncBannerState({ online: false, syncing: false, queueCount: 3 }, "ar").label).toBe("٣ معلّقة · غير متصل");
  expect(resolveSyncBannerState({ online: true, syncing: true, queueCount: 11 }, "ar").label).toBe("جارٍ مزامنة ١١ إجراءً…");
  expect(resolveSyncBannerState({ online: true, syncing: false, queueCount: 2 }, "ar-SA").label).toBe("٢ معلّقان · مزامنة");
  expect(resolveSyncBannerState({ online: false, syncing: false, queueCount: 1 }).label).toBe("1 pending · offline");
});

test("shows the localized singular password limit from the auth error", () => {
  const error = new Error("Password should be at least 1 character");
  expect(formatAuthErrorMessage(error)).toBe("Password should be at least 1 character. Choose a longer password and try again.");
  expect(formatAuthErrorMessage(error, getStrings("ar")))
    .toBe("يجب أن تتكون كلمة المرور من ١ حرف على الأقل. اختر كلمة مرور أطول وحاول مرة أخرى.");
});

test("the auth error reads its digits locale from the catalog it is given, not from object identity", () => {
  const arabicCopy: FieldOpsStrings = { ...getStrings("ar"), signIn: { ...getStrings("ar").signIn } };
  expect(arabicCopy).not.toBe(getStrings("ar"));
  expect(formatAuthErrorMessage(new Error("Password should be at least 12 characters"), arabicCopy))
    .toBe("يجب أن تتكون كلمة المرور من ١٢ حرفًا على الأقل. اختر كلمة مرور أطول وحاول مرة أخرى.");
  expect(getStrings("ar").localeCode).toBe("ar");
  expect(getStrings("en").localeCode).toBe("en");
});

test("uses separate plural categories for each count and uses the total for a ratio", () => {
  const ar = getStrings("ar");
  expect(formatFieldOpsMessage("ar", ar.countCopy.outboxMixed, { retryable: 2, terminal: 1 }))
    .toBe("خلّفت مزامنة صندوق الصادر ٢ حالتي فشل قابلتين لإعادة المحاولة و١ حالة فشل نهائية.");
  expect(formatFieldOpsMessage("ar", ar.countCopy.mapClusters, { items: 3, count: 2 }))
    .toBe("٣ عناصر بإحداثيات - ٢ مجموعتان");
  expect(formatFieldOpsMessage("ar", ar.countCopy.loaderStatus, { count: 2, drivers: 1 }))
    .toBe("٢ طردان متبقيان · ١ سائق ينتظر");
  expect(formatFieldOpsMessage("ar", ar.countCopy.collectedPickups, { count: 1, parcels: 2 }))
    .toBe("١ طلب استلام · تم جمع ٢ طردين");
  expect(formatFieldOpsMessage("ar", ar.trips.manifestSummary, { parcels: 2, manifests: 1 }))
    .toBe("٢ طردان · ١ بيان فرعي");
  expect(formatFieldOpsMessage("ar", ar.tasksScreen.mapSummary, { areas: 1, tasks: 2 }))
    .toBe("١ منطقة · ٢ مهمتان");
  expect(formatFieldOpsMessage("en", getStrings("en").countCopy.pickupsProgress, { pending: 1, picked: 1, count: 2 }))
    .toBe("1 pending · 1/2 parcels");
});

test("formats digits with the full display locale and picks the plural form by language", () => {
  // Numeral policy: ar-AE shows Latin digits, ar-SA shows Arabic-Indic digits; the language alone picks the form.
  expect([0, 1, 2, 3, 11, 100].map(count => formatFieldOpsCount("ar-AE", "photos", count)))
    .toEqual(["0 صور", "1 صورة", "2 صورتان", "3 صور", "11 صورة", "100 صورة"]);
  expect([0, 1, 2, 3, 11, 100].map(count => formatFieldOpsCount("ar-SA", "photos", count)))
    .toEqual(["٠ صور", "١ صورة", "٢ صورتان", "٣ صور", "١١ صورة", "١٠٠ صورة"]);
  expect(formatFieldOpsCount("en-SA", "photos", 2)).toBe("2 photos");
  expect(resolveSyncBannerState({ online: false, syncing: false, queueCount: 3 }, "ar-AE").label).toBe("3 معلّقة · غير متصل");
  expect(resolveSyncBannerState({ online: false, syncing: false, queueCount: 3 }, "ar-SA").label).toBe("٣ معلّقة · غير متصل");
  const ar = getStrings("ar");
  expect(formatFieldOpsMessage("ar-AE", ar.today.pendingFailed, { pending: 11, failed: 2 })).toBe("11 معلّقًا · 2 حالتا فشل");
  expect(formatFieldOpsMessage("ar-SA", ar.today.pendingFailed, { pending: 11, failed: 2 })).toBe("١١ معلّقًا · ٢ حالتا فشل");
});
