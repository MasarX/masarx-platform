// Files on support cases.
import type English from '../en/support-files';

const messages: typeof English = {
  supportFiles: {
    title: 'الملفات',
    empty: 'لا توجد ملفات في هذه الحالة.',
    loadFailed: 'تعذّر تحميل الملفات',
    open: 'فتح {name}',
    openFailed: 'تعذّر فتح الملف. حاول مرة أخرى.',
    staffOnly: 'للموظفين فقط',
    add: 'إضافة ملف',
    file: 'الملف',
    hint: 'صورة JPG أو PNG، أو ملف PDF، حتى 10 ميجابايت.',
    note: 'رسالة مع الملف (اختيارية)',
    staffOnlyChoice: 'للموظفين فقط. لن يرى العميل الملف ولا الرسالة.',
    send: 'إرسال إلى العميل',
    save: 'حفظ للموظفين',
    sending: 'جارٍ الإرسال',
    cancel: 'إلغاء',
    sent: 'أُضيف الملف',
    errors: {
      missing: 'اختر ملفًا أولًا.',
      forbidden: 'ليس لديك إذن لإضافة ملفات إلى هذه الحالة.',
      failed: 'لم يُضف الملف. حاول مرة أخرى.',
      support_file_type_not_allowed: 'يمكن إضافة ملفات JPG وPNG وPDF فقط.',
      support_file_too_large: 'هذا الملف فارغ أو أكبر من 10 ميجابايت. اختر ملفًا آخر.',
      support_file_name_invalid: 'لا يمكن استخدام اسم هذا الملف. غيّر اسمه ثم أضفه مجددًا.',
      support_file_limit_reached: 'بلغت هذه الحالة الحد الأقصى من الملفات.',
      support_file_case_closed: 'هذه الحالة مغلقة. أعد فتحها لإضافة ملف.',
      idempotency_key_conflict: 'سبق إرسال هذا. حدّث الحالة لعرضه.',
    },
  },
};

export default messages;
