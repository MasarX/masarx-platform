import type English from '../en/platform-slo';
import type { CatalogShape } from '../../../../i18n-catalog';

const messages: CatalogShape<typeof English> = {
  platformSlo: {
    page: {
      eyebrow: 'مالك النظام',
      titleAccent: 'اتفاقيات مستوى الخدمة',
      titlePlain: 'وميزانية الأخطاء',
      denied: 'يمكن لمالكي النظام الذين لديهم صلاحية المراقبة فقط عرض أهداف الخدمات.',
      loading: 'جارٍ تحميل أهداف الخدمات',
      error: 'تعذر تحميل بيانات اتفاقيات مستوى الخدمة.',
    },
    actions: { refresh: 'تحديث بيانات المراقبة' },
    kpi: {
      services: 'الخدمات',
      outages: 'الانقطاعات',
      recovering: 'قيد الاستعادة',
      budgetRemaining: 'متوسط الميزانية المتبقية',
    },
    burnRate: {
      label: 'نافذة معدل الاستهلاك',
      fast_page: 'استهلاك سريع · ساعة / 5 دقائق',
      slow_ticket: 'استهلاك بطيء · 3 أيام / 6 ساعات',
    },
    state: { healthy: 'سليم', outage: 'انقطاع', recovering: 'قيد الاستعادة', unavailable: 'غير متاح' },
    service: {
      burnRate: 'معدل الاستهلاك',
      budget: 'الميزانية المتبقية',
      noProbe: 'لا يوجد سجل للفحوصات',
      history: 'سجل الفحوصات',
      openDetails: 'فتح تفاصيل {service}',
    },
    history: {
      time: 'الوقت',
      result: 'النتيجة',
      latency: 'زمن الاستجابة',
      latencyValue: '{value} مللي ثانية',
      failure: 'رمز الفشل',
    },
  },
};

export default messages;
