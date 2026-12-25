// Adding a task by hand on the review queue and putting a task back in its queue.
import type { CatalogShape } from '@/lib/i18n-catalog';
import type English from '../en/manual-tasks';

const messages: CatalogShape<typeof English> = {
  manualTasks: {
    newTask: 'مهمة جديدة',
    intro: 'أضف عملًا لفريقك لا ينشئه أي سير عمل.',
    title: 'العنوان',
    note: 'المطلوب إنجازه',
    type: 'النوع',
    queue: 'قائمة الانتظار',
    reference: 'المرجع',
    referenceHint: 'رقم تتبع أو مركبة أو أي اسم سيبحث عنه الفريق.',
    priority: 'الأولوية',
    priorities: { low: 'منخفضة', normal: 'عادية', high: 'عالية', urgent: 'عاجلة' },
    due: 'موعد الاستحقاق',
    dueHint: 'اتركه فارغًا لاستخدام المدة المعتادة لهذا النوع.',
    assignee: 'إسناد إلى',
    nobody: 'لا أحد حاليًا',
    usualQueue: 'القائمة المعتادة لهذا النوع',
    optional: '{label} (اختياري)',
    create: 'إنشاء المهمة',
    created: 'أُنشئت المهمة',
    noTypes: 'لا يوجد نوع مهام يمكن إضافته يدويًا',
    noTypesHint: 'يستطيع المسؤول السماح بذلك من إعدادات أنواع المهام.',
    returnToQueue: 'إعادة إلى القائمة',
    returnTitle: 'هل تريد إعادة هذه المهمة إلى قائمتها؟',
    returnBody: 'لن تبقى المهمة لدى {person}، ويمكن لأي شخص في الفريق استلامها.',
    returned: 'أُعيدت المهمة إلى قائمتها',
    openWithdrawals: 'الرد من طلبات سحب السائقين',
    cancel: 'إلغاء',
    errors: {
      forbidden: 'ليس لديك إذن لتعديل المهام.',
      failed: 'تعذّر حفظ المهمة. حاول مرة أخرى.',
      returnFailed: 'تعذّرت إعادة المهمة. ربما تغيّرت، فتحقق منها ثم حاول مجددًا.',
      manual_task_type_not_allowed: 'لم يعد بالإمكان إضافة هذا النوع يدويًا. اختر نوعًا آخر.',
      manual_task_subject_invalid: 'اكتب عنوانًا لا يتجاوز 200 حرف.',
      manual_task_text_too_long: 'الملاحظة أو المرجع أطول من المسموح.',
      manual_task_queue_not_allowed: 'هذه القائمة غير متاحة. اختر قائمة أخرى.',
      manual_task_assignee_forbidden: 'لا يمكن لهذا الشخص استلام المهام هنا. اختر شخصًا آخر.',
      manual_task_due_in_past: 'انقضى موعد الاستحقاق. اختر موعدًا لاحقًا.',
      manual_task_idempotency_conflict: 'سبق إنشاء هذه المهمة ببيانات مختلفة. أغلق النموذج وراجع القائمة.',
    },
  },
};

export default messages;
