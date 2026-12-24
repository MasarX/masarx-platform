// Insights audit, reporting, and shared controls: Console V2 copy in English and Arabic (issue #302).
import type { CatalogShape } from '@/lib/i18n-catalog';
import type English from '../en/insights-audit-reporting';

const messages: CatalogShape<typeof English> = {
  insightsCommon: {
    timeRange: 'النطاق الزمني',
    scope: 'النطاق',
    range: {
      '5m': '5 د',
      '1h': '1 س',
      '24h': '24 س',
      '7d': '7 أ',
      all: 'الكل',
    },
    curl: {
      copied: 'تم نسخ أمر الطلب',
      clipboardBlocked: 'الحافظة محظورة',
      commandLabel: 'أمر الطلب',
      copyAria: 'نسخ أمر الطلب',
      copy: 'نسخ',
    },
  },
  insightsAudit: {
    columns: {
      when: 'الوقت',
      schema: 'المخطط',
      table: 'الجدول',
      op: 'العملية',
      pk: 'العنصر',
      actor: 'المنفّذ',
      whatChanged: 'ما الذي تغيّر',
      activityReference: 'مرجع النشاط',
    },
    pills: {
      source: 'نشاط التدقيق · وصول خاضع للحوكمة',
      window: 'النافذة · {range}',
    },
    drawer: {
      title: 'نشاط التدقيق',
      heading: 'ملخص التغيير',
      recordType: 'نوع السجل: {table}',
      change: 'التغيير: {op}',
      changedBy: 'عُدِّل بواسطة: {status}',
      activityReference: 'مرجع النشاط: {status}',
      changedAt: 'وقت التغيير: {at}',
      item: 'العنصر: {item}',
      updated: 'محدّث',
      beforeAfter: 'قبل وبعد',
      rawRecord: 'السجل الخام',
      field: 'الحقل',
      before: 'قبل',
      after: 'بعد',
      noValues: 'لم تُسجّل قيم قديمة أو جديدة.',
      copyCurl: 'نسخ أمر الطلب',
    },
    change: {
      added: 'إضافة {resource}',
      deleted: 'حذف {resource}',
      cleared: '{resource}: مسح كل السجلات',
      changed: 'تغيير {resource}',
      fieldChanged: 'تغيير {field}',
      fromTo: '{field}: من {before} إلى {after}',
      fields: {
        zero: 'تغيّر {count} حقل: {fields}',
        one: 'تغيّر حقل واحد: {fields}',
        two: 'تغيّر حقلان: {fields}',
        few: 'تغيّرت {count} حقول: {fields}',
        many: 'تغيّر {count} حقلًا: {fields}',
        other: 'تغيّر {count} حقل: {fields}',
      },
      notSet: 'غير محدد',
    },
    op: {
      INSERT: 'إدراج',
      UPDATE: 'تحديث',
      DELETE: 'حذف',
      TRUNCATE: 'تفريغ',
    },
    actions: {
      openActivityHistory: 'فتح سجل النشاط',
    },
    states: {
      deniedNoPermission: 'ليست لديك صلاحية لعرض سجل التدقيق.',
      deniedNeedAccess: 'تحتاج إلى صلاحية نشاط التدقيق لعرض هذه الصفحة.',
      errorHint: 'تعذّر تحميل نشاط التدقيق.',
      loadingHint: 'جارٍ تحميل سجل التدقيق…',
      emptyHint: 'لم تُسجّل أي تغييرات في هذا النطاق الزمني. اختر مدة أطول.',
    },
  },
  insightsReporting: {
    areaFilter: 'المجال',
    target: {
      atLeast: 'الهدف: {value} أو أكثر',
      atMost: 'الهدف: {value} أو أقل',
      onTarget: 'ضمن الهدف',
      watch: 'يحتاج متابعة',
      offTarget: 'خارج الهدف',
    },
    pills: {
      sourceLabel: 'ملخصات المؤشرات اليومية',
      sourceTitle: 'جميع البطاقات مدعومة بالإسقاط المعتمد لتعريفات وملخصات المؤشرات اليومية',
      groupSourceTitle: 'مدعومة بالإسقاط المعتمد لتعريفات وملخصات المؤشرات اليومية',
      freshness: 'محدّث {fresh}/{total}',
      freshnessWithStale: 'محدّث {fresh}/{total} · {stale}',
      freshnessTitle: 'دليل ملخصات المؤشرات: {fresh} محدّثة (أقل من 24 ساعة)، {withRollup} بملخصات، {active}',
      activeDefinitionCount: {
        zero: '{count} تعريفات نشطة',
        one: 'تعريف نشط واحد',
        two: 'تعريفان نشطان',
        few: '{count} تعريفات نشطة',
        many: '{count} تعريفًا نشطًا',
        other: '{count} تعريف نشط',
      },
      staleCount: {
        zero: 'لا توجد مؤشرات قديمة',
        one: 'مؤشر قديم واحد',
        two: 'مؤشران قديمان',
        few: '{count} مؤشرات قديمة',
        many: '{count} مؤشرًا قديمًا',
        other: '{count} مؤشر قديم',
      },
    },
    groups: {
      operations: 'العمليات',
      marketplace: 'السوق',
      integrations: 'التكاملات',
      workflows: 'سير العمل',
    },
    format: {
      percent: '{value}٪',
      duration_minutes: '{value} د',
      duration_seconds: '{value} ث',
    },
    states: {
      deniedHint: 'ليست لديك صلاحية لعرض إسقاطات التقارير.',
      errorHint: 'تعذّر تحميل إسقاطات لوحة المتابعة.',
      loadingHint: 'جارٍ تحميل الإسقاطات…',
    },
  },
};

export default messages;
