// Insights decision log and settings resolution log: Console V2 copy in English and Arabic (issue #302).
import type { CatalogShape } from '@/lib/i18n-catalog';
import type English from '../en/insights-decisions-resolutions';

const messages: CatalogShape<typeof English> = {
  insightsDecisions: {
    columns: {
      when: 'الوقت',
      category: 'الفئة',
      resource: 'المورد',
      id: 'المعرّف',
      scope: 'النطاق',
      resolution: 'الحسم',
    },
    actions: {
      openTrail: 'فتح مسار القرار',
      openActivityHistory: 'فتح سجل النشاط',
      openScopeLadder: 'فتح سلّم النطاق',
    },
    drawer: {
      title: 'قرار · {id}',
      decisionSummary: 'ملخص القرار',
      decision: 'القرار: {value}',
      outcome: 'النتيجة: {value}',
      reason: 'السبب: {value}',
      relatedActivity: 'النشاط المرتبط',
      policyDecision: 'قرار السياسة: {value}',
      resolvedFrom: 'محسوم من: {value}',
      activityReference: 'مرجع النشاط: {value}',
      scopeCategory: 'فئة النطاق: {value}',
      policySource: 'مصدر السياسة: {value}',
      policyVersion: 'إصدار السياسة: {value}',
      age: 'العمر: {value}',
      recorded: 'مسجّل',
    },
    pills: {
      source: 'سجل القرارات',
      directorySummary: '{linked}/{total} مرتبط · {resolved} محسوم',
      directorySummaryTitle: 'أعداد القرارات المرتبطة بمراجع النشاط وقرارات حسم الإعدادات.',
      liveStream: 'تدفق الأحداث المباشر',
      liveStreamTitle: 'تحديثات نشاط القرارات متصلة بتدفق الأحداث المباشر.',
      previewStream: 'تدفق الأحداث التجريبي',
      previewStreamTitle: 'تُعرض تحديثات نشاط القرارات في وضع المعاينة حتى يتم تفعيل الأحداث المباشرة.',
      liveNew: {
        zero: 'مباشر · لا جديد ({count})',
        one: 'مباشر · {count} جديد',
        two: 'مباشر · جديدان ({count})',
        few: 'مباشر · {count} جديدة',
        many: 'مباشر · {count} جديدًا',
        other: 'مباشر · {count} جديد',
      },
      liveOff: 'مباشر · متوقف',
    },
    filters: {
      category: 'الفئة',
      allCategories: '— جميع الفئات —',
      timeRange: 'النطاق الزمني',
      scope: 'النطاق',
    },
    liveToggle: {
      title: 'الاشتراك في تحديثات نشاط القرارات',
      pause: 'إيقاف التحديثات المباشرة مؤقتًا',
      start: 'بدء التحديثات المباشرة',
    },
    states: {
      deniedHint: 'ليست لديك صلاحية عرض سجل القرارات ({capability}).',
      errorHint: 'تعذّر تحميل نشاط القرارات.',
      loadingHint: 'جارٍ تحميل سجل القرارات…',
    },
  },
  insightsResolutions: {
    columns: {
      when: 'الوقت',
      category: 'الفئة',
      winner: 'النطاق الفائز',
      levels: 'المستويات',
      overrides: 'التجاوزات',
      resolution: 'الحسم',
    },
    drawer: {
      hint: 'تتبّع سلّم النطاق. النطاق الفائز مميّز بالشريط الأخضر.',
    },
    pills: {
      source: 'سجل قرارات السياسة',
      scope: 'النطاق · {scope}',
      scopeAll: 'الكل',
      directorySummary: {
        zero: 'لا تجاوزات ({count}) · {breakdown}',
        one: 'تجاوز واحد ({count}) · {breakdown}',
        two: 'تجاوزان ({count}) · {breakdown}',
        few: '{count} تجاوزات · {breakdown}',
        many: '{count} تجاوزًا · {breakdown}',
        other: '{count} تجاوز · {breakdown}',
      },
      directorySummaryTitle: 'إجمالي التجاوزات وأعداد النطاقات الفائزة عبر سلّم نطاق الإعدادات.',
    },
    filters: {
      timeRange: 'النطاق الزمني',
      scope: 'النطاق',
    },
    states: {
      deniedHint: 'ليست لديك صلاحية عرض سجل حسم الإعدادات ({capability}).',
      errorHint: 'تعذّر تحميل سجل حسم الإعدادات.',
      loadingHint: 'جارٍ تحميل سجل حسم الإعدادات…',
    },
  },
};

export default messages;
