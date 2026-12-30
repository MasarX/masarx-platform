import type English from '../en/component-health';
import type { CatalogShape } from '@/lib/i18n-catalog';
const messages: CatalogShape<typeof English> = {
  componentHealth: {
    eyebrow: 'عمليات المنصة',
    title: 'صحة المكونات',
    subtitle: 'انشر حالة آمنة للخدمات والصيانة المجدولة.',
    refresh: 'تحديث',
    save: 'حفظ',
    status: 'الحالة',
    component: 'المكوّن',
    noComponents: 'لم يتم إعداد مكونات للصحة.',
    accessDenied: 'تحتاج إلى صلاحية المراقبة لعرض صحة المكونات.',
    writeDenied: 'تحتاج إلى صلاحية كتابة النظام لنشر الملاحظة.',
    saveSuccess: 'تم نشر ملاحظة الصحة.',
    saveError: 'تعذر نشر ملاحظة الصحة.',
    statuses: { unknown: 'غير معروف', operational: 'تشغيلي', degraded: 'متدهور', down: 'متوقف' },
    publicLabel: 'عام',
    privateLabel: 'داخلي',
    publish: 'نشر الحالة',
    description: 'ملخص الحالة',
    incident: 'حادث',
    maintenance: 'صيانة',
    addIncident: 'إضافة حادث',
    addMaintenance: 'جدولة صيانة',
    titleLabel: 'العنوان',
    titleArabicLabel: 'العنوان بالعربية',
  },
};
export default messages;
