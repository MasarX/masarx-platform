import { createUiTranslator } from "../../packages/ui/src/i18n";

const enCounts = [0, 1, 2];
const arCounts = [0, 1, 2, 3, 11, 100];
type Expected = readonly [readonly string[], readonly string[]];

const recordCases: Expected = [
  ["0 records", "1 record", "2 records"],
  ["0 سجلات", "سجل واحد", "سجلان", "3 سجلات", "11 سجلًا", "100 سجل"],
];
const laneCases: Expected = [
  ["0 lanes", "1 lane", "2 lanes"],
  ["0 مسارات", "مسار واحد", "مساران", "3 مسارات", "11 مسارًا", "100 مسار"],
];
const workflowCases: Expected = [
  ["0 workflow commands", "1 workflow command", "2 workflow commands"],
  ["0 أوامر سير عمل", "أمر سير عمل واحد", "أمرا سير عمل", "3 أوامر سير عمل", "11 أمر سير عمل", "100 أمر سير عمل"],
];
const coverageCases: Expected = [
  [
    "0/0 lanes mapped to workflow commands (0 commands).",
    "0/1 lane mapped to workflow commands (1 command).",
    "0/2 lanes mapped to workflow commands (2 commands).",
  ],
  [
    "رُبط 0 من أصل 0 مسارات بأوامر سير العمل (0 أوامر).",
    "رُبط 0 من أصل مسار واحد بأوامر سير العمل (أمر واحد).",
    "رُبط 0 من أصل مسارين بأوامر سير العمل (أمران).",
    "رُبط 0 من أصل 3 مسارات بأوامر سير العمل (3 أوامر).",
    "رُبط 0 من أصل 11 مسارًا بأوامر سير العمل (11 أمرًا).",
    "رُبط 0 من أصل 100 مسار بأوامر سير العمل (100 أمر).",
  ],
];

