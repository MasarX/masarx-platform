import type { CatalogShape } from '@/lib/i18n-catalog';
import type English from '../en/developer-hub';

const messages: CatalogShape<typeof English> = {
  developerHub: {
    eyebrow: 'منصّة المطوّرين',
    titleAccent: 'مركز',
    titlePlain: 'المطوّرين',
    subtitle: 'مساحة واحدة واعية بالدور للوصول إلى الواجهة البرمجية وتسليم الويب هوك وصحّة التكاملات.',
    scope: 'نطاق المؤسسة الحالي',
    navigation: 'أقسام مركز المطوّرين',
    available: 'متاح',
    restricted: 'مقيّد',
    open: 'فتح مساحة العمل',
    openingTitle: 'افتح مساحة العمل المرتبطة',
    openingHint: 'يعيد هذا العرض استخدام الشاشة الأساسية المحمية بالصلاحيات لهذا المورد.',
    tabs: {
      overview: 'نظرة عامة',
      keys: 'مفاتيح API',
      webhooks: 'الويب هوك',
      reference: 'مرجع API',
      logs: 'سجل الطلبات',
      quotas: 'الحصص',
    },
    sandbox: {
      title: 'وضع الطلبات',
      description: 'اختر المضيف الظاهر في أمثلة API. تظل سياسة الخادم هي التي تقرر الطلبات المسموحة.',
      sandbox: 'اختباري',
      live: 'مباشر',
    },
    operation: 'العملية',
    curlLabel: 'طلب cURL مُنشأ',
    curlCreate: `curl -X POST {endpoint}{path} \\\n  -H 'Authorization: Bearer $MASARX_API_KEY' \\\n  -H 'Content-Type: application/json' \\\n  --data '{"reference":"order_123","recipient":{"name":"Example"}}'`,
    curlRead: `curl -X GET {endpoint}{path} \\\n  -H 'Authorization: Bearer $MASARX_API_KEY'`,
    referenceTitle: 'مرجع API تفاعلي',
    referenceHint: 'اختر عملية لفحص الطريقة والمسار وطلب المثال الآمن.',
    referenceSafeHint: 'تُخفى الأسرار في الأمثلة. استخدم مفتاحًا من جهة الخادم ولا تعرضه في كود المتصفح.',
    cards: {
      keys: {
        title: 'مفاتيح API',
        description: 'أنشئ مفاتيح العملاء وافحصها وأوقفها ودوّرها ضمن المؤسسة النشطة.',
      },
      webhooks: { title: 'وجهات الويب هوك', description: 'أدر الوجهات ورموز التوقيع وصحّة التسليم الصادر.' },
      events: { title: 'فهرس الأحداث', description: 'استعرض الأحداث المدعومة وعقود التكامل الخاصة بها.' },
      delivery: {
        title: 'فاحص التسليم',
        description: 'افحص عمليات تسليم الويب هوك المنقحة وأعد المحاولة عبر سير العمل المدقّق.',
      },
      reference: {
        title: 'مرجع API تفاعلي',
        description: 'استكشف العمليات ذات الإصدارات وانسخ طلبًا جاهزًا للتعديل.',
      },
      logs: {
        title: 'سجل الطلبات',
        description: 'تتبّع استقبال API ومعرّفات الارتباط والحالة وتفاصيل الطلب المنقحة.',
      },
      quotas: { title: 'الحصص والاستخدام', description: 'افحص حدود المعدل والتشبع وسياسة المصدر النشطة.' },
      integrations: {
        title: 'صحّة التكاملات',
        description: 'افحص اتصال المزوّدين وحالة التكاملات ضمن نطاق المؤسسة.',
      },
      rotation: { title: 'تدوير الرموز', description: 'دوّر رموز المصدر عبر سير العمل المدقّق الموجود.' },
    },
    integrationsDenied: 'ليست لديك صلاحية integrations.read لهذه المؤسسة.',
  },
};
export default messages;
