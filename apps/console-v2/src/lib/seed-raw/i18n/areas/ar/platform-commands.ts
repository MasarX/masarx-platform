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
    moduleAction: 'إجراء الوحدة',
    automatedAction: 'إجراء تلقائي',
    target: 'الهدف: {target}',
    granted: 'ممنوحة',
    noCapability: 'دون صلاحية',
    ownerWorkflow: 'مسار الوحدة المالكة',
    openOwner: 'فتح الوحدة المالكة',
    ownerRequiresSelection: 'يتطلّب هذا الأمر سجلًا محددًا في وحدته المالكة.',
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