const cases: Record<string, Expected> = {
  "navigation.searchResultsLabel": [
    ["0 results", "1 result", "2 results"],
    ["0 نتائج", "نتيجة واحدة", "نتيجتان", "3 نتائج", "11 نتيجة", "100 نتيجة"]],
  "commandCatalog.summary.filtered": [
    ["Showing 0 of 0 commands", "Showing 0 of 1 command", "Showing 0 of 2 commands"],
    ["عرض 0 من أصل 0 أوامر", "عرض 0 من أصل أمر واحد", "عرض 0 من أصل أمرين", "عرض 0 من أصل 3 أوامر", "عرض 0 من أصل 11 أمرًا", "عرض 0 من أصل 100 أمر"]],
  "dashboard.commandCenter.lanes.commands": [
    ["0/0 commands", "0/1 command", "0/2 commands"],
    ["0/0 أوامر", "0/1 أمر", "0/2 أمران", "0/3 أوامر", "0/11 أمرًا", "0/100 أمر"]],
  "dashboard.commandCenter.lanes.records": [
    ["0 records", "1 record", "2 records"],
    ["0 سجلات", "سجل واحد", "سجلان", "3 سجلات", "11 سجلًا", "100 سجل"]],
  "dashboard.moduleRecords": [
    ["0 records", "1 record", "2 records"],
    ["0 سجلات", "سجل واحد", "سجلان", "3 سجلات", "11 سجلًا", "100 سجل"]],
  "trackingMap.pageCount": [
    ["0 locations on this page", "1 location on this page", "2 locations on this page"],
    ["0 مواقع في هذه الصفحة", "موقع واحد في هذه الصفحة", "موقعان في هذه الصفحة", "3 مواقع في هذه الصفحة", "11 موقعًا في هذه الصفحة", "100 موقع في هذه الصفحة"]],
  "onboardingReadiness.findings.clientSafeSummary": [
    ["0 onboarding readiness blockers remain for this scope.", "1 onboarding readiness blocker remains for this scope.", "2 onboarding readiness blockers remain for this scope."],
    ["0 عوائق لجاهزية الإعداد تبقى لهذا النطاق.", "عائق واحد لجاهزية الإعداد يبقى لهذا النطاق.", "عائقان لجاهزية الإعداد يبقيان لهذا النطاق.", "3 عوائق لجاهزية الإعداد تبقى لهذا النطاق.", "11 عائقًا لجاهزية الإعداد يبقى لهذا النطاق.", "100 عائق لجاهزية الإعداد يبقى لهذا النطاق."]],
  "resourceActions.printProgress.selectionTitle": [
    ["Printing 0 labels", "Printing label", "Printing 2 labels"],
    ["جارٍ طباعة 0 ملصقات", "جارٍ طباعة الملصق", "جارٍ طباعة ملصقين", "جارٍ طباعة 3 ملصقات", "جارٍ طباعة 11 ملصقًا", "جارٍ طباعة 100 ملصق"]],
  "resourceActions.printProgress.detail.pendingCount": [
    ["0 labels are still pending generation.", "1 label is still pending generation.", "2 labels are still pending generation."],
    ["0 ملصقات ما زالت بانتظار الإنشاء.", "ملصق واحد ما زال بانتظار الإنشاء.", "ملصقان ما زالا بانتظار الإنشاء.", "3 ملصقات ما زالت بانتظار الإنشاء.", "11 ملصقًا ما زال بانتظار الإنشاء.", "100 ملصق ما زال بانتظار الإنشاء."]],
  "resourceActions.printProgress.detail.readyCount": [
    ["0 labels are ready for bundling.", "1 label is ready for bundling.", "2 labels are ready for bundling."],
    ["0 ملصقات جاهزة للتجميع.", "ملصق واحد جاهز للتجميع.", "ملصقان جاهزان للتجميع.", "3 ملصقات جاهزة للتجميع.", "11 ملصقًا جاهزًا للتجميع.", "100 ملصق جاهز للتجميع."]],
  "resourceActions.confirm.description": [
    ["Submit Archive for 0 records.", "Submit Archive for 1 record.", "Submit Archive for 2 records."],
    ["تنفيذ Archive على 0 سجلات.", "تنفيذ Archive على سجل واحد.", "تنفيذ Archive على سجلين.", "تنفيذ Archive على 3 سجلات.", "تنفيذ Archive على 11 سجلًا.", "تنفيذ Archive على 100 سجل."]],
  "resourceActions.feedback.pending": [
    ["Archive is running for 0 selected records.", "Archive is running for 1 selected record.", "Archive is running for 2 selected records."],
    ["جارٍ تنفيذ Archive على 0 سجلات محددة.", "جارٍ تنفيذ Archive على سجل محدد واحد.", "جارٍ تنفيذ Archive على سجلين محددين.", "جارٍ تنفيذ Archive على 3 سجلات محددة.", "جارٍ تنفيذ Archive على 11 سجلًا محددًا.", "جارٍ تنفيذ Archive على 100 سجل محدد."]],
  "resourceActions.toast.successDescription": [
    ["Queued for 0 records.", "Queued for 1 record.", "Queued for 2 records."],
    ["أُضيف إلى قائمة الانتظار لـ 0 سجلات.", "أُضيف إلى قائمة الانتظار لسجل واحد.", "أُضيف إلى قائمة الانتظار لسجلين.", "أُضيف إلى قائمة الانتظار لـ 3 سجلات.", "أُضيف إلى قائمة الانتظار لـ 11 سجلًا.", "أُضيف إلى قائمة الانتظار لـ 100 سجل."]],
  "resourceDownload.status.success": [
    ["Opened 0 label downloads.", "Opened 1 label download.", "Opened 2 label downloads."],
    ["تم فتح 0 تنزيلات للملصقات.", "تم فتح تنزيل واحد للملصق.", "تم فتح تنزيلين للملصقات.", "تم فتح 3 تنزيلات للملصقات.", "تم فتح 11 تنزيلًا للملصقات.", "تم فتح 100 تنزيل للملصقات."]],
  "resourceDownload.status.partial": [
    ["Opened 0 label downloads. 0 failed.", "Opened 1 label download. 1 failed.", "Opened 2 label downloads. 2 failed."],
    ["تم فتح 0 تنزيلات للملصقات. لم يفشل أي ملف.", "تم فتح تنزيل واحد للملصق. تعذر فتح ملف واحد.", "تم فتح تنزيلين للملصقات. تعذر فتح ملفين.", "تم فتح 3 تنزيلات للملصقات. تعذر فتح 3 ملفات.", "تم فتح 11 تنزيلًا للملصقات. تعذر فتح 11 ملفًا.", "تم فتح 100 تنزيل للملصقات. تعذر فتح 100 ملف."]],
  "pickupWaves.ledger.description": [
    ["Loaded from pickup_waves. 0 rows on this page.", "Loaded from pickup_waves. 1 row on this page.", "Loaded from pickup_waves. 2 rows on this page."],
    ["محمّل من pickup_waves. عدد الصفوف في هذه الصفحة: 0.", "محمّل من pickup_waves. صف واحد في هذه الصفحة.", "محمّل من pickup_waves. صفان في هذه الصفحة.", "محمّل من pickup_waves. 3 صفوف في هذه الصفحة.", "محمّل من pickup_waves. 11 صفًا في هذه الصفحة.", "محمّل من pickup_waves. 100 صف في هذه الصفحة."]],
  "pickupRequests.ledger.description": [
    ["Loaded from pickup_requests. 0 rows on this page.", "Loaded from pickup_requests. 1 row on this page.", "Loaded from pickup_requests. 2 rows on this page."],
    ["محمّل من pickup_requests. عدد الصفوف في هذه الصفحة: 0.", "محمّل من pickup_requests. صف واحد في هذه الصفحة.", "محمّل من pickup_requests. صفان في هذه الصفحة.", "محمّل من pickup_requests. 3 صفوف في هذه الصفحة.", "محمّل من pickup_requests. 11 صفًا في هذه الصفحة.", "محمّل من pickup_requests. 100 صف في هذه الصفحة."]],
  "pickupFailures.ledger.description": [
    ["Loaded from pickup_failures. 0 rows on this page.", "Loaded from pickup_failures. 1 row on this page.", "Loaded from pickup_failures. 2 rows on this page."],
    ["محمّل من pickup_failures. عدد الصفوف في هذه الصفحة: 0.", "محمّل من pickup_failures. صف واحد في هذه الصفحة.", "محمّل من pickup_failures. صفان في هذه الصفحة.", "محمّل من pickup_failures. 3 صفوف في هذه الصفحة.", "محمّل من pickup_failures. 11 صفًا في هذه الصفحة.", "محمّل من pickup_failures. 100 صف في هذه الصفحة."]],
  "resourceImport.run.processed": [
    ["Processed 0 of 0 staged rows", "Processed 0 of 1 staged row", "Processed 0 of 2 staged rows"],
    ["عولج 0 من أصل 0 صفوف مجهّزة", "عولج 0 من أصل صف واحد مجهّز", "عولج 0 من أصل صفين مجهّزين", "عولج 0 من أصل 3 صفوف مجهّزة", "عولج 0 من أصل 11 صفًا مجهّزًا", "عولج 0 من أصل 100 صف مجهّز"]],
  "resourceImport.run.remaining": [
    ["0 rows remaining", "1 row remaining", "2 rows remaining"],
    ["0 صفوف متبقية", "صف واحد متبقٍ", "صفان متبقيان", "3 صفوف متبقية", "11 صفًا متبقيًا", "100 صف متبقٍ"]],
  "resourceImport.approval.blockedRows": [
    ["0 rows are blocked and will be skipped into the annotated error export.", "1 row is blocked and will be skipped into the annotated error export.", "2 rows are blocked and will be skipped into the annotated error export."],
    ["حُجبت 0 صفوف وستُنقل إلى ملف الأخطاء المشروح.", "حُجب صف واحد وسيُنقل إلى ملف الأخطاء المشروح.", "حُجب صفان وسيُنقلان إلى ملف الأخطاء المشروح.", "حُجبت 3 صفوف وستُنقل إلى ملف الأخطاء المشروح.", "حُجب 11 صفًا وسيُنقل إلى ملف الأخطاء المشروح.", "حُجب 100 صف وسيُنقل إلى ملف الأخطاء المشروح."]],
  "dashboard.commandCenter.summary.registryReadbackIssues": [
    ["0 registry issues need review.", "1 registry issue needs review.", "2 registry issues need review."],
    ["0 مشاكل في السجلات تحتاج إلى مراجعة.", "مشكلة واحدة في السجلات تحتاج إلى مراجعة.", "مشكلتان في السجلات تحتاجان إلى مراجعة.", "3 مشاكل في السجلات تحتاج إلى مراجعة.", "11 مشكلة في السجلات تحتاج إلى مراجعة.", "100 مشكلة في السجلات تحتاج إلى مراجعة."]],
  "labelDesigner.diff.changes": [
    ["0 changes", "1 change", "2 changes"],
    ["0 تغييرات", "تغيير واحد", "تغييران", "3 تغييرات", "11 تغييرًا", "100 تغيير"]],
  "resourceImport.mapping.requiredRemaining": [
    ["0 required fields still need a source column or one shared value.", "1 required field still needs a source column or one shared value.", "2 required fields still need a source column or one shared value."],
    ["0 حقول إلزامية لا تزال تحتاج إلى عمود مصدر أو قيمة مشتركة.", "حقل إلزامي واحد لا يزال يحتاج إلى عمود مصدر أو قيمة مشتركة.", "حقلان إلزاميان لا يزالان يحتاجان إلى عمود مصدر أو قيمة مشتركة.", "3 حقول إلزامية لا تزال تحتاج إلى عمود مصدر أو قيمة مشتركة.", "11 حقلًا إلزاميًا لا يزال يحتاج إلى عمود مصدر أو قيمة مشتركة.", "100 حقل إلزامي لا يزال يحتاج إلى عمود مصدر أو قيمة مشتركة."]],
  "resourceImport.mapping.runtimeRequired": [
    ["The dry-run found 0 additional mandatory fields from the live destination schema: code.", "The dry-run found 1 additional mandatory field from the live destination schema: code.", "The dry-run found 2 additional mandatory fields from the live destination schema: code."],
    ["وجد التشغيل التجريبي 0 حقول إلزامية إضافية في مخطط الوجهة الحالي: code.", "وجد التشغيل التجريبي حقلًا إلزاميًا إضافيًا واحدًا في مخطط الوجهة الحالي: code.", "وجد التشغيل التجريبي حقلين إلزاميين إضافيين في مخطط الوجهة الحالي: code.", "وجد التشغيل التجريبي 3 حقول إلزامية إضافية في مخطط الوجهة الحالي: code.", "وجد التشغيل التجريبي 11 حقلًا إلزاميًا إضافيًا في مخطط الوجهة الحالي: code.", "وجد التشغيل التجريبي 100 حقل إلزامي إضافي في مخطط الوجهة الحالي: code."]],
  "resourceImport.mapping.requiredAttention": [
    ["0 required fields still need attention", "1 required field still needs attention", "2 required fields still need attention"],
    ["0 حقول إلزامية تحتاج إلى مراجعة", "حقل إلزامي واحد يحتاج إلى مراجعة", "حقلان إلزاميان يحتاجان إلى مراجعة", "3 حقول إلزامية تحتاج إلى مراجعة", "11 حقلًا إلزاميًا يحتاج إلى مراجعة", "100 حقل إلزامي يحتاج إلى مراجعة"]],
  "resourceImport.mapping.skippedSourceColumns": [
    ["0 source columns are currently skipped", "1 source column is currently skipped", "2 source columns are currently skipped"],
    ["0 أعمدة مصدر متخطاة حاليًا", "عمود مصدر واحد متخطى حاليًا", "عمودا مصدر متخطيان حاليًا", "3 أعمدة مصدر متخطاة حاليًا", "11 عمود مصدر متخطى حاليًا", "100 عمود مصدر متخطى حاليًا"]],
  "resourceImport.approval.fixedValues": [
    ["0 fields will use one shared value for every row.", "1 field will use one shared value for every row.", "2 fields will use one shared value for every row."],
    ["0 حقول تستخدم قيمة مشتركة واحدة لكل صف.", "حقل واحد يستخدم قيمة مشتركة واحدة لكل صف.", "حقلان يستخدمان قيمة مشتركة واحدة لكل صف.", "3 حقول تستخدم قيمة مشتركة واحدة لكل صف.", "11 حقلًا يستخدم قيمة مشتركة واحدة لكل صف.", "100 حقل يستخدم قيمة مشتركة واحدة لكل صف."]],
  "resourceImport.approval.optionalEmpty": [
    ["0 optional fields are intentionally left empty for this import.", "1 optional field is intentionally left empty for this import.", "2 optional fields are intentionally left empty for this import."],
    ["0 حقول اختيارية متروكة فارغة عمدًا في هذا الاستيراد.", "حقل اختياري واحد متروك فارغًا عمدًا في هذا الاستيراد.", "حقلان اختياريان متروكان فارغين عمدًا في هذا الاستيراد.", "3 حقول اختيارية متروكة فارغة عمدًا في هذا الاستيراد.", "11 حقلًا اختياريًا متروكًا فارغًا عمدًا في هذا الاستيراد.", "100 حقل اختياري متروك فارغًا عمدًا في هذا الاستيراد."]],
  "tabularFile.previewColumnCount": [
    ["Showing 0 of 0 columns", "Showing 0 of 1 column", "Showing 0 of 2 columns"],
    ["عرض 0 من أصل 0 أعمدة", "عرض 0 من أصل عمود واحد", "عرض 0 من أصل عمودين", "عرض 0 من أصل 3 أعمدة", "عرض 0 من أصل 11 عمودًا", "عرض 0 من أصل 100 عمود"],
  ],
  "tabularFile.previewShowFirstColumns": [
    ["Show first 0 columns", "Show first 1 column", "Show first 2 columns"],
    ["عرض أول 0 أعمدة", "عرض العمود الأول", "عرض أول عمودين", "عرض أول 3 أعمدة", "عرض أول 11 عمودًا", "عرض أول 100 عمود"],
  ],
  "onboardingReadiness.labelDesign.readyCount": [
    ["0/0 settings present", "0/1 setting present", "0/2 settings present"],
    ["الإعدادات الموجودة: 0/0", "الإعداد الموجود: 0/1", "الإعدادان الموجودان: 0/2", "الإعدادات الموجودة: 0/3", "الإعداد الموجود: 0/11", "الإعداد الموجود: 0/100"],
  ],
  "resourceActions.disabled.minSelection": [
    ["Select at least 0 rows.", "Select at least 1 row.", "Select at least 2 rows."],
    ["حدّد 0 صفوف على الأقل.", "حدّد صفًا واحدًا على الأقل.", "حدّد صفين على الأقل.", "حدّد 3 صفوف على الأقل.", "حدّد 11 صفًا على الأقل.", "حدّد 100 صف على الأقل."],
  ],
  "resourceActions.disabled.maxSelection": [
    ["Select 0 or fewer rows.", "Select at most 1 row.", "Select 2 or fewer rows."],
    ["حدّد 0 صفوف أو أقل.", "حدّد صفًا واحدًا أو أقل.", "حدّد صفين أو أقل.", "حدّد 3 صفوف أو أقل.", "حدّد 11 صفًا أو أقل.", "حدّد 100 صف أو أقل."],
  ],
  "resourceActions.resultReadback.toast.failureWithQueuedDescription": [
    ["Verified 0 completed, 0 failed, 0 already processed and 0 queued out of 0 records.", "Verified 0 completed, 0 failed, 0 already processed and 0 queued out of 1 record.", "Verified 0 completed, 0 failed, 0 already processed and 0 queued out of 2 records."],
    [
      "تم التحقق من اكتمال 0 وفشل 0 ومعالجة 0 مسبقا وانتظار 0 من أصل 0 سجلات.",
      "تم التحقق من اكتمال 0 وفشل 0 ومعالجة 0 مسبقا وانتظار 0 من أصل سجل واحد.",
      "تم التحقق من اكتمال 0 وفشل 0 ومعالجة 0 مسبقا وانتظار 0 من أصل سجلين.",
      "تم التحقق من اكتمال 0 وفشل 0 ومعالجة 0 مسبقا وانتظار 0 من أصل 3 سجلات.",
      "تم التحقق من اكتمال 0 وفشل 0 ومعالجة 0 مسبقا وانتظار 0 من أصل 11 سجلًا.",
      "تم التحقق من اكتمال 0 وفشل 0 ومعالجة 0 مسبقا وانتظار 0 من أصل 100 سجل.",
    ],
  ],
  "resourceActions.resultReadback.toast.successDescription": [
    ["Verified 0 successful and 0 already processed out of 0 records.", "Verified 0 successful and 0 already processed out of 1 record.", "Verified 0 successful and 0 already processed out of 2 records."],
    [
      "تم التحقق من نجاح 0 ومعالجة 0 مسبقا من أصل 0 سجلات.",
      "تم التحقق من نجاح 0 ومعالجة 0 مسبقا من أصل سجل واحد.",
      "تم التحقق من نجاح 0 ومعالجة 0 مسبقا من أصل سجلين.",
      "تم التحقق من نجاح 0 ومعالجة 0 مسبقا من أصل 3 سجلات.",
      "تم التحقق من نجاح 0 ومعالجة 0 مسبقا من أصل 11 سجلًا.",
      "تم التحقق من نجاح 0 ومعالجة 0 مسبقا من أصل 100 سجل.",
    ],
  ],
  "resourceActions.resultReadback.toast.failureDescription": [
    ["Verified 0 successful, 0 failed, and 0 already processed out of 0 records.", "Verified 0 successful, 0 failed, and 0 already processed out of 1 record.", "Verified 0 successful, 0 failed, and 0 already processed out of 2 records."],
    [
      "تم التحقق من نجاح 0 وفشل 0 ومعالجة 0 مسبقا من أصل 0 سجلات.",
      "تم التحقق من نجاح 0 وفشل 0 ومعالجة 0 مسبقا من أصل سجل واحد.",
      "تم التحقق من نجاح 0 وفشل 0 ومعالجة 0 مسبقا من أصل سجلين.",
      "تم التحقق من نجاح 0 وفشل 0 ومعالجة 0 مسبقا من أصل 3 سجلات.",
      "تم التحقق من نجاح 0 وفشل 0 ومعالجة 0 مسبقا من أصل 11 سجلًا.",
      "تم التحقق من نجاح 0 وفشل 0 ومعالجة 0 مسبقا من أصل 100 سجل.",
    ],
  ],
  "resourceActions.printProgress.detail.readyProgress": [
    ["0 of 0 labels are ready.", "0 of 1 label is ready.", "0 of 2 labels are ready."],
    ["0 من 0 ملصقات جاهزة.", "0 من ملصق واحد جاهز.", "0 من ملصقين جاهزين.", "0 من 3 ملصقات جاهزة.", "0 من 11 ملصقًا جاهزًا.", "0 من 100 ملصق جاهز."],
  ],
  "resourceActions.bulkAction.shipments.updateStatus.confirmDescription": [
    ["Update status for 0 shipments.", "Update status for 1 shipment.", "Update status for 2 shipments."],
    ["تحديث حالة 0 شحنات.", "تحديث حالة شحنة واحدة.", "تحديث حالة شحنتين.", "تحديث حالة 3 شحنات.", "تحديث حالة 11 شحنة.", "تحديث حالة 100 شحنة."],
  ],
  "resourceActions.bulkAction.shipments.assignRoute.confirmDescription": [
    ["Assign 0 shipments to the selected route.", "Assign 1 shipment to the selected route.", "Assign 2 shipments to the selected route."],
    ["تعيين 0 شحنات إلى المسار المحدد.", "تعيين شحنة واحدة إلى المسار المحدد.", "تعيين شحنتين إلى المسار المحدد.", "تعيين 3 شحنات إلى المسار المحدد.", "تعيين 11 شحنة إلى المسار المحدد.", "تعيين 100 شحنة إلى المسار المحدد."],
  ],
  "resourceDownload.disabled.tooMany": [
    ["Select 0 or fewer records to download labels.", "Select at most 1 record to download labels.", "Select 2 or fewer records to download labels."],
    ["اختر ما لا يزيد على 0 سجلات لتنزيل الملصقات.", "اختر ما لا يزيد على سجل واحد لتنزيل الملصقات.", "اختر ما لا يزيد على سجلين لتنزيل الملصقات.", "اختر ما لا يزيد على 3 سجلات لتنزيل الملصقات.", "اختر ما لا يزيد على 11 سجلًا لتنزيل الملصقات.", "اختر ما لا يزيد على 100 سجل لتنزيل الملصقات."],
  ],
  "resourceDownload.toast.successDescription": [
    ["Opened 0 label files.", "Opened 1 label file.", "Opened 2 label files."],
    ["تم فتح 0 ملفات ملصقات.", "تم فتح ملف ملصق واحد.", "تم فتح ملفَّي ملصقات.", "تم فتح 3 ملفات ملصقات.", "تم فتح 11 ملف ملصق.", "تم فتح 100 ملف ملصق."],
  ],
  "resourceDownload.toast.partialDescription": [
    ["Opened 0 files. 0 failed.", "Opened 1 file. 1 failed.", "Opened 2 files. 2 failed."],
    ["تم فتح 0 ملفات. لم يفشل أي ملف.", "تم فتح ملف واحد. تعذر فتح ملف واحد.", "تم فتح ملفين. تعذر فتح ملفين.", "تم فتح 3 ملفات. تعذر فتح 3 ملفات.", "تم فتح 11 ملفًا. تعذر فتح 11 ملفًا.", "تم فتح 100 ملف. تعذر فتح 100 ملف."],
  ],
  "dashboard.capabilitiesResources": [
    ["0 resources", "1 resource", "2 resources"],
    ["0 موارد", "مورد واحد", "موردان", "3 موارد", "11 موردًا", "100 مورد"],
  ],
  "dashboard.healthChecks.capabilities.detail": [
    ["0 capability grants active.", "1 capability grant active.", "2 capability grants active."],
    ["0 منح صلاحيات نشطة.", "1 منح صلاحية نشط.", "2 منحا صلاحيات نشطان.", "3 منح صلاحيات نشطة.", "11 منح صلاحية نشط.", "100 منح صلاحية نشط."],
  ],
  "dashboard.healthChecks.navigation.detail": [
    ["0 sections in navigation registry.", "1 section in navigation registry.", "2 sections in navigation registry."],
    ["0 أقسام في سجل التنقل.", "قسم واحد في سجل التنقل.", "قسمان في سجل التنقل.", "3 أقسام في سجل التنقل.", "11 قسمًا في سجل التنقل.", "100 قسم في سجل التنقل."],
  ],
  "dashboard.healthChecks.commands.detail": [
    ["0 workflow commands registered.", "1 workflow command registered.", "2 workflow commands registered."],
    ["0 أوامر سير عمل مسجّلة.", "أمر سير عمل مسجّل واحد.", "أمرا سير عمل مسجّلان.", "3 أوامر سير عمل مسجّلة.", "11 أمر سير عمل مسجّل.", "100 أمر سير عمل مسجّل."],
  ],
  "dashboard.healthChecks.resources.detail": [
    ["0 resources in UI registry.", "1 resource in UI registry.", "2 resources in UI registry."],
    ["0 موارد في سجل الواجهة.", "مورد واحد في سجل الواجهة.", "موردان في سجل الواجهة.", "3 موارد في سجل الواجهة.", "11 موردًا في سجل الواجهة.", "100 مورد في سجل الواجهة."],
  ],
  "dashboard.commandCenter.summary.metricReadbackPartialDetail": [
    ["Metrics returned for 0/0 visible lanes.", "Metrics returned for 0/1 visible lane.", "Metrics returned for 0/2 visible lanes."],
    ["تم إرجاع المقاييس لـ 0/0 مسارات مرئية.", "تم إرجاع المقاييس لـ 0/1 مسار مرئي.", "تم إرجاع المقاييس لـ 0/2 مسارين مرئيين.", "تم إرجاع المقاييس لـ 0/3 مسارات مرئية.", "تم إرجاع المقاييس لـ 0/11 مسارًا مرئيًا.", "تم إرجاع المقاييس لـ 0/100 مسار مرئي."],
  ],
  "dashboard.commandCenter.degraded.metricsDetail": [
    ["0/0 visible lanes returned metrics.", "0/1 visible lane returned metrics.", "0/2 visible lanes returned metrics."],
    ["0/0 مسارات مرئية أرجعت المقاييس.", "0/1 مسار مرئي أرجع المقاييس.", "0/2 مساران مرئيان أرجعا المقاييس.", "0/3 مسارات مرئية أرجعت المقاييس.", "0/11 مسارًا مرئيًا أرجع المقاييس.", "0/100 مسار مرئي أرجع المقاييس."],
  ],
  "routeOperations.summary.countValue": laneCases,
  "exceptionInbox.summary.countValue": laneCases,
  "routeOperations.lanes.records": recordCases,
  "exceptionInbox.lanes.records": recordCases,
  "routeOperations.lanes.laneCommands": workflowCases,
  "exceptionInbox.lanes.laneCommands": workflowCases,
  "routeOperations.monitor.workflowCount": workflowCases,
  "exceptionInbox.triage.workflowCount": workflowCases,
  "routeOperations.monitor.workflowCoverage": coverageCases,
  "exceptionInbox.triage.workflowCoverage": coverageCases,
  "routeOperations.constraints.coverage": [
    [
      "0 time-window lanes • 0 capacity lanes • 0 skill-aware lanes across 0 lanes.",
      "1 time-window lane • 1 capacity lane • 1 skill-aware lane across 1 lane.",
      "2 time-window lanes • 2 capacity lanes • 2 skill-aware lanes across 2 lanes.",
    ],
    [
      "0 مسارات بنوافذ زمنية • 0 مسارات بقيود السعة • 0 مسارات تراعي المهارات من أصل 0 مسارات.",
      "مسار واحد بنافذة زمنية • مسار واحد بقيد السعة • مسار واحد يراعي المهارات من أصل مسار واحد.",
      "مساران بنوافذ زمنية • مساران بقيود السعة • مساران يراعيان المهارات من أصل مسارين.",
      "3 مسارات بنوافذ زمنية • 3 مسارات بقيود السعة • 3 مسارات تراعي المهارات من أصل 3 مسارات.",
      "11 مسارًا بنافذة زمنية • 11 مسارًا بقيد السعة • 11 مسارًا يراعي المهارات من أصل 11 مسارًا.",
      "100 مسار بنافذة زمنية • 100 مسار بقيد السعة • 100 مسار يراعي المهارات من أصل 100 مسار.",
    ],
  ],
  "routeOperations.experience.coverage": [
    [
      "0 PoD lanes • 0 customer-action lanes across 0 lanes.",
      "1 PoD lane • 1 customer-action lane across 1 lane.",
      "2 PoD lanes • 2 customer-action lanes across 2 lanes.",
    ],
    [
      "0 مسارات لإثبات التسليم • 0 مسارات لإجراءات العملاء من أصل 0 مسارات.",
      "مسار واحد لإثبات التسليم • مسار واحد لإجراءات العملاء من أصل مسار واحد.",
      "مساران لإثبات التسليم • مساران لإجراءات العملاء من أصل مسارين.",
      "3 مسارات لإثبات التسليم • 3 مسارات لإجراءات العملاء من أصل 3 مسارات.",
      "11 مسارًا لإثبات التسليم • 11 مسارًا لإجراءات العملاء من أصل 11 مسارًا.",
      "100 مسار لإثبات التسليم • 100 مسار لإجراءات العملاء من أصل 100 مسار.",
    ],
  ],
  "resourcePage.summary.rows": [
    ["Showing 0 rows", "Showing 1 row", "Showing 2 rows"],
    ["عرض 0 صفوف", "عرض صف واحد", "عرض صفين", "عرض 3 صفوف", "عرض 11 صفًا", "عرض 100 صف"],
  ],
  "workflowStudio.overlapExplorer.results.templates": [
    ["0 workflows", "1 workflow", "2 workflows"],
    ["0 مسارات عمل", "مسار عمل واحد", "مسارا عمل", "3 مسارات عمل", "11 مسار عمل", "100 مسار عمل"],
  ],
  "workflowStudio.overlaps.badge": [
    ["0 duplicates", "1 duplicate", "2 duplicates"],
    ["0 نسخ مكررة", "نسخة مكررة واحدة", "نسختان مكررتان", "3 نسخ مكررة", "11 نسخة مكررة", "100 نسخة مكررة"],
  ],
  "workflowStudio.steps.flow.canvas.nodes.triggerCount": [
    ["0 triggers", "1 trigger", "2 triggers"],
    ["0 محفزات", "محفز واحد", "محفزان", "3 محفزات", "11 محفزًا", "100 محفز"],
  ],
  "labelDesigner.canvas.nBlocksSelected": [
    ["0 blocks selected", "1 block selected", "2 blocks selected"],
    ["0 كتل محددة", "كتلة محددة واحدة", "كتلتان محددتان", "3 كتل محددة", "11 كتلة محددة", "100 كتلة محددة"],
  ],
  "onboardingChecklist.progress": [
    ["0 of 0 steps completed", "0 of 1 step completed", "0 of 2 steps completed"],
    ["0 من 0 خطوات مكتملة", "0 من خطوة واحدة مكتملة", "0 من خطوتين مكتملتين", "0 من 3 خطوات مكتملة", "0 من 11 خطوة مكتملة", "0 من 100 خطوة مكتملة"],
  ],
  "resourceImport.source.headerCount": [
    ["0 headers", "1 header", "2 headers"],
    ["0 عناوين", "عنوان واحد", "عنوانان", "3 عناوين", "11 عنوانًا", "100 عنوان"],
  ],
  "resourceImport.source.rowCount": [
    ["0 rows", "1 row", "2 rows"],
    ["0 صفوف", "صف واحد", "صفان", "3 صفوف", "11 صفًا", "100 صف"],
  ],
  "portalShipmentList.summary.count": [
    ["0 shipments", "1 shipment", "2 shipments"],
    ["0 شحنات", "شحنة واحدة", "شحنتان", "3 شحنات", "11 شحنة", "100 شحنة"],
  ],
  "workflowStudio.triggers.schedules.intervalHours": [
    ["Every 0 hours · UTC", "Every 1 hour · UTC", "Every 2 hours · UTC"],
    ["كل 0 ساعات · UTC", "كل ساعة · UTC", "كل ساعتين · UTC", "كل 3 ساعات · UTC", "كل 11 ساعة · UTC", "كل 100 ساعة · UTC"],
  ],
  "workflowStudio.triggers.schedules.intervalMinutes": [
    ["Every 0 minutes · UTC", "Every 1 minute · UTC", "Every 2 minutes · UTC"],
    ["كل 0 دقائق · UTC", "كل دقيقة · UTC", "كل دقيقتين · UTC", "كل 3 دقائق · UTC", "كل 11 دقيقة · UTC", "كل 100 دقيقة · UTC"],
  ],
  "workflowStudio.triggers.schedules.intervalSeconds": [
    ["Every 0 seconds · UTC", "Every 1 second · UTC", "Every 2 seconds · UTC"],
    ["كل 0 ثوانٍ · UTC", "كل ثانية · UTC", "كل ثانيتين · UTC", "كل 3 ثوانٍ · UTC", "كل 11 ثانية · UTC", "كل 100 ثانية · UTC"],
  ],
  "addressAutocomplete.minChars": [
    ["Type at least 0 characters", "Type at least 1 character", "Type at least 2 characters"],
    [
      "اكتب 0 أحرف على الأقل",
      "اكتب حرفًا واحدًا على الأقل",
      "اكتب حرفين على الأقل",
      "اكتب 3 أحرف على الأقل",
      "اكتب 11 حرفًا على الأقل",
      "اكتب 100 حرف على الأقل",
    ],
  ],
  "resourceFilter.rule.valueAutocompleteHint": [
    ["Type 0+ characters to search", "Type 1+ characters to search", "Type 2+ characters to search"],
    [
      "اكتب 0 أحرف على الأقل للبحث",
      "اكتب حرفًا واحدًا على الأقل للبحث",
      "اكتب حرفين على الأقل للبحث",
      "اكتب 3 أحرف على الأقل للبحث",
      "اكتب 11 حرفًا على الأقل للبحث",
      "اكتب 100 حرف على الأقل للبحث",
    ],
  ],
};

