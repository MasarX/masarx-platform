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
const SLA_DUE = ' موعد مستوى الخدمة';
const MATCHES = 'يطابق {overallPass} من أصل ';
const INSPECTED = 'وُضعت علامة الفحص على ';
const REPLAY = 'أُضيفت إعادة التشغيل إلى قائمة الانتظار · ';
const GRANTED = 'مُنحت {grantedCount} من أصل ';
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
  [
    'customers.msg.shipmentsChip',
    ['{active} active · 1 total shipment', '{active} active · 2 total shipments'],
    [
      '{active} نشطة · 0 شحنات إجمالًا',
      '{active} نشطة · شحنة واحدة إجمالًا',
      '{active} نشطة · شحنتان إجمالًا',
      '{active} نشطة · 3 شحنات إجمالًا',
      '{active} نشطة · 11 شحنةً إجمالًا',
      '{active} نشطة · 100 شحنة إجمالًا',
    ],
  ],
  [
    'branches.card.stops',
    ['{used} / 1 stop', '{used} / 2 stops'],
    [
      '{used} من أصل 0 محطات',
      '{used} من أصل محطة واحدة',
      '{used} من أصل محطتين',
      '{used} من أصل 3 محطات',
      '{used} من أصل 11 محطةً',
      '{used} من أصل 100 محطة',
    ],
  ],
  // dashboard
  [
    'dashboard.menu.widgetCount',
    ['1 widget', '2 widgets'],
    ['0 عناصر', 'عنصر واحد', 'عنصران', '3 عناصر', '11 عنصرًا', '100 عنصر'],
  ],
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
    'trackingMap.shipmentCount',
    ['1 shipment', '2 shipments'],
    ['0 شحنات', 'شحنة واحدة', 'شحنتان', '3 شحنات', '11 شحنةً', '100 شحنة'],
  ],
  [
    'trackingMap.legend',
    [
      'Pins within {grid}px show as one circle. Click it to zoom in.',
      'Groups of 2 or more pins within {grid}px show as one circle. Click it to zoom in.',
    ],
    [
      'كل 0 دبابيس أو أكثر ضمن {grid} بكسل تظهر كدائرة واحدة. انقر عليها للتكبير.',
      'الدبابيس المتقاربة ضمن {grid} بكسل تظهر كدائرة واحدة. انقر عليها للتكبير.',
      'كل دبوسين أو أكثر ضمن {grid} بكسل يظهران كدائرة واحدة. انقر عليها للتكبير.',
      'كل 3 دبابيس أو أكثر ضمن {grid} بكسل تظهر كدائرة واحدة. انقر عليها للتكبير.',
      'كل 11 دبوسًا أو أكثر ضمن {grid} بكسل تظهر كدائرة واحدة. انقر عليها للتكبير.',
      'كل 100 دبوس أو أكثر ضمن {grid} بكسل تظهر كدائرة واحدة. انقر عليها للتكبير.',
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
  [
    'fleetVehicles.oos.doneMany',
    ['Out-of-service update complete - {ok}/1 vehicle', 'Out-of-service update complete - {ok}/2 vehicles'],
    [
      'اكتمل تحديث الإخراج من الخدمة - {ok} من أصل 0 مركبات',
      'اكتمل تحديث الإخراج من الخدمة - {ok} من أصل مركبة واحدة',
      'اكتمل تحديث الإخراج من الخدمة - {ok} من أصل مركبتين',
      'اكتمل تحديث الإخراج من الخدمة - {ok} من أصل 3 مركبات',
      'اكتمل تحديث الإخراج من الخدمة - {ok} من أصل 11 مركبةً',
      'اكتمل تحديث الإخراج من الخدمة - {ok} من أصل 100 مركبة',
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
  [
    'integrationsIntake.provenanceDrawerBody.rules',
    ['1 rule', '2 rules'],
    ['0 قواعد', 'قاعدة واحدة', 'قاعدتان', '3 قواعد', '11 قاعدةً', '100 قاعدة'],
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
    'integrationsMapping.mappingModule.sourceCount',
    ['1 source', '2 sources'],
    ['0 مصادر', 'مصدر واحد', 'مصدران', '3 مصادر', '11 مصدرًا', '100 مصدر'],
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
  [
    'integrationsWebhookTester.webhookTesterModule.attempts',
    ['1 attempt', '2 attempts'],
    ['0 محاولات', 'محاولة واحدة', 'محاولتان', '3 محاولات', '11 محاولةً', '100 محاولة'],
  ],
  // marketplace geocoding
  [
    'marketplace.kpi.acrossParticipants',
    ['across 1 participant', 'across 2 participants'],
    ['عبر 0 مشاركين', 'عبر مشارك واحد', 'عبر مشاركَين', 'عبر 3 مشاركين', 'عبر 11 مشاركًا', 'عبر 100 مشارك'],
  ],
  [
    'geocoding.map.plotted',
    ['1 plotted coordinate', '2 plotted coordinates'],
    [
      '0 إحداثيات معروضة',
      'إحداثية معروضة واحدة',
      'إحداثيتان معروضتان',
      '3 إحداثيات معروضة',
      '11 إحداثيةً معروضةً',
      '100 إحداثية معروضة',
    ],
  ],
  [
    'geocoding.map.missing',
    [' · 1 missing coordinate', ' · 2 missing coordinates'],
    [
      ' · 0 إحداثيات مفقودة',
      ' · إحداثية مفقودة واحدة',
      ' · إحداثيتان مفقودتان',
      ' · 3 إحداثيات مفقودة',
      ' · 11 إحداثيةً مفقودةً',
      ' · 100 إحداثية مفقودة',
    ],
  ],
  [
    'geocoding.variants.providers',
    ['1 provider', '2 providers'],
    ['0 مزوّدين', 'مزوّد واحد', 'مزوّدان', '3 مزوّدين', '11 مزوّدًا', '100 مزوّد'],
  ],
  [
    'geocoding.valueBlock.saved',
    ['1 saved policy setting', '2 saved policy settings'],
    [
      '0 إعدادات محفوظة للسياسة',
      'إعداد محفوظ واحد للسياسة',
      'إعدادان محفوظان للسياسة',
      '3 إعدادات محفوظة للسياسة',
      '11 إعدادًا محفوظًا للسياسة',
      '100 إعداد محفوظ للسياسة',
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
      `${MATCHES}0 مشغّلات حديثة`,
      `${MATCHES}مشغّل حديث واحد`,
      `${MATCHES}مشغّلين حديثين`,
      `${MATCHES}3 مشغّلات حديثة`,
      `${MATCHES}11 مشغّلًا حديثًا`,
      `${MATCHES}100 مشغّل حديث`,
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
      `ستُشغَّل 0 عمليات سير عمل${RECONCILE_AR}`,
      `ستُشغَّل عملية سير عمل واحدة${RECONCILE_AR}`,
      `ستُشغَّل عمليتا سير عمل${RECONCILE_AR}`,
      `ستُشغَّل 3 عمليات سير عمل${RECONCILE_AR}`,
      `ستُشغَّل 11 عملية سير عمل${RECONCILE_AR}`,
      `ستُشغَّل 100 عملية سير عمل${RECONCILE_AR}`,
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
  // catalog lookups
  [
    'catalogLookups.lookupsModule.valueCount',
    ['1 value', '2 values'],
    ['0 قيم', 'قيمة واحدة', 'قيمتان', '3 قيم', '11 قيمةً', '100 قيمة'],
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
  // shell
  [
    'shell.status.runs',
    ['1 run', '2 runs'],
    ['0 تشغيلات', 'تشغيل واحد', 'تشغيلان', '3 تشغيلات', '11 تشغيلًا', '100 تشغيل'],
  ],
  [
    'shell.ladder.policyFields',
    ['1 policy field', '2 policy fields'],
    [
      '0 حقول للسياسة',
      'حقل واحد للسياسة',
      'حقلان للسياسة',
      '3 حقول للسياسة',
      '11 حقلًا للسياسة',
      '100 حقل للسياسة',
    ],
  ],
  [
    'shell.table.exported',
    ['Exported 1 row', 'Exported 2 rows'],
    [
      'تم تصدير 0 صفوف',
      'تم تصدير صف واحد',
      'تم تصدير صفين',
      'تم تصدير 3 صفوف',
      'تم تصدير 11 صفًا',
      'تم تصدير 100 صف',
    ],
  ],
  [
    'shell.table.referencesCopied',
    ['Copied 1 record reference', 'Copied 2 record references'],
    [
      'تم نسخ 0 مراجع للسجلات',
      'تم نسخ مرجع واحد للسجلات',
      'تم نسخ مرجعين للسجلات',
      'تم نسخ 3 مراجع للسجلات',
      'تم نسخ 11 مرجعًا للسجلات',
      'تم نسخ 100 مرجع للسجلات',
    ],
  ],
  [
    'shell.table.filters',
    ['1 filter', '2 filters'],
    ['0 عوامل تصفية', 'عامل تصفية واحد', 'عاملا تصفية', '3 عوامل تصفية', '11 عامل تصفية', '100 عامل تصفية'],
  ],
  // shipments
  [
    'shipments.evidence.artifactsLinked',
    ['1 artifact linked', '2 artifacts linked'],
    [
      '0 ملفات مرتبطة',
      'ملف مرتبط واحد',
      'ملفان مرتبطان',
      '3 ملفات مرتبطة',
      '11 ملفًا مرتبطًا',
      '100 ملف مرتبط',
    ],
  ],
  [
    'shipments.page.bulkPrintQueued',
    ['Print queued for 1 shipment', 'Print queued for 2 shipments'],
    [
      'أُضيفت طباعة 0 شحنات إلى قائمة الانتظار',
      'أُضيفت طباعة شحنة واحدة إلى قائمة الانتظار',
      'أُضيفت طباعة شحنتين إلى قائمة الانتظار',
      'أُضيفت طباعة 3 شحنات إلى قائمة الانتظار',
      'أُضيفت طباعة 11 شحنةً إلى قائمة الانتظار',
      'أُضيفت طباعة 100 شحنة إلى قائمة الانتظار',
    ],
  ],
  [
    'shipments.page.bulkCancelPreviewReadyCount',
    ['Bulk cancel preview ready - 1 row', 'Bulk cancel preview ready - 2 rows'],
    [
      'معاينة الإلغاء الجماعي جاهزة - 0 صفوف',
      'معاينة الإلغاء الجماعي جاهزة - صف واحد',
      'معاينة الإلغاء الجماعي جاهزة - صفان',
      'معاينة الإلغاء الجماعي جاهزة - 3 صفوف',
      'معاينة الإلغاء الجماعي جاهزة - 11 صفًا',
      'معاينة الإلغاء الجماعي جاهزة - 100 صف',
    ],
  ],
  [
    'shipments.page.bulkCancelAppliedToCount',
    ['Bulk cancel applied to 1 row', 'Bulk cancel applied to 2 rows'],
    [
      'طُبّق الإلغاء الجماعي على 0 صفوف',
      'طُبّق الإلغاء الجماعي على صف واحد',
      'طُبّق الإلغاء الجماعي على صفين',
      'طُبّق الإلغاء الجماعي على 3 صفوف',
      'طُبّق الإلغاء الجماعي على 11 صفًا',
      'طُبّق الإلغاء الجماعي على 100 صف',
    ],
  ],
  [
    'shipments.page.resortedCountShipments',
    ['Resorted 1 shipment', 'Resorted 2 shipments'],
    [
      'أُعيد فرز 0 شحنات',
      'أُعيد فرز شحنة واحدة',
      'أُعيد فرز شحنتين',
      'أُعيد فرز 3 شحنات',
      'أُعيد فرز 11 شحنةً',
      'أُعيد فرز 100 شحنة',
    ],
  ],
  [
    'shipments.page.queuedLabelReprintsQueuedSkipped',
    [
      '1 label reprint queued · {skipped} skipped without an active label',
      '2 label reprints queued · {skipped} skipped without an active label',
    ],
    [
      'أُضيفت إعادة طباعة 0 ملصقات إلى قائمة الانتظار · المتخطاة لعدم وجود ملصق نشط: {skipped}',
      'أُضيفت إعادة طباعة ملصق واحد إلى قائمة الانتظار · المتخطاة لعدم وجود ملصق نشط: {skipped}',
      'أُضيفت إعادة طباعة ملصقين إلى قائمة الانتظار · المتخطاة لعدم وجود ملصق نشط: {skipped}',
      'أُضيفت إعادة طباعة 3 ملصقات إلى قائمة الانتظار · المتخطاة لعدم وجود ملصق نشط: {skipped}',
      'أُضيفت إعادة طباعة 11 ملصقًا إلى قائمة الانتظار · المتخطاة لعدم وجود ملصق نشط: {skipped}',
      'أُضيفت إعادة طباعة 100 ملصق إلى قائمة الانتظار · المتخطاة لعدم وجود ملصق نشط: {skipped}',
    ],
  ],
  [
    'shipments.page.queuedLabelReprintsQueued',
    ['1 label reprint queued', '2 label reprints queued'],
    [
      'أُضيفت إعادة طباعة 0 ملصقات إلى قائمة الانتظار',
      'أُضيفت إعادة طباعة ملصق واحد إلى قائمة الانتظار',
      'أُضيفت إعادة طباعة ملصقين إلى قائمة الانتظار',
      'أُضيفت إعادة طباعة 3 ملصقات إلى قائمة الانتظار',
      'أُضيفت إعادة طباعة 11 ملصقًا إلى قائمة الانتظار',
      'أُضيفت إعادة طباعة 100 ملصق إلى قائمة الانتظار',
    ],
  ],
  [
    'shipments.reschedule.remainingSpots',
    ['1 spot', '2 spots'],
    ['0 أماكن', 'مكان واحد', 'مكانان', '3 أماكن', '11 مكانًا', '100 مكان'],
  ],
  // support cases
  [
    'supportCases.supportCasesModule.assignedLengthSupportCases',
    ['Assigned 1 support case to {assignee}', 'Assigned 2 support cases to {assignee}'],
    [
      'أُسند 0 طلبات دعم إلى {assignee}',
      'أُسند طلب دعم واحد إلى {assignee}',
      'أُسند طلبا دعم إلى {assignee}',
      'أُسند 3 طلبات دعم إلى {assignee}',
      'أُسند 11 طلب دعم إلى {assignee}',
      'أُسند 100 طلب دعم إلى {assignee}',
    ],
  ],
  [
    'supportCases.supportCasesModule.resolvedLengthSupportCases',
    ['Resolved 1 support case - {statusReason}', 'Resolved 2 support cases - {statusReason}'],
    [
      'تم حل 0 طلبات دعم - {statusReason}',
      'تم حل طلب دعم واحد - {statusReason}',
      'تم حل طلبي دعم - {statusReason}',
      'تم حل 3 طلبات دعم - {statusReason}',
      'تم حل 11 طلب دعم - {statusReason}',
      'تم حل 100 طلب دعم - {statusReason}',
    ],
  ],
  [
    'supportCases.supportCasesModule.supportReplySentLength',
    ['Support reply sent - 1 character', 'Support reply sent - 2 characters'],
    [
      'تم إرسال رد الدعم - 0 أحرف',
      'تم إرسال رد الدعم - حرف واحد',
      'تم إرسال رد الدعم - حرفان',
      'تم إرسال رد الدعم - 3 أحرف',
      'تم إرسال رد الدعم - 11 حرفًا',
      'تم إرسال رد الدعم - 100 حرف',
    ],
  ],
  [
    'supportCases.supportCasesModule.breachedcountActiveCasesPast',
    ['1 active case past the SLA due time', '2 active cases past the SLA due time'],
    [
      `0 طلبات نشطة تجاوزت${SLA_DUE}`,
      `طلب نشط واحد تجاوز${SLA_DUE}`,
      `طلبان نشطان تجاوزا${SLA_DUE}`,
      `3 طلبات نشطة تجاوزت${SLA_DUE}`,
      `11 طلبًا نشطًا تجاوزت${SLA_DUE}`,
      `100 طلب نشط تجاوزت${SLA_DUE}`,
    ],
  ],
  [
    'supportCases.queuePane.caseCount',
    ['1 case', '2 cases'],
    ['0 طلبات', 'طلب واحد', 'طلبان', '3 طلبات', '11 طلبًا', '100 طلب'],
  ],
  [
    'supportCases.queueRow.messageCountMsg',
    ['1 msg', '2 msg'],
    ['0 رسائل', 'رسالة واحدة', 'رسالتان', '3 رسائل', '11 رسالةً', '100 رسالة'],
  ],
  // workflow bindings
  [
    'workflowBindings.conditionBuilder.recentEventsMatch',
    ['{overallPass} / 1 recent event matches', '{overallPass} / 2 recent events match'],
    [
      `${MATCHES}0 أحداث حديثة`,
      `${MATCHES}حدث حديث واحد`,
      `${MATCHES}حدثين حديثين`,
      `${MATCHES}3 أحداث حديثة`,
      `${MATCHES}11 حدثًا حديثًا`,
      `${MATCHES}100 حدث حديث`,
    ],
  ],
  [
    'workflowBindings.conditionBuilder.blocker',
    ['1 blocker', '2 blockers'],
    ['0 عوائق', 'عائق واحد', 'عائقان', '3 عوائق', '11 عائقًا', '100 عائق'],
  ],
  [
    'workflowBindings.conditionBuilder.fixErrors',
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
    'workflowBindings.bindingsModule.reassignedBindings',
    ['Reassigned {ok}/1 binding', 'Reassigned {ok}/2 bindings'],
    [
      'أُعيد تعيين {ok} من أصل 0 روابط',
      'أُعيد تعيين {ok} من أصل رابط واحد',
      'أُعيد تعيين {ok} من أصل رابطين',
      'أُعيد تعيين {ok} من أصل 3 روابط',
      'أُعيد تعيين {ok} من أصل 11 رابطًا',
      'أُعيد تعيين {ok} من أصل 100 رابط',
    ],
  ],
  [
    'workflowBindings.bindingsModule.disabledBindings',
    ['Disabled {ok}/1 binding', 'Disabled {ok}/2 bindings'],
    [
      'عُطّل {ok} من أصل 0 روابط',
      'عُطّل {ok} من أصل رابط واحد',
      'عُطّل {ok} من أصل رابطين',
      'عُطّل {ok} من أصل 3 روابط',
      'عُطّل {ok} من أصل 11 رابطًا',
      'عُطّل {ok} من أصل 100 رابط',
    ],
  ],
  // workflow review queue
  [
    'workflowReviewQueue.reviewQueueModule.snoozedTasksFor',
    ['Snoozed 1 task for {pickedId}', 'Snoozed 2 tasks for {pickedId}'],
    [
      'أُجّلت 0 مهام لمدة {pickedId}',
      'أُجّلت مهمة واحدة لمدة {pickedId}',
      'أُجّلت مهمتان لمدة {pickedId}',
      'أُجّلت 3 مهام لمدة {pickedId}',
      'أُجّلت 11 مهمةً لمدة {pickedId}',
      'أُجّلت 100 مهمة لمدة {pickedId}',
    ],
  ],
  [
    'workflowReviewQueue.reviewQueueModule.taskCount',
    ['1 task', '2 tasks'],
    ['0 مهام', 'مهمة واحدة', 'مهمتان', '3 مهام', '11 مهمةً', '100 مهمة'],
  ],
  // workflow runs
  [
    'workflowRuns.runsModule.markedRunsInspected',
    ['Marked 1 run inspected', 'Marked 2 runs inspected'],
    [
      `${INSPECTED}0 عمليات تشغيل`,
      `${INSPECTED}عملية تشغيل واحدة`,
      `${INSPECTED}عمليتي تشغيل`,
      `${INSPECTED}3 عمليات تشغيل`,
      `${INSPECTED}11 عملية تشغيل`,
      `${INSPECTED}100 عملية تشغيل`,
    ],
  ],
  [
    'workflowRuns.runsModule.queuedReplayRuns',
    ['Queued replay · 1 run', 'Queued replay · 2 runs'],
    [
      `${REPLAY}0 عمليات تشغيل`,
      `${REPLAY}عملية تشغيل واحدة`,
      `${REPLAY}عمليتا تشغيل`,
      `${REPLAY}3 عمليات تشغيل`,
      `${REPLAY}11 عملية تشغيل`,
      `${REPLAY}100 عملية تشغيل`,
    ],
  ],
  [
    'workflowRuns.runsModule.workflowRunInspected',
    ['1 workflow run inspected', '2 workflow runs inspected'],
    [
      'فُحصت 0 عمليات تشغيل لسير العمل',
      'فُحصت عملية تشغيل واحدة لسير العمل',
      'فُحصت عمليتا تشغيل لسير العمل',
      'فُحصت 3 عمليات تشغيل لسير العمل',
      'فُحصت 11 عملية تشغيل لسير العمل',
      'فُحصت 100 عملية تشغيل لسير العمل',
    ],
  ],
  // workflow templates
  [
    'workflowTemplates.card.runs',
    ['1 run', '2 runs'],
    [
      '0 عمليات تشغيل',
      'عملية تشغيل واحدة',
      'عمليتا تشغيل',
      '3 عمليات تشغيل',
      '11 عملية تشغيل',
      '100 عملية تشغيل',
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
