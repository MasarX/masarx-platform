// Saved list views, on every list.
import type { CatalogShape } from '@/lib/i18n-catalog';
import type English from '../en/saved-views';

const messages: CatalogShape<typeof English> = {
  savedViews: {
    share: 'مشاركة مع مؤسستك',
    stopSharing: 'إيقاف المشاركة',
    shared: 'تمت مشاركة "{name}" مع مؤسستك',
    sharingStopped: 'توقفت مشاركة "{name}"',
    makeDefault: 'فتح القائمة بهذا العرض',
    clearDefault: 'عدم فتح القائمة بهذا العرض',
    defaultSet: 'ستفتح القائمة الآن بالعرض "{name}"',
    defaultCleared: 'لم تعد القائمة تفتح بعرض محفوظ',
    renamed: 'أصبح اسم العرض "{name}"',
    deleted: 'تم حذف "{name}"',
    created: 'تم حفظ "{name}"',
    opensFirst: 'يفتح أولاً',
    sharedByYou: 'شاركته أنت',
    sharedBy: 'شاركه {name}',
    colleague: 'أحد الزملاء',
    thisBrowser: 'على هذا الجهاز فقط',
    organization: 'من إعدادات مؤسستك',
    options: 'خيارات {name}',
    failed: {
      nameTaken: 'لديك عرض بهذا الاسم. اختر اسماً آخر.',
      nameInvalid: 'أدخل اسماً لا يزيد على 80 حرفاً.',
      tooLarge: 'هذا العرض أكبر من أن يُحفظ. أزل بعض عوامل التصفية وحاول مرة أخرى.',
      limit: 'وصلت إلى الحد الأقصى للعروض المحفوظة. احذف عرضاً وحاول مرة أخرى.',
      shareDenied: 'ليس لديك إذن لمشاركة العروض.',
      gone: 'لم يعد هذا العرض متاحاً. أعد تحميل الصفحة.',
      notOwner: 'لا يمكن تعديل هذا العرض إلا لمن أنشأه.',
      other: 'تعذر تغيير العرض. حاول مرة أخرى.',
    },
  },
};

export default messages;
