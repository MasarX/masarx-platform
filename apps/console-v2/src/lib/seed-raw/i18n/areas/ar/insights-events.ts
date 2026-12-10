// Insights domain events and UI events: Console V2 copy in English and Arabic (issue #302).
import type { CatalogShape } from '@/lib/i18n-catalog';
import type English from '../en/insights-events';

const messages: CatalogShape<typeof English> = {
  insightsEvents: {
    common: {
      activityDetails: 'تفاصيل النشاط',
      activityReference: 'مرجع النشاط',
      recorded: 'مسجّل',
      timeRange: 'النطاق الزمني',
      windowChip: 'النافذة · {range}',
      rangeValues: {
        '5m': '5 د',
        '1h': '1 س',
        '24h': '24 س',
        '7d': '7 أيام',
        all: 'الكل',
      },
      columns: {
        when: 'الوقت',
        event: 'الحدث',
      },
    },
    domain: {
      streamPill: 'تدفق أحداث النطاق',
      deniedHint: 'ليس لديك إذن لعرض أحداث النطاق ({capability}).',
      loadError: 'تعذّر تحميل أحداث النطاق.',
      loading: 'جارٍ تحميل أحداث النطاق…',
      columns: {
        resourceType: 'نوع المورد',
        resource: 'المورد',
        workflowRun: 'تشغيل سير العمل',
      },
      actions: {
        openActivityHistory: 'فتح سجل النشاط',
        viewWorkflowRun: 'عرض تشغيل سير العمل',
      },
      drawer: {
        event: 'الحدث: {value}',
        resource: 'المورد: {value}',
        workflow: 'سير العمل: {value}',
        activityReference: 'مرجع النشاط: {value}',
        createdAt: 'تاريخ الإنشاء: {value}',
      },
    },
    ui: {
      streamPill: 'تدفق أحداث الواجهة',
      drawerTitle: 'حدث واجهة · {id}',
      deniedHint: 'ليس لديك إذن لعرض أحداث الواجهة ({capability}).',
      loadError: 'تعذّر تحميل أحداث الواجهة.',
      loading: 'جارٍ تحميل أحداث الواجهة…',
      actionsCount: {
        zero: '{count} إجراءات',
        one: 'إجراء واحد',
        two: 'إجراءان',
        few: '{count} إجراءات',
        many: '{count} إجراءً',
        other: '{count} إجراء',
      },
      resolvedCount: {
        zero: '{count} محسوم',
        one: 'محسوم واحد',
        two: 'محسومان',
        few: '{count} محسومة',
        many: '{count} محسومًا',
        other: '{count} محسوم',
      },
      actionEventsCount: {
        zero: '{count} أحداث إجراءات',
        one: 'حدث إجراء واحد',
        two: 'حدثا إجراء',
        few: '{count} أحداث إجراءات',
        many: '{count} حدث إجراء',
        other: '{count} حدث إجراء',
      },
      directoryPillTitle: '{actions}، {resolved} مع حسم إعدادات، {scoped} بنطاق صريح.',
      columns: {
        app: 'التطبيق',
        path: 'المسار',
        command: 'الأمر',
        user: 'المستخدم',
      },
      drawer: {
        activityReference: 'مرجع النشاط: {value}',
        activity: 'النشاط: {value}',
        area: 'القسم: {value}',
        recorded: 'وقت التسجيل: {value}',
      },
    },
  },
};

export default messages;
