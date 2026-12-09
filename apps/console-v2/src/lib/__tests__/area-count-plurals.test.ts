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

const ROWS: readonly Row[] = [
  // dispatch
  [
    'dispatch.pod.artifactCount',
    ['1 proof artifact', '2 proof artifacts'],
    ['0 ملفات إثبات', 'ملف إثبات واحد', 'ملفا إثبات', '3 ملفات إثبات', '11 ملف إثبات', '100 ملف إثبات'],
  ],
  [
    'dispatch.scanner.basketActive',
    ['{type} · 1 active run shipment', '{type} · 2 active run shipments'],
    [
      '{type} · 0 شحنات في الرحلة النشطة',
      '{type} · شحنة واحدة في الرحلة النشطة',
      '{type} · شحنتان في الرحلة النشطة',
      '{type} · 3 شحنات في الرحلة النشطة',
      '{type} · 11 شحنةً في الرحلة النشطة',
      '{type} · 100 شحنة في الرحلة النشطة',
    ],
  ],
  [
    'dispatch.scanner.routeActive',
    ['1 active stop · {driver}', '2 active stops · {driver}'],
    [
      '0 محطات نشطة · {driver}',
      'محطة نشطة واحدة · {driver}',
      'محطتان نشطتان · {driver}',
      '3 محطات نشطة · {driver}',
      '11 محطةً نشطةً · {driver}',
      '100 محطة نشطة · {driver}',
    ],
  ],
  [
    'dispatch.toast.reassignedMany',
    ['Reassigned · 1 stop', 'Reassigned · 2 stops'],
    [
      'تمت إعادة الإسناد · 0 محطات',
      'تمت إعادة الإسناد · محطة واحدة',
      'تمت إعادة الإسناد · محطتان',
      'تمت إعادة الإسناد · 3 محطات',
      'تمت إعادة الإسناد · 11 محطةً',
      'تمت إعادة الإسناد · 100 محطة',
    ],
  ],
  [
    'dispatch.toast.artifactsRequired',
    ['POD policy requires 1 proof artifact', 'POD policy requires 2 proof artifacts'],
    [
      'سياسة إثبات التسليم تتطلب 0 ملفات إثبات',
      'سياسة إثبات التسليم تتطلب ملف إثبات واحدًا',
      'سياسة إثبات التسليم تتطلب ملفي إثبات',
      'سياسة إثبات التسليم تتطلب 3 ملفات إثبات',
      'سياسة إثبات التسليم تتطلب 11 ملف إثبات',
      'سياسة إثبات التسليم تتطلب 100 ملف إثبات',
    ],
  ],
  [
    'dispatch.runs.stopCount',
    ['1 stop', '2 stops'],
    ['0 محطات', 'محطة واحدة', 'محطتان', '3 محطات', '11 محطةً', '100 محطة'],
  ],
  [
    'dispatch.runs.pickerSub',
    ['{vehicle} · 1 stop', '{vehicle} · 2 stops'],
    [
      '{vehicle} · 0 محطات',
      '{vehicle} · محطة واحدة',
      '{vehicle} · محطتان',
      '{vehicle} · 3 محطات',
      '{vehicle} · 11 محطةً',
      '{vehicle} · 100 محطة',
    ],
  ],
  [
    'dispatch.stops.restricted',
    [
      '1 stop is listed for this run; stop details are restricted for this route context.',
      '2 stops are listed for this run; stop details are restricted for this route context.',
    ],
    [
      '0 محطات مدرجة لهذه الرحلة؛ تفاصيل المحطات مقيدة في سياق هذا المسار.',
      'محطة واحدة مدرجة لهذه الرحلة؛ تفاصيل المحطات مقيدة في سياق هذا المسار.',
      'محطتان مدرجتان لهذه الرحلة؛ تفاصيل المحطات مقيدة في سياق هذا المسار.',
      '3 محطات مدرجة لهذه الرحلة؛ تفاصيل المحطات مقيدة في سياق هذا المسار.',
      '11 محطةً مدرجةً لهذه الرحلة؛ تفاصيل المحطات مقيدة في سياق هذا المسار.',
      '100 محطة مدرجة لهذه الرحلة؛ تفاصيل المحطات مقيدة في سياق هذا المسار.',
    ],
  ],
  [
    'dispatch.phone.kpiPeek',
    ['1 run · {stops}', '2 runs · {stops}'],
    [
      '0 رحلات · {stops}',
      'رحلة واحدة · {stops}',
      'رحلتان · {stops}',
      '3 رحلات · {stops}',
      '11 رحلةً · {stops}',
      '100 رحلة · {stops}',
    ],
  ],
  [
    'routePlans.toast.frozenDash',
    ['Frozen - {plan} - 1 fail', 'Frozen - {plan} - 2 fails'],
    [
      'تم التجميد - {plan} - 0 إخفاقات',
      'تم التجميد - {plan} - إخفاق واحد',
      'تم التجميد - {plan} - إخفاقان',
      'تم التجميد - {plan} - 3 إخفاقات',
      'تم التجميد - {plan} - 11 إخفاقًا',
      'تم التجميد - {plan} - 100 إخفاق',
    ],
  ],
  [
    'routePlans.toast.appliedDash',
    ['Applied - 1 run', 'Applied - 2 runs'],
    [
      'تم التطبيق - 0 رحلات',
      'تم التطبيق - رحلة واحدة',
      'تم التطبيق - رحلتان',
      'تم التطبيق - 3 رحلات',
      'تم التطبيق - 11 رحلةً',
      'تم التطبيق - 100 رحلة',
    ],
  ],
  [
    'routePlans.toast.frozenDot',
    ['Frozen · {plan} · 1 fail', 'Frozen · {plan} · 2 fails'],
    [
      'تم التجميد · {plan} · 0 إخفاقات',
      'تم التجميد · {plan} · إخفاق واحد',
      'تم التجميد · {plan} · إخفاقان',
      'تم التجميد · {plan} · 3 إخفاقات',
      'تم التجميد · {plan} · 11 إخفاقًا',
      'تم التجميد · {plan} · 100 إخفاق',
    ],
  ],
  [
    'routePlans.toast.appliedDot',
    ['Applied · 1 run', 'Applied · 2 runs'],
    [
      'تم التطبيق · 0 رحلات',
      'تم التطبيق · رحلة واحدة',
      'تم التطبيق · رحلتان',
      'تم التطبيق · 3 رحلات',
      'تم التطبيق · 11 رحلةً',
      'تم التطبيق · 100 رحلة',
    ],
  ],
  [
    'routePlans.toast.rebalanced',
    ['Rebalanced · 1 move applied', 'Rebalanced · 2 moves applied'],
    [
      'تمت إعادة التوزيع · طُبّقت 0 عمليات نقل',
      'تمت إعادة التوزيع · طُبّقت عملية نقل واحدة',
      'تمت إعادة التوزيع · طُبّقت عمليتا نقل',
      'تمت إعادة التوزيع · طُبّقت 3 عمليات نقل',
      'تمت إعادة التوزيع · طُبّقت 11 عملية نقل',
      'تمت إعادة التوزيع · طُبّقت 100 عملية نقل',
    ],
  ],
  [
    'routePlans.bulk.complete',
    ['{label} · 1 plan', '{label} · 2 plans'],
    [
      '{label} · 0 خطط',
      '{label} · خطة واحدة',
      '{label} · خطتان',
      '{label} · 3 خطط',
      '{label} · 11 خطةً',
      '{label} · 100 خطة',
    ],
  ],
  [
    'routePlans.rebalance.planSub',
    ['{status} · {stops} · 1 run', '{status} · {stops} · 2 runs'],
    [
      '{status} · {stops} · 0 رحلات',
      '{status} · {stops} · رحلة واحدة',
      '{status} · {stops} · رحلتان',
      '{status} · {stops} · 3 رحلات',
      '{status} · {stops} · 11 رحلةً',
      '{status} · {stops} · 100 رحلة',
    ],
  ],
  [
    'routePlans.rebalance.submit',
    ['Rebalance · 1 stop', 'Rebalance · 2 stops'],
    [
      'إعادة التوزيع · 0 محطات',
      'إعادة التوزيع · محطة واحدة',
      'إعادة التوزيع · محطتان',
      'إعادة التوزيع · 3 محطات',
      'إعادة التوزيع · 11 محطةً',
      'إعادة التوزيع · 100 محطة',
    ],
  ],
  [
    'routePlans.plansCount',
    ['1 plan', '2 plans'],
    ['0 خطط', 'خطة واحدة', 'خطتان', '3 خطط', '11 خطةً', '100 خطة'],
  ],
  [
    'routePlans.validate.warningCount',
    ['1 WARNING', '2 WARNINGS'],
    ['0 تحذيرات', 'تحذير واحد', 'تحذيران', '3 تحذيرات', '11 تحذيرًا', '100 تحذير'],
  ],
  [
    'routePlans.validate.runAll',
    ['Run validation · 1 plan', 'Run validation · 2 plans'],
    [
      'تشغيل التحقق · 0 خطط',
      'تشغيل التحقق · خطة واحدة',
      'تشغيل التحقق · خطتان',
      'تشغيل التحقق · 3 خطط',
      'تشغيل التحقق · 11 خطةً',
      'تشغيل التحقق · 100 خطة',
    ],
  ],
  [
    'routePlans.validate.total',
    ['Total fails across 1 plan: {total}', 'Total fails across 2 plans: {total}'],
    [
      'إجمالي الإخفاقات في 0 خطط: {total}',
      'إجمالي الإخفاقات في خطة واحدة: {total}',
      'إجمالي الإخفاقات في خطتين: {total}',
      'إجمالي الإخفاقات في 3 خطط: {total}',
      'إجمالي الإخفاقات في 11 خطةً: {total}',
      'إجمالي الإخفاقات في 100 خطة: {total}',
    ],
  ],
  [
    'routePlans.validate.fails',
    ['1 fail', '2 fails'],
    ['0 إخفاقات', 'إخفاق واحد', 'إخفاقان', '3 إخفاقات', '11 إخفاقًا', '100 إخفاق'],
  ],
  [
    'trackingMap.legend',
    [
      'Clustering: {grid}px grid, 1 shipment minimum. Click a cluster to zoom.',
      'Clustering: {grid}px grid, 2 shipments minimum. Click a cluster to zoom.',
    ],
    [
      'التجميع: شبكة {grid} بكسل، والحد الأدنى 0 شحنات. انقر على مجموعة للتكبير.',
      'التجميع: شبكة {grid} بكسل، والحد الأدنى شحنة واحدة. انقر على مجموعة للتكبير.',
      'التجميع: شبكة {grid} بكسل، والحد الأدنى شحنتان. انقر على مجموعة للتكبير.',
      'التجميع: شبكة {grid} بكسل، والحد الأدنى 3 شحنات. انقر على مجموعة للتكبير.',
      'التجميع: شبكة {grid} بكسل، والحد الأدنى 11 شحنةً. انقر على مجموعة للتكبير.',
      'التجميع: شبكة {grid} بكسل، والحد الأدنى 100 شحنة. انقر على مجموعة للتكبير.',
    ],
  ],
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
