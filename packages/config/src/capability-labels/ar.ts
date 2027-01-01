// Capability names in Arabic; the same keys as ./en (#2319).
import type English from "./en";

type LabelShape<T> = { [Resource in keyof T]: { [Action in keyof T[Resource]]: string } };

const capabilityLabelsAr: LabelShape<typeof English> = {
  access_policy: {
    approve: "اعتماد الوصول",
    read: "سياسة الوصول",
  },
  addresses: {
    read: "قراءة العناوين",
  },
  agreements: {
    write: "إدارة مستوى الخدمة",
  },
  alerts: {
    read: "قراءة التنبيهات",
    write: "تحديث التنبيهات",
  },
  api_gateway: {
    read: "بوابة API",
    write: "تحديث بوابة API",
  },
  audit_log: {
    read: "نشاط التدقيق",
  },
  automation_marketplace: {
    install: "تثبيت الأتمتة",
    manage_connections: "إدارة اتصالات الأتمتة",
    publish: "نشر الأتمتة",
    read: "سوق الأتمتة",
    review: "مراجعة الأتمتة",
    upgrade: "ترقية الأتمتة",
  },
  baskets: {
    read: "قراءة السلال",
    write: "تحديث السلال",
  },
  billing: {
    read: "قراءة الفوترة",
    write: "تحديث الفوترة",
  },
  branches: {
    read: "قراءة الفروع",
    write: "تحديث الفروع",
  },
  client_invoices: {
    read: "فواتير العميل نفسه",
  },
  client_statements: {
    read: "تحصيلات العميل نفسه ودفعاته",
  },
  client_api_keys: {
    manage: "مفاتيح الربط الخاصة بالعميل",
  },
  client_team: {
    manage: "فريق العميل",
  },
  client_updates: {
    manage: "تحديثات الحالة إلى نظام العميل",
  },
  clients: {
    read: "الوصول إلى العملاء",
    write: "تحديث العملاء",
  },
  cod: {
    read: "الدفع عند الاستلام",
  },
  comms: {
    write: "تحديث الاتصالات",
  },
  console_metadata: {
    read: "قراءة البيانات الوصفية لوحدة التحكم",
  },
  customer_shipment_changes: {
    request: "طلب تعديل الشحنات",
  },
  devices: {
    write: "إدارة الأجهزة",
  },
  disputes: {
    read: "قراءة النزاعات",
    write: "تحديث النزاعات",
  },
  feature_flags: {
    read: "علامات الميزات",
    write: "تحديث علامات الميزات",
  },
  finance: {
    read: "الوصول إلى المالية",
    write: "تحديث المالية",
  },
  fleet: {
    read: "قراءة الأسطول",
    write: "تحديث الأسطول",
  },
  imports: {
    read: "الوصول إلى الاستيراد",
    write: "تحديث الاستيراد",
  },
  insights: {
    read: "قراءة الرؤى",
  },
  integration_plugins: {
    activate: "تفعيل إضافات التكامل",
    approve: "اعتماد إضافات التكامل",
    read: "إضافات التكامل",
    test: "اختبار إضافات التكامل",
    write: "تحديث إضافات التكامل",
  },
  integrations: {
    read: "قراءة التكاملات",
    write: "تحديث التكاملات",
  },
  invoices: {
    refund: "استرداد الفواتير",
    send: "إرسال الفواتير",
  },
  label_design: {
    read: "قراءة تصميم الملصقات",
    write: "تحديث تصميم الملصقات",
  },
  labels: {
    download: "تنزيل الملصقات",
    read: "قراءة الملصقات",
    reprint: "إعادة طباعة الملصقات",
    write: "تحديث الملصقات",
  },
  lookups: {
    read: "الوصول إلى القوائم المرجعية",
    write: "تحديث القوائم المرجعية",
  },
  manual_review: {
    resolve: "حل المراجعة اليدوية",
  },
  mappings: {
    read: "قراءة التعيينات",
    write: "تحديث التعيينات",
  },
  marketplace: {
    read: "قراءة السوق",
    write: "تحديث السوق",
  },
  marketplace_requests: {
    read: "قراءة طلبات السوق",
    write: "تحديث طلبات السوق",
  },
  marketplace_offers: {
    read: "قراءة عروض السوق",
    write: "تحديث عروض السوق",
  },
  marketplace_awards: {
    read: "قراءة ترسيات السوق",
    write: "تحديث ترسيات السوق",
  },
  marketplace_contracts: {
    read: "قراءة عقود السوق",
    write: "تحديث عقود السوق",
  },
  marketplace_work_packages: {
    read: "قراءة أعمال السوق",
    write: "تحديث أعمال السوق",
  },
  marketplace_participants: {
    read: "قراءة شركاء السوق",
    write: "تحديث شركاء السوق",
  },
  marketplace_disputes: {
    read: "قراءة نزاعات السوق",
    write: "تحديث نزاعات السوق",
  },
  marketplace_participant_requests: {
    read: "طلبات الشركاء",
    review: "مراجعة طلبات الشركاء",
  },
  network: {
    read: "قراءة الشبكة",
  },
  observability: {
    read: "قراءة المراقبة",
  },
  organizations: {
    read: "قراءة المؤسسات",
    write: "تحديث المؤسسات",
  },
  pickups: {
    read: "قراءة الاستلامات",
    request: "طلب استلام الشحنات",
  },
  platform_exports: {
    create: "إنشاء تصديرات متعددة المستأجرين",
  },
  provider_auth: {
    read: "قراءة مصادقة المزوّدين",
  },
  recipients: {
    read: "الوصول إلى المستلمين",
    write: "تحديث المستلمين",
  },
  route_plans: {
    read: "خطط المسارات",
    write: "تحديث خطط المسارات",
  },
  routes: {
    read: "قراءة المسارات",
    write: "تحديث المسارات",
  },
  saas_billing: {
    read: "الباقة والفوترة",
    write: "تغيير الباقة والفوترة",
  },
  saas_plans: {
    read: "باقات مسار إكس",
    write: "تغيير باقات مسار إكس",
  },
  senders: {
    read: "الوصول إلى المرسلين",
    write: "تحديث المرسلين",
  },
  service_offerings: {
    read: "عروض الخدمات",
    write: "تحديث عروض الخدمات",
  },
  settings: {
    read: "الوصول إلى الإعدادات",
    request: "طلب تغيير الإعدادات",
    write: "تحديث الإعدادات",
  },
  settlements: {
    read: "التسويات",
    write: "تحديث التسويات",
  },
  shipments: {
    create: "إنشاء الشحنات",
    read: "الوصول إلى الشحنات",
    write: "تحديث الشحنات",
  },
  support: {
    read: "قراءة الدعم",
    write: "تحديث الدعم",
  },
  system: {
    write: "تحديث النظام",
  },
  tasks: {
    complete: "إكمال المهام",
    read: "قراءة المهام",
    write: "تحديث المهام",
  },
  requests: {
    read: "سجل الطلبات",
    write: "إلغاء الطلبات وإعادة محاولتها",
  },
  tenant_signup_requests: {
    read: "طلبات تسجيل المستأجرين",
    review: "مراجعة طلبات تسجيل المستأجرين",
  },
  token_rotation: {
    approve: "الموافقة على تغيير الرموز",
    read: "سجل تغيير الرموز",
    request: "طلب تغيير الرموز",
  },
  user_devices: {
    read: "الوصول إلى الأجهزة",
    write: "إلغاء الأجهزة",
  },
  users: {
    manage: "إدارة المستخدمين",
    read: "الوصول إلى المستخدمين",
  },
  warehouse: {
    read: "قراءة المستودع",
    scan: "مسح المستودع",
    write: "تحديث المستودع",
  },
  webhooks: {
    read: "قراءة خطافات الويب",
    write: "تحديث خطافات الويب",
  },
  workflows: {
    read: "قراءة سير العمل",
    write: "تحديث سير العمل",
  },
  zones: {
    read: "قراءة المناطق",
    write: "تحديث المناطق",
  },
};

export default capabilityLabelsAr;