const firstSentence = new Set([
  "onboardingReadiness.findings.clientSafeSummary",
  "resourceImport.approval.blockedRows",
  "resourceImport.approval.fixedValues",
]);
const ratios = new Set(["commandCatalog.summary.filtered", "dashboard.commandCenter.lanes.commands"]);

test.each(Object.entries(cases))("renders the cardinal categories for web %s", (key, [en, ar]) => {
  const render = (locale: string, counts: readonly number[]) => {
    const t = createUiTranslator("ui", { locale });
    return counts.map(count => {
      const message = t(key, {
        count: ratios.has(key) ? 0 : count, total: count, processed: 0, failed: count,
        action: "Archive", fields: "code",
        min: count, max: count, grantCount: count,
        shown: 0, current: 0, ready: 0, expected: count, completed: 0,
        success: 0, failure: 0, already: 0, queued: 0,
        lanes: 0, totalLanes: count, commands: count,
        timeWindows: count, capacity: count, skills: count, pod: count, customer: count,
        timezone: "UTC",
      });
      return firstSentence.has(key) ? message.slice(0, message.indexOf(". ") + 1) : message;
    });
  };
  expect(render("en", enCounts)).toEqual(en);
  expect(render("ar", arCounts)).toEqual(ar);
});

test("web ratios agree with the total and download counts pick their own forms", () => {
  const t = createUiTranslator("ui", { locale: "en" });
  expect(t("dashboard.commandCenter.lanes.commands", { count: 1, total: 2 })).toBe("1/2 commands");
  expect(t("resourceDownload.status.partial", { count: 2, failed: 1 })).toBe("Opened 2 label downloads. 1 failed.");
  expect(t("resourceDownload.toast.partialDescription", { count: 1, failed: 2 })).toBe("Opened 1 file. 2 failed.");
  expect(t("resourceActions.printProgress.detail.readyProgress", { ready: 1, expected: 2 })).toBe("1 of 2 labels are ready.");
  const ar = createUiTranslator("ui", { locale: "ar" });
  expect(ar("routeOperations.monitor.workflowCoverage", { lanes: 1, totalLanes: 2, commands: 3 })).toBe(
    "رُبط 1 من أصل مسارين بأوامر سير العمل (3 أوامر).",
  );
  expect(ar("dashboard.healthChecks.capabilities.detail", { count: "*", grantCount: "0" })).toBe("* منح صلاحيات نشطة.");
  expect(ar("resourceDownload.status.partial", { count: 1, failed: 3 })).toBe("تم فتح تنزيل واحد للملصق. تعذر فتح 3 ملفات.");
});
