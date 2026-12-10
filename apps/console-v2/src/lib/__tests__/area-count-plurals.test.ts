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
  // customers network
  [
    'clients.chip.senders',
    ['1 sender', '2 senders'],
    ['0 مرسلين', 'مرسل واحد', 'مرسلان', '3 مرسلين', '11 مرسلًا', '100 مرسل'],
  ],
  [
    'clients.chip.recipients',
    ['1 recipient', '2 recipients'],
    ['0 مستلمين', 'مستلم واحد', 'مستلمان', '3 مستلمين', '11 مستلمًا', '100 مستلم'],
  ],
  [
    'recipients.chip.shipments',
    ['1 shipment', '2 shipments'],
    ['0 شحنات', 'شحنة واحدة', 'شحنتان', '3 شحنات', '11 شحنةً', '100 شحنة'],
  ],
  [
    'branches.card.vehiclesRoutes',
    ['1 vehicle · {routes}', '2 vehicles · {routes}'],
    [
      '0 مركبات · {routes}',
      'مركبة واحدة · {routes}',
      'مركبتان · {routes}',
      '3 مركبات · {routes}',
      '11 مركبةً · {routes}',
      '100 مركبة · {routes}',
    ],
  ],
  [
    'branches.card.routeCount',
    ['1 route', '2 routes'],
    ['0 مسارات', 'مسار واحد', 'مساران', '3 مسارات', '11 مسارًا', '100 مسار'],
  ],
  [
    'branches.card.zones',
    ['1 zone', '2 zones'],
    ['0 مناطق', 'منطقة واحدة', 'منطقتان', '3 مناطق', '11 منطقةً', '100 منطقة'],
  ],
  [
    'branches.oos.marked',
    ['Marked 1 branch out-of-service.', 'Marked 2 branches out-of-service.'],
    [
      'تم إيقاف 0 فروع عن الخدمة.',
      'تم إيقاف فرع واحد عن الخدمة.',
      'تم إيقاف فرعين عن الخدمة.',
      'تم إيقاف 3 فروع عن الخدمة.',
      'تم إيقاف 11 فرعًا عن الخدمة.',
      'تم إيقاف 100 فرع عن الخدمة.',
    ],
  ],
  [
    'branches.profile.zonesServed',
    ['1 zone served', '2 zones served'],
    [
      '0 مناطق مخدومة',
      'منطقة واحدة مخدومة',
      'منطقتان مخدومتان',
      '3 مناطق مخدومة',
      '11 منطقةً مخدومةً',
      '100 منطقة مخدومة',
    ],
  ],
  [
    'branches.profile.staffOnRoster',
    ['1 staff member on roster', '2 staff on roster'],
    [
      '0 موظفين في القائمة',
      'موظف واحد في القائمة',
      'موظفان في القائمة',
      '3 موظفين في القائمة',
      '11 موظفًا في القائمة',
      '100 موظف في القائمة',
    ],
  ],
  [
    'partners.kpi.ofPartners',
    ['of 1 partner', 'of 2 partners'],
    [
      'من أصل 0 شركاء',
      'من أصل شريك واحد',
      'من أصل شريكين',
      'من أصل 3 شركاء',
      'من أصل 11 شريكًا',
      'من أصل 100 شريك',
    ],
  ],
  [
    'zones.count',
    ['1 zone', '2 zones'],
    ['0 مناطق', 'منطقة واحدة', 'منطقتان', '3 مناطق', '11 منطقةً', '100 منطقة'],
  ],
  [
    'zones.bulk.suspending',
    ['Suspending 1 active zone…', 'Suspending 2 active zones…'],
    [
      'جارٍ تعليق 0 مناطق نشطة…',
      'جارٍ تعليق منطقة نشطة واحدة…',
      'جارٍ تعليق منطقتين نشطتين…',
      'جارٍ تعليق 3 مناطق نشطة…',
      'جارٍ تعليق 11 منطقةً نشطةً…',
      'جارٍ تعليق 100 منطقة نشطة…',
    ],
  ],
  [
    'zones.bulk.suspended',
    ['Suspended 1 zone.', 'Suspended 2 zones.'],
    [
      'تم تعليق 0 مناطق.',
      'تم تعليق منطقة واحدة.',
      'تم تعليق منطقتين.',
      'تم تعليق 3 مناطق.',
      'تم تعليق 11 منطقةً.',
      'تم تعليق 100 منطقة.',
    ],
  ],
  [
    'zones.bulk.suspendedAlready',
    ['Suspended 1 zone ({already} already suspended).', 'Suspended 2 zones ({already} already suspended).'],
    [
      'تم تعليق 0 مناطق ({already} معلّقة مسبقًا).',
      'تم تعليق منطقة واحدة ({already} معلّقة مسبقًا).',
      'تم تعليق منطقتين ({already} معلّقة مسبقًا).',
      'تم تعليق 3 مناطق ({already} معلّقة مسبقًا).',
      'تم تعليق 11 منطقةً ({already} معلّقة مسبقًا).',
      'تم تعليق 100 منطقة ({already} معلّقة مسبقًا).',
    ],
  ],
  [
    'zones.bulk.restoring',
    ['Restoring 1 suspended zone...', 'Restoring 2 suspended zones...'],
    [
      'جارٍ استعادة 0 مناطق معلّقة...',
      'جارٍ استعادة منطقة معلّقة واحدة...',
      'جارٍ استعادة منطقتين معلّقتين...',
      'جارٍ استعادة 3 مناطق معلّقة...',
      'جارٍ استعادة 11 منطقةً معلّقةً...',
      'جارٍ استعادة 100 منطقة معلّقة...',
    ],
  ],
  [
    'zones.bulk.restored',
    ['Restored 1 zone.', 'Restored 2 zones.'],
    [
      'تمت استعادة 0 مناطق.',
      'تمت استعادة منطقة واحدة.',
      'تمت استعادة منطقتين.',
      'تمت استعادة 3 مناطق.',
      'تمت استعادة 11 منطقةً.',
      'تمت استعادة 100 منطقة.',
    ],
  ],
  [
    'zones.bulk.restoredAlready',
    ['Restored 1 zone ({already} already active).', 'Restored 2 zones ({already} already active).'],
    [
      'تمت استعادة 0 مناطق ({already} نشطة مسبقًا).',
      'تمت استعادة منطقة واحدة ({already} نشطة مسبقًا).',
      'تمت استعادة منطقتين ({already} نشطة مسبقًا).',
      'تمت استعادة 3 مناطق ({already} نشطة مسبقًا).',
      'تمت استعادة 11 منطقةً ({already} نشطة مسبقًا).',
      'تمت استعادة 100 منطقة ({already} نشطة مسبقًا).',
    ],
  ],
  [
    'zones.side.districtCount',
    ['1 district', '2 districts'],
    ['0 أحياء', 'حي واحد', 'حيّان', '3 أحياء', '11 حيًا', '100 حي'],
  ],
  [
    'zones.side.branchCount',
    ['1 branch serving', '2 branches serving'],
    [
      '0 فروع تخدمها',
      'فرع واحد يخدمها',
      'فرعان يخدمانها',
      '3 فروع تخدمها',
      '11 فرعًا تخدمها',
      '100 فرع تخدمها',
    ],
  ],
  [
    'zones.side.pendingCount',
    ['1 pending override request', '2 pending override requests'],
    [
      '0 طلبات تجاوز معلّقة',
      'طلب تجاوز معلّق واحد',
      'طلبا تجاوز معلّقان',
      '3 طلبات تجاوز معلّقة',
      '11 طلب تجاوز معلّقًا',
      '100 طلب تجاوز معلّق',
    ],
  ],
  [
    'zones.drawer.pendingCount',
    ['1 pending override', '2 pending overrides'],
    [
      '0 تجاوزات معلّقة',
      'تجاوز معلّق واحد',
      'تجاوزان معلّقان',
      '3 تجاوزات معلّقة',
      '11 تجاوزًا معلّقًا',
      '100 تجاوز معلّق',
    ],
  ],
  [
    'zones.create.createdToast',
    ['Created zone "{name}" with 1 district.', 'Created zone "{name}" with 2 districts.'],
    [
      'تم إنشاء المنطقة "{name}" مع 0 أحياء.',
      'تم إنشاء المنطقة "{name}" مع حي واحد.',
      'تم إنشاء المنطقة "{name}" مع حيّين.',
      'تم إنشاء المنطقة "{name}" مع 3 أحياء.',
      'تم إنشاء المنطقة "{name}" مع 11 حيًا.',
      'تم إنشاء المنطقة "{name}" مع 100 حي.',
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
  // fleet
  [
    'fleetDrivers.modal.suspend',
    ['Suspend 1 driver', 'Suspend 2 drivers'],
    [
      'إيقاف 0 سائقين',
      'إيقاف سائق واحد',
      'إيقاف سائقين',
      'إيقاف 3 سائقين',
      'إيقاف 11 سائقًا',
      'إيقاف 100 سائق',
    ],
  ],
  [
    'fleetVehicles.oos.titleMany',
    ['Mark 1 vehicle out-of-service', 'Mark 2 vehicles out-of-service'],
    [
      'تعيين 0 مركبات خارج الخدمة',
      'تعيين مركبة واحدة خارج الخدمة',
      'تعيين مركبتين خارج الخدمة',
      'تعيين 3 مركبات خارج الخدمة',
      'تعيين 11 مركبةً خارج الخدمة',
      'تعيين 100 مركبة خارج الخدمة',
    ],
  ],
  [
    'fleetVehicles.payload.moreHidden',
    ['1 more detail hidden', '2 more details hidden'],
    [
      '0 تفاصيل أخرى مخفية',
      'تفصيل واحد آخر مخفي',
      'تفصيلان آخران مخفيان',
      '3 تفاصيل أخرى مخفية',
      '11 تفصيلًا آخر مخفيًا',
      '100 تفصيل آخر مخفي',
    ],
  ],
  [
    'fleetApplications.toast.docsRequested',
    ['Additional documents requested - {name} - 1 doc', 'Additional documents requested - {name} - 2 docs'],
    [
      'طُلبت مستندات إضافية - {name} - 0 مستندات',
      'طُلبت مستندات إضافية - {name} - مستند واحد',
      'طُلبت مستندات إضافية - {name} - مستندان',
      'طُلبت مستندات إضافية - {name} - 3 مستندات',
      'طُلبت مستندات إضافية - {name} - 11 مستندًا',
      'طُلبت مستندات إضافية - {name} - 100 مستند',
    ],
  ],
  // operate queues
  [
    'exceptions.toast.bulkApplied',
    ['Bulk resolution applied - 1 exception', 'Bulk resolution applied - 2 exceptions'],
    [
      'طُبّقت المعالجة الجماعية - 0 استثناءات',
      'طُبّقت المعالجة الجماعية - استثناء واحد',
      'طُبّقت المعالجة الجماعية - استثناءان',
      'طُبّقت المعالجة الجماعية - 3 استثناءات',
      'طُبّقت المعالجة الجماعية - 11 استثناءً',
      'طُبّقت المعالجة الجماعية - 100 استثناء',
    ],
  ],
  [
    'exceptions.toast.escalatedMany',
    ['Escalated 1 task', 'Escalated 2 tasks'],
    ['صُعّدت 0 مهام', 'صُعّدت مهمة واحدة', 'صُعّدت مهمتان', 'صُعّدت 3 مهام', 'صُعّدت 11 مهمةً', 'صُعّدت 100 مهمة'],
  ],
  [
    'exceptions.readback.queueUpdated',
    ['1 task; selected exception updated ({status})', '2 tasks; selected exception updated ({status})'],
    [
      '0 مهام؛ حُدّث الاستثناء المحدد ({status})',
      'مهمة واحدة؛ حُدّث الاستثناء المحدد ({status})',
      'مهمتان؛ حُدّث الاستثناء المحدد ({status})',
      '3 مهام؛ حُدّث الاستثناء المحدد ({status})',
      '11 مهمةً؛ حُدّث الاستثناء المحدد ({status})',
      '100 مهمة؛ حُدّث الاستثناء المحدد ({status})',
    ],
  ],
  [
    'exceptions.readback.queueAwaiting',
    ['1 task; selected exception awaiting refresh', '2 tasks; selected exception awaiting refresh'],
    [
      '0 مهام؛ الاستثناء المحدد بانتظار التحديث',
      'مهمة واحدة؛ الاستثناء المحدد بانتظار التحديث',
      'مهمتان؛ الاستثناء المحدد بانتظار التحديث',
      '3 مهام؛ الاستثناء المحدد بانتظار التحديث',
      '11 مهمةً؛ الاستثناء المحدد بانتظار التحديث',
      '100 مهمة؛ الاستثناء المحدد بانتظار التحديث',
    ],
  ],
  [
    'pickups.requests.addToWaveTitle',
    ['Add 1 request to wave', 'Add 2 requests to wave'],
    [
      'إضافة 0 طلبات إلى موجة',
      'إضافة طلب واحد إلى موجة',
      'إضافة طلبين إلى موجة',
      'إضافة 3 طلبات إلى موجة',
      'إضافة 11 طلبًا إلى موجة',
      'إضافة 100 طلب إلى موجة',
    ],
  ],
  [
    'pickups.addToWave.requestCount',
    ['· 1 request', '· 2 requests'],
    ['· 0 طلبات', '· طلب واحد', '· طلبان', '· 3 طلبات', '· 11 طلبًا', '· 100 طلب'],
  ],
  [
    'pickups.addToWave.waveCounts',
    ['· 1 req · {packages}', '· 2 req · {packages}'],
    [
      '· 0 طلبات · {packages}',
      '· طلب واحد · {packages}',
      '· طلبان · {packages}',
      '· 3 طلبات · {packages}',
      '· 11 طلبًا · {packages}',
      '· 100 طلب · {packages}',
    ],
  ],
  [
    'pickups.addToWave.packageCount',
    ['1 pkg', '2 pkgs'],
    ['0 طرود', 'طرد واحد', 'طردان', '3 طرود', '11 طردًا', '100 طرد'],
  ],
  [
    'pickups.waves.assignTitleBulk',
    ['Assign driver · 1 wave', 'Assign driver · 2 waves'],
    [
      'إسناد سائق · 0 موجات',
      'إسناد سائق · موجة واحدة',
      'إسناد سائق · موجتان',
      'إسناد سائق · 3 موجات',
      'إسناد سائق · 11 موجةً',
      'إسناد سائق · 100 موجة',
    ],
  ],
  [
    'pickups.waves.count',
    ['1 wave', '2 waves'],
    ['0 موجات', 'موجة واحدة', 'موجتان', '3 موجات', '11 موجةً', '100 موجة'],
  ],
  [
    'pickups.toast.waveCreatedCount',
    ['Pickup wave created - 1 request', 'Pickup wave created - 2 requests'],
    [
      'أُنشئت موجة الاستلام - 0 طلبات',
      'أُنشئت موجة الاستلام - طلب واحد',
      'أُنشئت موجة الاستلام - طلبان',
      'أُنشئت موجة الاستلام - 3 طلبات',
      'أُنشئت موجة الاستلام - 11 طلبًا',
      'أُنشئت موجة الاستلام - 100 طلب',
    ],
  ],
  [
    'pickups.toast.waveReusedCount',
    ['Pickup wave reused - 1 request', 'Pickup wave reused - 2 requests'],
    [
      'أُعيد استخدام موجة الاستلام - 0 طلبات',
      'أُعيد استخدام موجة الاستلام - طلب واحد',
      'أُعيد استخدام موجة الاستلام - طلبان',
      'أُعيد استخدام موجة الاستلام - 3 طلبات',
      'أُعيد استخدام موجة الاستلام - 11 طلبًا',
      'أُعيد استخدام موجة الاستلام - 100 طلب',
    ],
  ],
  [
    'pickups.toast.retryQueued',
    ['Pickup retry waves queued - 1 retry', 'Pickup retry waves queued - 2 retries'],
    [
      'أُدرجت موجات إعادة محاولة الاستلام - 0 محاولات',
      'أُدرجت موجات إعادة محاولة الاستلام - محاولة واحدة',
      'أُدرجت موجات إعادة محاولة الاستلام - محاولتان',
      'أُدرجت موجات إعادة محاولة الاستلام - 3 محاولات',
      'أُدرجت موجات إعادة محاولة الاستلام - 11 محاولةً',
      'أُدرجت موجات إعادة محاولة الاستلام - 100 محاولة',
    ],
  ],
  [
    'amendCancel.toast.previewed',
    ['Previewed 1 request', 'Previewed 2 requests'],
    [
      'تمت معاينة 0 طلبات',
      'تمت معاينة طلب واحد',
      'تمت معاينة طلبين',
      'تمت معاينة 3 طلبات',
      'تمت معاينة 11 طلبًا',
      'تمت معاينة 100 طلب',
    ],
  ],
  [
    'amendCancel.toast.startedRuns',
    ['Started 1 workflow run', 'Started 2 workflow runs'],
    [
      'تم بدء 0 تشغيلات لسير العمل',
      'تم بدء تشغيل واحد لسير العمل',
      'تم بدء تشغيلين لسير العمل',
      'تم بدء 3 تشغيلات لسير العمل',
      'تم بدء 11 تشغيلًا لسير العمل',
      'تم بدء 100 تشغيل لسير العمل',
    ],
  ],
  [
    'returnedToBranch.bulk.previewPassed',
    ['Bulk re-attempt preview passed - 1 shipment', 'Bulk re-attempt preview passed - 2 shipments'],
    [
      'نجحت معاينة إعادة المحاولة الجماعية - 0 شحنات',
      'نجحت معاينة إعادة المحاولة الجماعية - شحنة واحدة',
      'نجحت معاينة إعادة المحاولة الجماعية - شحنتان',
      'نجحت معاينة إعادة المحاولة الجماعية - 3 شحنات',
      'نجحت معاينة إعادة المحاولة الجماعية - 11 شحنةً',
      'نجحت معاينة إعادة المحاولة الجماعية - 100 شحنة',
    ],
  ],
  [
    'returnedToBranch.bulk.queued',
    ['Bulk re-attempts queued - 1 shipment', 'Bulk re-attempts queued - 2 shipments'],
    [
      'جُدولت إعادات المحاولة الجماعية - 0 شحنات',
      'جُدولت إعادات المحاولة الجماعية - شحنة واحدة',
      'جُدولت إعادات المحاولة الجماعية - شحنتان',
      'جُدولت إعادات المحاولة الجماعية - 3 شحنات',
      'جُدولت إعادات المحاولة الجماعية - 11 شحنةً',
      'جُدولت إعادات المحاولة الجماعية - 100 شحنة',
    ],
  ],
  [
    'returnedToBranch.readback.queueUpdated',
    ['1 shipment; selected shipment updated ({at})', '2 shipments; selected shipment updated ({at})'],
    [
      '0 شحنات؛ حُدّثت الشحنة المحددة ({at})',
      'شحنة واحدة؛ حُدّثت الشحنة المحددة ({at})',
      'شحنتان؛ حُدّثت الشحنة المحددة ({at})',
      '3 شحنات؛ حُدّثت الشحنة المحددة ({at})',
      '11 شحنةً؛ حُدّثت الشحنة المحددة ({at})',
      '100 شحنة؛ حُدّثت الشحنة المحددة ({at})',
    ],
  ],
  [
    'returnedToBranch.readback.queueAwaiting',
    ['1 shipment; selected shipment awaiting refresh', '2 shipments; selected shipment awaiting refresh'],
    [
      '0 شحنات؛ الشحنة المحددة بانتظار التحديث',
      'شحنة واحدة؛ الشحنة المحددة بانتظار التحديث',
      'شحنتان؛ الشحنة المحددة بانتظار التحديث',
      '3 شحنات؛ الشحنة المحددة بانتظار التحديث',
      '11 شحنةً؛ الشحنة المحددة بانتظار التحديث',
      '100 شحنة؛ الشحنة المحددة بانتظار التحديث',
    ],
  ],
  [
    'baskets.policy.customSelectors',
    ['1 custom route selector configured.', '2 custom route selectors configured.'],
    [
      'تم ضبط 0 محددات مخصصة للمسارات.',
      'تم ضبط محدد مخصص واحد للمسارات.',
      'تم ضبط محددين مخصصين للمسارات.',
      'تم ضبط 3 محددات مخصصة للمسارات.',
      'تم ضبط 11 محددًا مخصصًا للمسارات.',
      'تم ضبط 100 محدد مخصص للمسارات.',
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
