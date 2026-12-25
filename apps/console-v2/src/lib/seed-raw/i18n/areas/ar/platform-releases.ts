// Platform releases page (modules/platform/releases.tsx) and the notice on screens a feature flag keeps off.
import type { CatalogShape } from '@/lib/i18n-catalog';
import type English from '../en/platform-releases';

const messages: CatalogShape<typeof English> = {
  platformReleases: {
    eyebrow: 'المنصة',
    title: 'الإصدارات',
    whatsNew: 'الجديد',
    manage: 'الإدارة',
    none: 'لا توجد تحديثات بعد',
    noneHint: 'تظهر الإصدارات الجديدة هنا.',
    unread: 'غير مقروء',
    older: 'عرض التحديثات الأقدم',
    newRelease: 'إصدار جديد',
    edit: 'تعديل',
    publish: 'نشر',
    archive: 'أرشفة',
    columns: {
      version: 'الإصدار',
      title: 'العنوان',
      status: 'الحالة',
      changes: 'التغييرات',
      published: 'تاريخ النشر',
      updated: 'آخر تغيير',
    },
    editor: {
      back: 'العودة إلى الإصدارات',
      newTitle: 'إصدار جديد',
      editTitle: 'الإصدار {version}',
      version: 'رقم الإصدار',
      versionHint: 'مثال: 1.4.0',
      title: 'العنوان (بالإنجليزية)',
      titleAr: 'العنوان (بالعربية)',
      summary: 'الملخص (بالإنجليزية)',
      summaryAr: 'الملخص (بالعربية)',
      changes: 'التغييرات',
      change: 'التغيير {number}',
      kind: 'النوع',
      area: 'التطبيق',
      flag: 'مفتاح الميزة',
      noFlag: 'بدون. يظهر للجميع',
      flagHint: 'يظهر التغيير فقط للمنشآت المفعّلة لديها هذه الميزة.',
      staffOnly: 'لا يرى العملاء والمرسلون تغييرات هذا التطبيق.',
      body: 'التفاصيل (بالإنجليزية)',
      bodyAr: 'التفاصيل (بالعربية)',
      addChange: 'إضافة تغيير',
      removeChange: 'حذف التغيير {number}',
      saveDraft: 'حفظ المسودة',
      save: 'حفظ',
      incomplete: 'للنشر، أضف رقم الإصدار وتغييرًا واحدًا على الأقل، واكتب كل النصوص بالإنجليزية والعربية.',
    },
    done: {
      saved: 'تم الحفظ · {version}',
      published: 'تم النشر · {version}',
      archived: 'تمت الأرشفة · {version}',
    },
    screenOff: {
      title: 'غير متاحة بعد',
      hint: 'لم تُفعَّل هذه الصفحة لمنشأتك.',
      action: 'عرض الإصدارات',
    },
  },
};

export default messages;
