// Requests to change a webhook token, in Platform access and on a source.
import type { CatalogShape } from '@/lib/i18n-catalog';
import type English from '../en/token-requests';

const messages: CatalogShape<typeof English> = {
  tokenRequests: {
    title: 'الطلبات',
    changes: 'التغييرات التي تمت',
    ask: 'طلب تغيير الرمز',
    askedBy: 'مقدّم الطلب',
    askedAt: 'وقت الطلب',
    asked: 'مقدّم الطلب',
    approvedBy: 'وافق عليه',
    refusedBy: 'رفضه',
    completedBy: 'أنهاه',
    somebody: 'شخص ما',
    statusLabel: 'الحالة',
    status: {
      pending: 'بانتظار الموافقة',
      approved: 'تمت الموافقة',
      refused: 'مرفوض',
      completed: 'مكتمل',
    },
    reason: 'لماذا يجب تغيير الرمز؟',
    reasonGiven: 'السبب',
    note: 'ملاحظة (مطلوبة عند الرفض)',
    noteGiven: 'الملاحظة',
    chooseSource: 'اختر مصدرًا',
    approve: 'موافقة',
    refuse: 'رفض',
    complete: 'وضع علامة مكتمل',
    openSource: 'فتح المصدر',
    changeNow: 'تغيير الرمز الآن',
    waitForColleague: 'أنت من طلب هذا التغيير، لذلك يجب أن يرد عليه أحد زملائك.',
    nowChange: 'تمت الموافقة. غيّر الرمز الآن، وسيظهر الرمز الجديد مرة واحدة.',
    tokenChanged: 'تغيّر الرمز. ضع علامة مكتمل على الطلب بعد أن يستخدم المُرسِل الرمز الجديد.',
    alreadyOpen: 'يوجد طلب مفتوح لهذا المصدر',
    empty: 'لا توجد طلبات بعد.',
    loadFailed: 'تعذّر تحميل الطلبات',
    done: {
      request: 'أُرسل طلبك للموافقة',
      approve: 'تمت الموافقة على الطلب',
      refuse: 'تم رفض الطلب',
      complete: 'اكتمل الطلب',
    },
    failed: {
      sourceMissing: 'اختر مصدرًا.',
      reasonMissing: 'أدخل السبب.',
      noteMissing: 'أدخل ملاحظة توضح سبب الرفض.',
      ownRequest: 'أنت من طلب هذا التغيير، لذلك يجب أن يرد عليه أحد زملائك.',
      alreadyAnswered: 'سبق الرد على هذا الطلب. أعد تحميل الصفحة.',
      tokenUnchanged: 'لم يتغير الرمز بعد. غيّره أولًا.',
      archived: 'هذا المصدر مؤرشف، لذلك لا يمكن تغيير رمزه.',
      notFound: 'لم يعد هذا الطلب متاحًا. أعد تحميل الصفحة.',
      denied: 'ليس لديك صلاحية لهذا الإجراء.',
      other: 'تعذّر حفظ الطلب. حاول مرة أخرى.',
    },
  },
};

export default messages;
