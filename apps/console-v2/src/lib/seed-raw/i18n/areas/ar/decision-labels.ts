// Decision labels: a `decision_log` row's category and resource type, as the status bar
// and the dashboard decision feed show them (#2465, #2466). Keys are the stored values,
// dots as underscores; `lib/decision-labels.ts` reads them, and an unknown value never
// prints raw in Arabic.
import type { CatalogShape } from '@/lib/i18n-catalog';
import type English from '../en/decision-labels';

const messages: CatalogShape<typeof English> = {
  decisionLabel: {
    category: {
      geocoding: 'تحديد الموقع الجغرافي',
      transformation: 'تحويل البيانات',
      settings_resolution: 'حسم الإعدادات',
      rate_limiting: 'تقييد المعدل',
      campaign_enrollment: 'التسجيل في الحملة',
      circuit_breaker: 'قاطع الدائرة',
      comms_scheduling: 'جدولة الرسائل',
      retry_logic: 'إعادة المحاولة',
      provider_selection: 'اختيار المزوّد',
      provider_budget: 'ميزانية المزوّد',
      webhook_routing: 'توجيه الويب هوك',
      api_response_handled: 'معالجة استجابة الواجهة البرمجية',
      workflow_trigger: 'مُشغِّل سير العمل',
      route_assignment: 'إسناد المسار',
      ndr_resolution: 'معالجة تعذّر التسليم',
      cod_collection: 'تحصيل الدفع عند الاستلام',
      integration_plugin_set_binding: 'تغيير ربط الإضافة',
    },
    resource: {
      address: 'العنوان',
      category: 'الفئة',
      comms_attempt: 'محاولة إرسال رسالة',
      integration_plugin: 'إضافة التكامل',
      provider: 'المزوّد',
      recipient: 'المستلم',
      route_plan: 'خطة المسار',
      route_run: 'تشغيل المسار',
      route_stop: 'محطة المسار',
      sender: 'المرسل',
      settlement_batch: 'دفعة التسوية',
      shipment: 'الشحنة',
      support_case: 'حالة الدعم',
      task: 'المهمة',
      webhook_inbox: 'الوارد عبر الويب هوك',
      workflow_run: 'تشغيل سير العمل',
      workflow_template: 'قالب سير العمل',
      other: 'سجل',
    },
  },
};

export default messages;
