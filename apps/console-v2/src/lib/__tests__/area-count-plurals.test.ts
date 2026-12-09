// Console V2 area count messages pick their CLDR plural category through `tCount` (#1270).
// Arabic one names the count in the noun ("<noun> واحد"), the dual is the noun alone, 3-10 take
// the plural, 11-99 the singular accusative and 100+ the singular. Each row is one message family;
// expected values are typed by hand. Other placeholders ({n}, {ok}, {kind}, ...) stay for the caller.
import { renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { I18nProvider, useI18n } from '../i18n';

type Row = readonly [
  path: string,
  en: readonly [one: string, two: string],
  ar: readonly [string, string, string, string, string, string],
];

const EN_COUNTS = [1, 2] as const;
const AR_COUNTS = [0, 1, 2, 3, 11, 100] as const;

// Long Arabic sentences share a typed head or tail.
const COD_STARTED = 'بدأت سير عمل تسويات الدفع عند الاستلام - تمت جدولة {n} من ';
const COD_INTRO = 'بدء سير عمل تسويات الدفع عند الاستلام ';
const CASHIER = 'سجّل تسليم عدّ أمين الصندوق ';
const CASHIER_TAIL = ' للدفع عند الاستلام.';
const VARIANCE = ' أُحيلت إلى المراجعة اليدوية.';
const RESOLVE_EN = ' Choose a resolution kind; required fields are loaded from dispute resolution settings.';
const RESOLVE_AR = ' اختر نوع الحل؛ تُحمَّل الحقول المطلوبة من إعدادات حل النزاعات.';
const LEDGER = ' من دفتر الأستاذ إلى ملف CSV';
const REPRINT = 'أُضيفت إعادة الطباعة إلى الطابور ';
const QUEUE = ' من طابور الطباعة';
const PREPARED = 'جُهّز ملف الاستيراد - {kind} - ';
const BLOCKED_EN = ' Start is disabled until the file or mapping is fixed.';
const BLOCKED_AR = ' البدء معطل حتى يُصلح الملف أو التحويل.';
const GRANTED = 'مُنحت {grantedCount} من أصل ';
const TRIGGERS = 'يطابق {overallPass} من أصل ';
const RESOLVER = ' · تعتمد على الحسم';
const SUSPENDED = 'تم إيقاف {succeeded} من أصل ';
const REACTIVATED = 'تمت إعادة تفعيل {succeeded} من أصل ';
const NOT_SUSPENDED = 'لم يُعلَّق {failed} من أصل ';
const NOT_REACTIVATED = 'لم يُعَد تفعيل {failed} من أصل ';
const RECONCILE_EN = ' will run from canonical transfer counts.';
const RECONCILE_AR = ' للمطابقة في الوجهة اعتمادًا على أعداد التحويل المعتمدة.';
const RECONCILED = 'تمت مطابقة {okCount} من أصل ';
const RECONCILED_TAIL = ' - فشل {failed} - {value}';
const RECORDED = 'تم تسجيل مطابقة التحويل - ';

const ROWS: readonly Row[] = [
  // finance
  [
    'cod.toast.bulkStarted',
    [
      'COD settlement workflows started - {n} of 1 eligible run queued',
      'COD settlement workflows started - {n} of 2 eligible runs queued',
    ],
    [
      `${COD_STARTED}0 تشغيلات مؤهلة`,
      `${COD_STARTED}تشغيل مؤهل واحد`,
      `${COD_STARTED}تشغيلين مؤهلين`,
      `${COD_STARTED}3 تشغيلات مؤهلة`,
      `${COD_STARTED}11 تشغيلًا مؤهلًا`,
      `${COD_STARTED}100 تشغيل مؤهل`,
    ],
  ],
  [
    'cod.bulkSettlement.intro',
    [
      'Start COD settlement workflows for 1 eligible row.',
      'Start COD settlement workflows for 2 eligible rows.',
    ],
    [
      `${COD_INTRO}لـ 0 سجلات مؤهلة.`,
      'بدء سير عمل تسوية الدفع عند الاستلام لسجل مؤهل واحد.',
      `${COD_INTRO}لسجلين مؤهلين.`,
      `${COD_INTRO}لـ 3 سجلات مؤهلة.`,
      `${COD_INTRO}لـ 11 سجلًا مؤهلًا.`,
      `${COD_INTRO}لـ 100 سجل مؤهل.`,
    ],
  ],
  [
    'cod.bulkSettlement.skippedRows',
    ['1 selected row will be skipped.', '2 selected rows will be skipped.'],
    [
      'سيتم تخطي 0 سجلات محددة.',
      'سيتم تخطي سجل محدد واحد.',
      'سيتم تخطي سجلين محددين.',
      'سيتم تخطي 3 سجلات محددة.',
      'سيتم تخطي 11 سجلًا محددًا.',
      'سيتم تخطي 100 سجل محدد.',
    ],
  ],
  [
    'cod.bulkCount.intro',
    [
      'Record cashier-count handover for 1 selected COD row.',
      'Record cashier-count handover for 2 selected COD rows.',
    ],
    [
      `${CASHIER}لـ 0 سجلات محددة${CASHIER_TAIL}`,
      `${CASHIER}لسجل محدد واحد${CASHIER_TAIL}`,
      `${CASHIER}لسجلين محددين${CASHIER_TAIL}`,
      `${CASHIER}لـ 3 سجلات محددة${CASHIER_TAIL}`,
      `${CASHIER}لـ 11 سجلًا محددًا${CASHIER_TAIL}`,
      `${CASHIER}لـ 100 سجل محدد${CASHIER_TAIL}`,
    ],
  ],
  [
    'billing.toast.bulkSent',
    ['Sent 1 invoice', 'Sent 2 invoices'],
    [
      'تم إرسال 0 فواتير',
      'تم إرسال فاتورة واحدة',
      'تم إرسال فاتورتين',
      'تم إرسال 3 فواتير',
      'تم إرسال 11 فاتورةً',
      'تم إرسال 100 فاتورة',
    ],
  ],
  [
    'billing.lines.eventCount',
    ['1 event', '2 events'],
    ['0 أحداث', 'حدث واحد', 'حدثان', '3 أحداث', '11 حدثًا', '100 حدث'],
  ],
  [
    'settlements.variance.batchCount',
    [
      '1 batch with variance escalated to manual review.',
      '2 batches with variance escalated to manual review.',
    ],
    [
      `0 دفعات بها فروقات${VARIANCE}`,
      `دفعة واحدة بها فرق${VARIANCE}`,
      'دفعتان بهما فروقات أُحيلتا إلى المراجعة اليدوية.',
      `3 دفعات بها فروقات${VARIANCE}`,
      `11 دفعةً بها فروقات${VARIANCE}`,
      `100 دفعة بها فروقات${VARIANCE}`,
    ],
  ],
  [
    'disputes.resolveForm.summary',
    [`Resolves 1 dispute.${RESOLVE_EN}`, `Resolves 2 disputes.${RESOLVE_EN}`],
    [
      `يحل 0 نزاعات.${RESOLVE_AR}`,
      `يحل نزاعًا واحدًا.${RESOLVE_AR}`,
      `يحل نزاعين.${RESOLVE_AR}`,
      `يحل 3 نزاعات.${RESOLVE_AR}`,
      `يحل 11 نزاعًا.${RESOLVE_AR}`,
      `يحل 100 نزاع.${RESOLVE_AR}`,
    ],
  ],
  [
    'disputes.modal.resolveMany',
    ['Resolve 1 dispute', 'Resolve 2 disputes'],
    ['حل 0 نزاعات', 'حل نزاع واحد', 'حل نزاعين', 'حل 3 نزاعات', 'حل 11 نزاعًا', 'حل 100 نزاع'],
  ],
  [
    'disputes.modal.escalateMany',
    ['Escalate 1 dispute', 'Escalate 2 disputes'],
    [
      'تصعيد 0 نزاعات',
      'تصعيد نزاع واحد',
      'تصعيد نزاعين',
      'تصعيد 3 نزاعات',
      'تصعيد 11 نزاعًا',
      'تصعيد 100 نزاع',
    ],
  ],
  [
    'disputes.modal.escalatesMany',
    ['Escalates 1 dispute for manager review.', 'Escalates 2 disputes for manager review.'],
    [
      'يصعّد 0 نزاعات لمراجعة المدير.',
      'يصعّد نزاعًا واحدًا لمراجعة المدير.',
      'يصعّد نزاعين لمراجعة المدير.',
      'يصعّد 3 نزاعات لمراجعة المدير.',
      'يصعّد 11 نزاعًا لمراجعة المدير.',
      'يصعّد 100 نزاع لمراجعة المدير.',
    ],
  ],
  [
    'ledger.toast.exported',
    ['Exported 1 ledger row to CSV', 'Exported 2 ledger rows to CSV'],
    [
      `تم تصدير 0 قيود${LEDGER}`,
      `تم تصدير قيد واحد${LEDGER}`,
      `تم تصدير قيدين${LEDGER}`,
      `تم تصدير 3 قيود${LEDGER}`,
      `تم تصدير 11 قيدًا${LEDGER}`,
      `تم تصدير 100 قيد${LEDGER}`,
    ],
  ],
  // platform access
  [
    'platformAccess.accessModule.permissions2',
    ['1 permission', '2 permissions'],
    ['0 أذونات', 'إذن واحد', 'إذنان', '3 أذونات', '11 إذنًا', '100 إذن'],
  ],
  [
    'platformAccess.accessModule.assignees',
    ['1 assignee', '2 assignees'],
    ['0 معيَّنين', 'معيَّن واحد', 'معيَّنان', '3 معيَّنين', '11 معيَّنًا', '100 معيَّن'],
  ],
  [
    'platformAccess.accessModule.permissions3',
    ['1 permission', '2 permissions'],
    ['0 أذونات', 'إذن واحد', 'إذنان', '3 أذونات', '11 إذنًا', '100 إذن'],
  ],
  [
    'platformAccess.accessModule.capabilitiesGranted',
    ['{grantedCount}/1 capability granted', '{grantedCount}/2 capabilities granted'],
    [
      `${GRANTED}0 صلاحيات`,
      `${GRANTED}صلاحية واحدة`,
      `${GRANTED}صلاحيتين`,
      `${GRANTED}3 صلاحيات`,
      `${GRANTED}11 صلاحيةً`,
      `${GRANTED}100 صلاحية`,
    ],
  ],
  [
    'platformAccess.accessModule.roleCount',
    ['1 role', '2 roles'],
    ['0 أدوار', 'دور واحد', 'دوران', '3 أدوار', '11 دورًا', '100 دور'],
  ],
  // platform alerts
  [
    'platformAlerts.conditionEditor.recentTriggersMatch',
    ['{overallPass} / 1 recent trigger matches', '{overallPass} / 2 recent triggers match'],
    [
      `${TRIGGERS}0 مشغّلات حديثة`,
      `${TRIGGERS}مشغّل حديث واحد`,
      `${TRIGGERS}مشغّلين حديثين`,
      `${TRIGGERS}3 مشغّلات حديثة`,
      `${TRIGGERS}11 مشغّلًا حديثًا`,
      `${TRIGGERS}100 مشغّل حديث`,
    ],
  ],
  [
    'platformAlerts.conditionEditor.fixValidationError',
    ['Fix 1 validation error before saving', 'Fix 2 validation errors before saving'],
    [
      'أصلح 0 أخطاء تحقق قبل الحفظ',
      'أصلح خطأ تحقق واحدًا قبل الحفظ',
      'أصلح خطأي تحقق قبل الحفظ',
      'أصلح 3 أخطاء تحقق قبل الحفظ',
      'أصلح 11 خطأ تحقق قبل الحفظ',
      'أصلح 100 خطأ تحقق قبل الحفظ',
    ],
  ],
  [
    'platformAlerts.conditionEditor.blocker',
    ['1 blocker', '2 blockers'],
    ['0 عوائق', 'عائق واحد', 'عائقان', '3 عوائق', '11 عائقًا', '100 عائق'],
  ],
  // platform feature flags
  [
    'platformFeatureFlags.bulkToggleConfirm.toggleFlags',
    ['Toggle 1 flag', 'Toggle 2 flags'],
    [
      'تبديل 0 مفاتيح',
      'تبديل مفتاح واحد',
      'تبديل مفتاحين',
      'تبديل 3 مفاتيح',
      'تبديل 11 مفتاحًا',
      'تبديل 100 مفتاح',
    ],
  ],
  [
    'platformFeatureFlags.featureFlagsModule.bulkToggleFlag',
    ['Bulk toggle 1 flag', 'Bulk toggle 2 flags'],
    [
      'تبديل جماعي لـ 0 مفاتيح',
      'تبديل جماعي لمفتاح واحد',
      'تبديل جماعي لمفتاحين',
      'تبديل جماعي لـ 3 مفاتيح',
      'تبديل جماعي لـ 11 مفتاحًا',
      'تبديل جماعي لـ 100 مفتاح',
    ],
  ],
  // platform labels
  [
    'platformLabels.reprintComposer.reprintQueuedFor',
    ['Reprint queued for 1 label.', 'Reprint queued for 2 labels.'],
    [
      `${REPRINT}لـ 0 ملصقات.`,
      `${REPRINT}لملصق واحد.`,
      `${REPRINT}لملصقين.`,
      `${REPRINT}لـ 3 ملصقات.`,
      `${REPRINT}لـ 11 ملصقًا.`,
      `${REPRINT}لـ 100 ملصق.`,
    ],
  ],
  [
    'platformLabels.reprintComposer.printQueueRowSkipped',
    ['1 print-queue row skipped', '2 print-queue rows skipped'],
    [
      `تخطي 0 صفوف${QUEUE}`,
      `تخطي صف واحد${QUEUE}`,
      `تخطي صفين${QUEUE}`,
      `تخطي 3 صفوف${QUEUE}`,
      `تخطي 11 صفًا${QUEUE}`,
      `تخطي 100 صف${QUEUE}`,
    ],
  ],
  [
    'platformLabels.labelDesign.itemCount',
    ['1 item', '2 items'],
    ['0 عناصر', 'عنصر واحد', 'عنصران', '3 عناصر', '11 عنصرًا', '100 عنصر'],
  ],
  [
    'platformLabels.labelDesignDraftsPanel.draftCount',
    ['1 draft', '2 drafts'],
    ['0 مسودات', 'مسودة واحدة', 'مسودتان', '3 مسودات', '11 مسودةً', '100 مسودة'],
  ],
  [
    'platformLabels.labelsModule.reprintLabels',
    ['Reprint 1 label', 'Reprint 2 labels'],
    [
      'إعادة طباعة 0 ملصقات',
      'إعادة طباعة ملصق واحد',
      'إعادة طباعة ملصقين',
      'إعادة طباعة 3 ملصقات',
      'إعادة طباعة 11 ملصقًا',
      'إعادة طباعة 100 ملصق',
    ],
  ],
  [
    'platformLabels.labelsModule.labelTypes',
    ['1 label type', '2 label types'],
    ['0 أنواع ملصقات', 'نوع ملصق واحد', 'نوعا ملصقات', '3 أنواع ملصقات', '11 نوع ملصق', '100 نوع ملصق'],
  ],
  // platform imports
  [
    'platformImports.importSubmitPanel.importFilePreparedRows',
    ['Import file prepared - {kind} - 1 row', 'Import file prepared - {kind} - 2 rows'],
    [
      `${PREPARED}0 صفوف`,
      `${PREPARED}صف واحد`,
      `${PREPARED}صفان`,
      `${PREPARED}3 صفوف`,
      `${PREPARED}11 صفًا`,
      `${PREPARED}100 صف`,
    ],
  ],
  [
    'platformImports.importSubmitPanel.rows',
    ['{runId} · 1 row', '{runId} · 2 rows'],
    [
      '{runId} · 0 صفوف',
      '{runId} · صف واحد',
      '{runId} · صفان',
      '{runId} · 3 صفوف',
      '{runId} · 11 صفًا',
      '{runId} · 100 صف',
    ],
  ],
  [
    'platformImports.importSubmitPanel.blockedRowsStartIs',
    [`Blocked: 1 row.${BLOCKED_EN}`, `Blocked: 2 rows.${BLOCKED_EN}`],
    [
      `محظور: 0 صفوف.${BLOCKED_AR}`,
      `محظور: صف واحد.${BLOCKED_AR}`,
      `محظور: صفان.${BLOCKED_AR}`,
      `محظور: 3 صفوف.${BLOCKED_AR}`,
      `محظور: 11 صفًا.${BLOCKED_AR}`,
      `محظور: 100 صف.${BLOCKED_AR}`,
    ],
  ],
  [
    'platformImports.importSubmitPanel.readyRowsWarnings',
    ['Ready: 1 row, {warnings}.', 'Ready: 2 rows, {warnings}.'],
    [
      'جاهز: 0 صفوف، {warnings}.',
      'جاهز: صف واحد، {warnings}.',
      'جاهز: صفان، {warnings}.',
      'جاهز: 3 صفوف، {warnings}.',
      'جاهز: 11 صفًا، {warnings}.',
      'جاهز: 100 صف، {warnings}.',
    ],
  ],
  [
    'platformImports.importSubmitPanel.warningCount',
    ['1 warning', '2 warnings'],
    ['0 تحذيرات', 'تحذير واحد', 'تحذيران', '3 تحذيرات', '11 تحذيرًا', '100 تحذير'],
  ],
  // platform mobile policy
  [
    'platformMobilePolicy.mobilePolicyModule.canonicalCategoriesResolverDriven',
    ['1 canonical category · resolver-driven', '2 canonical categories · resolver-driven'],
    [
      `0 فئات معتمدة${RESOLVER}`,
      `فئة معتمدة واحدة${RESOLVER}`,
      `فئتان معتمدتان${RESOLVER}`,
      `3 فئات معتمدة${RESOLVER}`,
      `11 فئةً معتمدةً${RESOLVER}`,
      `100 فئة معتمدة${RESOLVER}`,
    ],
  ],
  // platform organizations
  [
    'platformOrganizations.rejectReasonForm.rejectRequests',
    ['Reject 1 request', 'Reject 2 requests'],
    ['رفض 0 طلبات', 'رفض طلب واحد', 'رفض طلبين', 'رفض 3 طلبات', 'رفض 11 طلبًا', 'رفض 100 طلب'],
  ],
  [
    'platformOrganizations.organizationsModule.rejectTenantRequests',
    ['Reject 1 tenant request', 'Reject 2 tenant requests'],
    [
      'رفض 0 طلبات مستأجرين',
      'رفض طلب مستأجر واحد',
      'رفض طلبي مستأجرين',
      'رفض 3 طلبات مستأجرين',
      'رفض 11 طلب مستأجر',
      'رفض 100 طلب مستأجر',
    ],
  ],
  // platform users
  [
    'platformUsers.profileTab.activeRole',
    ['1 active role', '2 active roles'],
    ['0 أدوار نشطة', 'دور نشط واحد', 'دوران نشطان', '3 أدوار نشطة', '11 دورًا نشطًا', '100 دور نشط'],
  ],
  [
    'platformUsers.capabilitiesTab.permissions',
    ['1 permission', '2 permissions'],
    ['0 أذونات', 'إذن واحد', 'إذنان', '3 أذونات', '11 إذنًا', '100 إذن'],
  ],
  [
    'platformUsers.usersModule.usersSuspendedCount',
    ['{succeeded}/1 user suspended', '{succeeded}/2 users suspended'],
    [
      `${SUSPENDED}0 مستخدمين`,
      `${SUSPENDED}مستخدم واحد`,
      `${SUSPENDED}مستخدمَين`,
      `${SUSPENDED}3 مستخدمين`,
      `${SUSPENDED}11 مستخدمًا`,
      `${SUSPENDED}100 مستخدم`,
    ],
  ],
  [
    'platformUsers.usersModule.usersReactivatedCount',
    ['{succeeded}/1 user reactivated', '{succeeded}/2 users reactivated'],
    [
      `${REACTIVATED}0 مستخدمين`,
      `${REACTIVATED}مستخدم واحد`,
      `${REACTIVATED}مستخدمَين`,
      `${REACTIVATED}3 مستخدمين`,
      `${REACTIVATED}11 مستخدمًا`,
      `${REACTIVATED}100 مستخدم`,
    ],
  ],
  [
    'platformUsers.usersModule.userSWereNot',
    ['{failed}/1 user was not suspended', '{failed}/2 users were not suspended'],
    [
      `${NOT_SUSPENDED}0 مستخدمين`,
      `${NOT_SUSPENDED}مستخدم واحد`,
      `${NOT_SUSPENDED}مستخدمَين`,
      `${NOT_SUSPENDED}3 مستخدمين`,
      `${NOT_SUSPENDED}11 مستخدمًا`,
      `${NOT_SUSPENDED}100 مستخدم`,
    ],
  ],
  [
    'platformUsers.usersModule.userSWereNot2',
    ['{failed}/1 user was not reactivated', '{failed}/2 users were not reactivated'],
    [
      `${NOT_REACTIVATED}0 مستخدمين`,
      `${NOT_REACTIVATED}مستخدم واحد`,
      `${NOT_REACTIVATED}مستخدمَين`,
      `${NOT_REACTIVATED}3 مستخدمين`,
      `${NOT_REACTIVATED}11 مستخدمًا`,
      `${NOT_REACTIVATED}100 مستخدم`,
    ],
  ],
  // platform warehouse
  [
    'platformWarehouse.warehouseModule.destinationReconcileWorkflowsWill',
    [`1 destination reconcile workflow${RECONCILE_EN}`, `2 destination reconcile workflows${RECONCILE_EN}`],
    [
      `سيُشغَّل 0 مسارات عمل${RECONCILE_AR}`,
      `سيُشغَّل مسار عمل واحد${RECONCILE_AR}`,
      `سيُشغَّل مسارا عمل${RECONCILE_AR}`,
      `سيُشغَّل 3 مسارات عمل${RECONCILE_AR}`,
      `سيُشغَّل 11 مسار عمل${RECONCILE_AR}`,
      `سيُشغَّل 100 مسار عمل${RECONCILE_AR}`,
    ],
  ],
  [
    'platformWarehouse.warehouseModule.reconciledTransfersFailed',
    [
      'Reconciled {okCount}/1 transfer - {failed} failed - {value}',
      'Reconciled {okCount}/2 transfers - {failed} failed - {value}',
    ],
    [
      `${RECONCILED}0 تحويلات${RECONCILED_TAIL}`,
      `${RECONCILED}تحويل واحد${RECONCILED_TAIL}`,
      `${RECONCILED}تحويلين${RECONCILED_TAIL}`,
      `${RECONCILED}3 تحويلات${RECONCILED_TAIL}`,
      `${RECONCILED}11 تحويلًا${RECONCILED_TAIL}`,
      `${RECONCILED}100 تحويل${RECONCILED_TAIL}`,
    ],
  ],
  [
    'platformWarehouse.warehouseModule.transferReconciliationRecordedTransfers',
    ['Transfer reconciliation recorded - 1 transfer', 'Transfer reconciliation recorded - 2 transfers'],
    [
      `${RECORDED}0 تحويلات`,
      `${RECORDED}تحويل واحد`,
      `${RECORDED}تحويلان`,
      `${RECORDED}3 تحويلات`,
      `${RECORDED}11 تحويلًا`,
      `${RECORDED}100 تحويل`,
    ],
  ],
  [
    'platformWarehouse.warehouseModule.items',
    ['{received_count}/1 item', '{received_count}/2 items'],
    [
      '{received_count} من أصل 0 عناصر',
      '{received_count} من أصل عنصر واحد',
      '{received_count} من أصل عنصرين',
      '{received_count} من أصل 3 عناصر',
      '{received_count} من أصل 11 عنصرًا',
      '{received_count} من أصل 100 عنصر',
    ],
  ],
  // catalog service offerings
  [
    'catalogServiceOfferings.serviceOfferingsModule.valueCountActiveOfferings',
    ['{value}: 1 active offering', '{value}: 2 active offerings'],
    [
      '{value}: 0 عروض نشطة',
      '{value}: عرض نشط واحد',
      '{value}: عرضان نشطان',
      '{value}: 3 عروض نشطة',
      '{value}: 11 عرضًا نشطًا',
      '{value}: 100 عرض نشط',
    ],
  ],
  [
    'catalogServiceOfferings.serviceOfferingsModule.togglingAvailabilityAcross',
    ['Toggling availability across 1 offering…', 'Toggling availability across 2 offerings…'],
    [
      'جارٍ تبديل التوفر عبر 0 عروض…',
      'جارٍ تبديل التوفر عبر عرض واحد…',
      'جارٍ تبديل التوفر عبر عرضين…',
      'جارٍ تبديل التوفر عبر 3 عروض…',
      'جارٍ تبديل التوفر عبر 11 عرضًا…',
      'جارٍ تبديل التوفر عبر 100 عرض…',
    ],
  ],
  [
    'catalogServiceOfferings.serviceOfferingsModule.toggledOfferings',
    ['Toggled {ok} of 1 offering.', 'Toggled {ok} of 2 offerings.'],
    [
      'تم تبديل {ok} من أصل 0 عروض.',
      'تم تبديل {ok} من أصل عرض واحد.',
      'تم تبديل {ok} من أصل عرضين.',
      'تم تبديل {ok} من أصل 3 عروض.',
      'تم تبديل {ok} من أصل 11 عرضًا.',
      'تم تبديل {ok} من أصل 100 عرض.',
    ],
  ],
  [
    'catalogServiceOfferings.serviceOfferingsModule.toggledOfferingsWithFailures',
    ['Toggled {ok} of 1 offering ({fail} failed).', 'Toggled {ok} of 2 offerings ({fail} failed).'],
    [
      'تم تبديل {ok} من أصل 0 عروض (فشل {fail}).',
      'تم تبديل {ok} من أصل عرض واحد (فشل {fail}).',
      'تم تبديل {ok} من أصل عرضين (فشل {fail}).',
      'تم تبديل {ok} من أصل 3 عروض (فشل {fail}).',
      'تم تبديل {ok} من أصل 11 عرضًا (فشل {fail}).',
      'تم تبديل {ok} من أصل 100 عرض (فشل {fail}).',
    ],
  ],
  [
    'catalogServiceOfferings.serviceOfferingsModule.archivingActiveOfferings',
    ['Archiving 1 active offering…', 'Archiving 2 active offerings…'],
    [
      'جارٍ أرشفة 0 عروض نشطة…',
      'جارٍ أرشفة عرض نشط واحد…',
      'جارٍ أرشفة عرضين نشطين…',
      'جارٍ أرشفة 3 عروض نشطة…',
      'جارٍ أرشفة 11 عرضًا نشطًا…',
      'جارٍ أرشفة 100 عرض نشط…',
    ],
  ],
  [
    'catalogServiceOfferings.serviceOfferingsModule.archivedOfferings',
    ['Archived {ok} of 1 offering.', 'Archived {ok} of 2 offerings.'],
    [
      'تمت أرشفة {ok} من أصل 0 عروض.',
      'تمت أرشفة {ok} من أصل عرض واحد.',
      'تمت أرشفة {ok} من أصل عرضين.',
      'تمت أرشفة {ok} من أصل 3 عروض.',
      'تمت أرشفة {ok} من أصل 11 عرضًا.',
      'تمت أرشفة {ok} من أصل 100 عرض.',
    ],
  ],
  [
    'catalogServiceOfferings.serviceOfferingsModule.archivedOfferingsWithFailures',
    ['Archived {ok} of 1 offering ({fail} failed).', 'Archived {ok} of 2 offerings ({fail} failed).'],
    [
      'تمت أرشفة {ok} من أصل 0 عروض (فشل {fail}).',
      'تمت أرشفة {ok} من أصل عرض واحد (فشل {fail}).',
      'تمت أرشفة {ok} من أصل عرضين (فشل {fail}).',
      'تمت أرشفة {ok} من أصل 3 عروض (فشل {fail}).',
      'تمت أرشفة {ok} من أصل 11 عرضًا (فشل {fail}).',
      'تمت أرشفة {ok} من أصل 100 عرض (فشل {fail}).',
    ],
  ],
];

function tCountFor(locale: 'en' | 'ar') {
  localStorage.setItem('console-v2.locale', locale);
  return renderHook(() => useI18n().tCount, { wrapper: I18nProvider }).result.current;
}

afterEach(() => {
  localStorage.removeItem('console-v2.locale');
});

describe('Console V2 area count plurals', () => {
  it.each(ROWS)('%s reads English one and other', (path, english) => {
    const tCount = tCountFor('en');
    expect(EN_COUNTS.map((count) => tCount(path, count))).toEqual(english);
  });

  it.each(ROWS)('%s reads every Arabic plural category', (path, _english, arabic) => {
    const tCount = tCountFor('ar');
    expect(AR_COUNTS.map((count) => tCount(path, count))).toEqual(arabic);
  });
});
