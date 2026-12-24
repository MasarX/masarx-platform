// Console V2 Platform commands catalog (issue #302).
import type { CatalogShape } from '@/lib/i18n-catalog';
import type English from '../en/platform-commands';

const messages: CatalogShape<typeof English> = {
  platformCommands: {
    governedCatalog: 'فهرس الأوامر المحكوم',
    permissionDenied: 'ليست لديك صلاحية لعرض فهرس الأوامر.',
    searchPlaceholder: 'ابحث في الأوامر…',
    emptyFilterHint: 'لا توجد أوامر تطابق التصفية.',
    countOfTotal: '{filtered} من {total}',
    viewAllowed: 'المتاحة لي',
    viewAutomatic: 'تلقائية',
    showOnlyArea: 'إظهار هذا القسم فقط',
    showAllAreas: 'إظهار كل الأقسام',
    details: 'التفاصيل',
    permission: 'الصلاحية: {permission}',
    moduleAction: 'يدوي',
    automatedAction: 'تلقائي',
    target: 'يشغّل: {target}',
    granted: 'مسموح',
    noCapability: 'متاح للجميع',
    openOwner: 'فتح الشاشة',
    ownerRequiresSelection: 'اختر سجلًا من شاشته أولًا.',
    otherSection: 'أخرى',
    sections: {
      shipments: 'الشحنات',
      routePlans: 'خطط المسارات',
      routes: 'المسارات',
      pickups: 'الاستلام',
      exceptions: 'الاستثناءات',
      labels: 'الملصقات',
      warehouse: 'المستودع',
      platform: 'المنصّة',
      tasks: 'المهام',
      mobile: 'الجوّال',
      externalIntake: 'الإدخال الخارجي',
      integrations: 'التكاملات',
      workflows: 'سير العمل',
      fleet: 'الأسطول',
      network: 'الشبكة',
      billing: 'الفوترة',
      catalog: 'الفهرس',
      marketplace: 'السوق',
    },
  },
};

export default messages;
