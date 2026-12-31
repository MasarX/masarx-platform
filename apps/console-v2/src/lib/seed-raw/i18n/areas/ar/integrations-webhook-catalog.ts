import type { CatalogShape } from '@/lib/i18n-catalog';
import type English from '../en/integrations-webhook-catalog';

const messages: CatalogShape<typeof English> = {
  integrationsWebhookCatalog: {
    title: 'دليل وجهات الويب هوك',
    search: 'البحث عن أحداث',
    find: 'بحث',
    sample: 'مثال على الحمولة',
    schema: 'مخطط JSON',
    loading: 'جارٍ تحميل الدليل…',
    loadError: 'تعذّر تحميل الدليل.',
    denied: 'ليس لديك صلاحية لعرض هذا الدليل.',
    retry: 'إعادة المحاولة',
    refresh: 'تحديث الوجهات',
    next: 'الوجهات التالية',
    previous: 'الوجهات السابقة',
    chooseTenant: 'اختر مؤسسة لعرض الوجهات.',
    noSchemas: 'لا توجد أحداث مطابقة.',
    narrow: 'تظهر النتائج الأولى. حدّد بحثك لعرض نتائج أخرى.',
    destination: 'الوجهة ومعرّف العميل',
    choose: 'اختر وجهة',
    noDestinations: 'لا توجد وجهات في هذا النطاق.',
    unknown: 'غير معروفة',
    off: 'الوجهة معطّلة',
    subscribed: 'مشترك في الإصدار',
    unsubscribed: 'غير مشترك',
    paused: 'الاشتراك معطّل للإصدار',
    differentVersion: 'يتطلب الإصدار',
    redacted: 'أُخفيت حقول حساسة. لا يمكن إرسال هذا المثال.',
    sending: 'جارٍ الإرسال…',
    sendError: 'لم يتأكد الإرسال. أعد المحاولة للتحقق من الطلب نفسه.',
    queued: 'أُضيف الاختبار إلى قائمة الانتظار',
    duplicate: 'أُرسل طلب الاختبار مسبقًا',
    eventSchemas: 'مخططات الأحداث ذات الإصدارات',
    testEvent: 'إرسال حدث اختبار',
    circuit: {
      closed: 'سليم',
      disabled: 'معطّل تلقائيًا',
      half_open: 'فحص الاسترداد',
    },
    state: 'حالة قاطع الدائرة',
  },
};

export default messages;
