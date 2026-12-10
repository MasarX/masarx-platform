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
const SUPPORT_EN = ' recorded for support review.';
const SUPPORT_AR = ' لمراجعة الدعم.';
const TRACE_TAIL = ' · {domain} · {workflows}';
const USAGE_EN = ' while usage confirmation is unavailable; refresh before disabling.';
const USAGE_AR = ' لأن تأكيد الاستخدام غير متاح؛ حدّث قبل التعطيل.';
const LIVE_EN = '; review each impact before disabling.';
const LIVE_AR = ' مباشرة؛ راجع أثر كل منها قبل التعطيل.';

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
  // insights api gateway
  [
    'insightsApiGateway.kpiStrip.errorsCount',
    ['1 error', '2 errors'],
    ['0 أخطاء', 'خطأ واحد', 'خطآن', '3 أخطاء', '11 خطأً', '100 خطأ'],
  ],
  // insights audit reporting
  [
    'insightsReporting.pills.activeDefinitionCount',
    ['1 active definition', '2 active definitions'],
    [
      '0 تعريفات نشطة',
      'تعريف نشط واحد',
      'تعريفان نشطان',
      '3 تعريفات نشطة',
      '11 تعريفًا نشطًا',
      '100 تعريف نشط',
    ],
  ],
  // insights decisions resolutions
  [
    'insightsResolutions.pills.directorySummary',
    ['1 override · {breakdown}', '2 overrides · {breakdown}'],
    [
      '0 تجاوزات · {breakdown}',
      'تجاوز واحد · {breakdown}',
      'تجاوزان · {breakdown}',
      '3 تجاوزات · {breakdown}',
      '11 تجاوزًا · {breakdown}',
      '100 تجاوز · {breakdown}',
    ],
  ],
  // insights events
  [
    'insightsEvents.ui.actionsCount',
    ['1 action', '2 actions'],
    ['0 إجراءات', 'إجراء واحد', 'إجراءان', '3 إجراءات', '11 إجراءً', '100 إجراء'],
  ],
  [
    'insightsEvents.ui.actionEventsCount',
    ['1 action event', '2 action events'],
    ['0 أحداث إجراءات', 'حدث إجراء واحد', 'حدثا إجراء', '3 أحداث إجراءات', '11 حدث إجراء', '100 حدث إجراء'],
  ],
  // insights traces
  [
    'insightsTraces.eventDrawerBody.additionalDetailsCount',
    [`1 additional detail${SUPPORT_EN}`, `2 additional details${SUPPORT_EN}`],
    [
      `0 تفاصيل إضافية مسجّلة${SUPPORT_AR}`,
      `تفصيل إضافي واحد مسجّل${SUPPORT_AR}`,
      `تفصيلان إضافيان مسجّلان${SUPPORT_AR}`,
      `3 تفاصيل إضافية مسجّلة${SUPPORT_AR}`,
      `11 تفصيلًا إضافيًا مسجّلًا${SUPPORT_AR}`,
      `100 تفصيل إضافي مسجّل${SUPPORT_AR}`,
    ],
  ],
  [
    'insightsTraces.tracesModule.eventCounts',
    [`1 event${TRACE_TAIL}`, `2 events${TRACE_TAIL}`],
    [
      `0 أحداث${TRACE_TAIL}`,
      `حدث واحد${TRACE_TAIL}`,
      `حدثان${TRACE_TAIL}`,
      `3 أحداث${TRACE_TAIL}`,
      `11 حدثًا${TRACE_TAIL}`,
      `100 حدث${TRACE_TAIL}`,
    ],
  ],
  [
    'insightsTraces.tracesModule.domainEventCount',
    ['1 domain event', '2 domain events'],
    ['0 أحداث نطاق', 'حدث نطاق واحد', 'حدثا نطاق', '3 أحداث نطاق', '11 حدث نطاق', '100 حدث نطاق'],
  ],
  [
    'insightsTraces.tracesModule.workflowCount',
    ['1 workflow', '2 workflows'],
    [
      '0 عمليات سير عمل',
      'عملية سير عمل واحدة',
      'عمليتا سير عمل',
      '3 عمليات سير عمل',
      '11 عملية سير عمل',
      '100 عملية سير عمل',
    ],
  ],
  // integrations catalog
  [
    'integrationsCatalog.pluginDrawerBody.runtimeBindingSummary',
    ['{ok}/1 runtime binding', '{ok}/2 runtime bindings'],
    [
      '{ok} من أصل 0 روابط وقت تشغيل',
      '{ok} من أصل ربط وقت تشغيل واحد',
      '{ok} من أصل ربطي وقت تشغيل',
      '{ok} من أصل 3 روابط وقت تشغيل',
      '{ok} من أصل 11 ربط وقت تشغيل',
      '{ok} من أصل 100 ربط وقت تشغيل',
    ],
  ],
  // integrations customer migration
  [
    'integrationsCustomerMigration.customerMigrationModule.rows',
    ['{status} / 1 row', '{status} / 2 rows'],
    [
      '{status} / 0 صفوف',
      '{status} / صف واحد',
      '{status} / صفان',
      '{status} / 3 صفوف',
      '{status} / 11 صفًا',
      '{status} / 100 صف',
    ],
  ],
  // integrations intake
  [
    'integrationsIntake.replayLedgerCell.replayCount',
    ['1 replay', '2 replays'],
    [
      '0 إعادات تشغيل',
      'إعادة تشغيل واحدة',
      'إعادتا تشغيل',
      '3 إعادات تشغيل',
      '11 إعادة تشغيل',
      '100 إعادة تشغيل',
    ],
  ],
  // integrations mapping
  [
    'integrationsMapping.mappingModule.sourcesRulesApiRoutes',
    ['1 source - {rules} - {apiRoutes}', '2 sources - {rules} - {apiRoutes}'],
    [
      '0 مصادر - {rules} - {apiRoutes}',
      'مصدر واحد - {rules} - {apiRoutes}',
      'مصدران - {rules} - {apiRoutes}',
      '3 مصادر - {rules} - {apiRoutes}',
      '11 مصدرًا - {rules} - {apiRoutes}',
      '100 مصدر - {rules} - {apiRoutes}',
    ],
  ],
  [
    'integrationsMapping.mappingModule.sourcesRulesApiRoutes2',
    ['1 source · {rules} · {apiRoutes}', '2 sources · {rules} · {apiRoutes}'],
    [
      '0 مصادر · {rules} · {apiRoutes}',
      'مصدر واحد · {rules} · {apiRoutes}',
      'مصدران · {rules} · {apiRoutes}',
      '3 مصادر · {rules} · {apiRoutes}',
      '11 مصدرًا · {rules} · {apiRoutes}',
      '100 مصدر · {rules} · {apiRoutes}',
    ],
  ],
  [
    'integrationsMapping.mappingModule.ruleCount',
    ['1 rule', '2 rules'],
    ['0 قواعد', 'قاعدة واحدة', 'قاعدتان', '3 قواعد', '11 قاعدةً', '100 قاعدة'],
  ],
  [
    'integrationsMapping.mappingModule.apiRouteCount',
    ['1 API route', '2 API routes'],
    ['0 مسارات API', 'مسار API واحد', 'مسارا API', '3 مسارات API', '11 مسار API', '100 مسار API'],
  ],
  [
    'integrationsMapping.mappingModule.fieldRules',
    ['1 field rule{value2}', '2 field rules{value2}'],
    [
      '0 قواعد حقول{value2}',
      'قاعدة حقل واحدة{value2}',
      'قاعدتا حقل{value2}',
      '3 قواعد حقول{value2}',
      '11 قاعدة حقل{value2}',
      '100 قاعدة حقل{value2}',
    ],
  ],
  [
    'integrationsMapping.mappingModule.rulesActive',
    ['{ok}/1 rule active', '{ok}/2 rules active'],
    [
      '{ok} نشطة من أصل 0 قواعد',
      '{ok} نشطة من أصل قاعدة واحدة',
      '{ok} نشطة من أصل قاعدتين',
      '{ok} نشطة من أصل 3 قواعد',
      '{ok} نشطة من أصل 11 قاعدةً',
      '{ok} نشطة من أصل 100 قاعدة',
    ],
  ],
  [
    'integrationsMapping.mappingModule.skippedMappingWhileUsage',
    [`Skipped 1 mapping${USAGE_EN}`, `Skipped 2 mappings${USAGE_EN}`],
    [
      `تم تخطي 0 تحويلات${USAGE_AR}`,
      `تم تخطي تحويل واحد${USAGE_AR}`,
      `تم تخطي تحويلين${USAGE_AR}`,
      `تم تخطي 3 تحويلات${USAGE_AR}`,
      `تم تخطي 11 تحويلًا${USAGE_AR}`,
      `تم تخطي 100 تحويل${USAGE_AR}`,
    ],
  ],
  [
    'integrationsMapping.mappingModule.skippedLiveUsedMapping',
    [`Skipped 1 live-used mapping${LIVE_EN}`, `Skipped 2 live-used mappings${LIVE_EN}`],
    [
      `تم تخطي 0 تحويلات مستخدمة${LIVE_AR}`,
      `تم تخطي تحويل واحد مستخدم${LIVE_AR}`,
      `تم تخطي تحويلين مستخدمين${LIVE_AR}`,
      `تم تخطي 3 تحويلات مستخدمة${LIVE_AR}`,
      `تم تخطي 11 تحويلًا مستخدمًا${LIVE_AR}`,
      `تم تخطي 100 تحويل مستخدم${LIVE_AR}`,
    ],
  ],
  [
    'integrationsMapping.mappingModule.disabledMappings',
    ['Disabled {ok}/1 mapping', 'Disabled {ok}/2 mappings'],
    [
      'تم تعطيل {ok} من أصل 0 تحويلات',
      'تم تعطيل {ok} من أصل تحويل واحد',
      'تم تعطيل {ok} من أصل تحويلين',
      'تم تعطيل {ok} من أصل 3 تحويلات',
      'تم تعطيل {ok} من أصل 11 تحويلًا',
      'تم تعطيل {ok} من أصل 100 تحويل',
    ],
  ],
  [
    'integrationsMapping.mappingModule.enabledMappings',
    ['Enabled {ok}/1 mapping', 'Enabled {ok}/2 mappings'],
    [
      'تم تفعيل {ok} من أصل 0 تحويلات',
      'تم تفعيل {ok} من أصل تحويل واحد',
      'تم تفعيل {ok} من أصل تحويلين',
      'تم تفعيل {ok} من أصل 3 تحويلات',
      'تم تفعيل {ok} من أصل 11 تحويلًا',
      'تم تفعيل {ok} من أصل 100 تحويل',
    ],
  ],
  [
    'integrationsMapping.mappingModule.exportedMappings',
    ['Exported 1 mapping', 'Exported 2 mappings'],
    [
      'تم تصدير 0 تحويلات',
      'تم تصدير تحويل واحد',
      'تم تصدير تحويلين',
      'تم تصدير 3 تحويلات',
      'تم تصدير 11 تحويلًا',
      'تم تصدير 100 تحويل',
    ],
  ],
  // integrations plugin studio
  [
    'integrationsPluginStudio.pluginStudioModule.inferredMappingField',
    ['Inferred · 1 mapping field', 'Inferred · 2 mapping fields'],
    [
      'تم الاستنتاج · 0 حقول تحويل',
      'تم الاستنتاج · حقل تحويل واحد',
      'تم الاستنتاج · حقلا تحويل',
      'تم الاستنتاج · 3 حقول تحويل',
      'تم الاستنتاج · 11 حقل تحويل',
      'تم الاستنتاج · 100 حقل تحويل',
    ],
  ],
  [
    'integrationsPluginStudio.pluginStudioModule.cannotSaveBlockingReview',
    ['Cannot save · 1 blocking review item', 'Cannot save · 2 blocking review items'],
    [
      'تعذّر الحفظ · 0 عناصر مراجعة مانعة',
      'تعذّر الحفظ · عنصر مراجعة مانع واحد',
      'تعذّر الحفظ · عنصرا مراجعة مانعان',
      'تعذّر الحفظ · 3 عناصر مراجعة مانعة',
      'تعذّر الحفظ · 11 عنصر مراجعة مانعًا',
      'تعذّر الحفظ · 100 عنصر مراجعة مانع',
    ],
  ],
  [
    'integrationsPluginStudio.pluginStudioModule.coercionCount',
    ['1 coercion', '2 coercions'],
    ['0 تحويلات أنواع', 'تحويل نوع واحد', 'تحويلا نوع', '3 تحويلات أنواع', '11 تحويل نوع', '100 تحويل نوع'],
  ],
  // integrations webhook tester
  [
    'integrationsWebhookTester.webhookTesterModule.stepCount',
    ['(1 step)', '(2 steps)'],
    ['(0 خطوات)', '(خطوة واحدة)', '(خطوتان)', '(3 خطوات)', '(11 خطوةً)', '(100 خطوة)'],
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
