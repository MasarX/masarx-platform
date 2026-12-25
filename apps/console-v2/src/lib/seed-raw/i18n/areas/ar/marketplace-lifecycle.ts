// Taking an award back, and changing or ending a marketplace contract.
const messages = {
  marketplaceContracts: {
    terms: {
      endedBy: 'أنهته',
      endedByStaff: 'فريقنا',
      endReason: 'سبب الإنهاء',
    },
    milestones: {
      ended: 'انتهى العقد مبكرًا',
    },
    withdrawAward: {
      open: 'سحب الترسية',
      title: 'سحب هذه الترسية؟',
      note: 'لن يتمكن {name} من قبولها بعد ذلك. يُفتح الطلب للعروض من جديد، ويرى الشريك السبب.',
      confirm: 'سحب الترسية',
      done: 'سُحبت الترسية.',
    },
    end: {
      open: 'إنهاء العقد',
      title: 'إنهاء هذا العقد؟',
      note: 'يُلغى العمل غير المنجز ولا تُدفع أي مبالغ. لا يمكن التراجع عن ذلك. ترى الشركة الأخرى السبب.',
      confirm: 'إنهاء العقد',
      done: 'انتهى العقد.',
      disputed: 'يوجد نزاع مفتوح. يمكن إنهاء العقد بعد إغلاقه.',
    },
    change: {
      open: 'طلب تعديل',
      title: 'طلب تعديل',
      note: 'يبقى العقد كما هو حتى توافق الشركة الأخرى.',
      confirm: 'إرسال',
      now: 'الحالي {amount}',
      reason: 'السبب، ويظهر للشركة الأخرى',
      done: 'أُرسل الطلب. بانتظار الشركة الأخرى.',
      pending: 'تعديل بانتظار الرد',
      waiting: 'بانتظار رد الشركة الأخرى.',
      asked: 'طلب تعديل من {name}.',
      price: 'السعر: من {from} إلى {to}',
      priceNew: 'السعر: {to}',
      approve: 'موافقة',
      reject: 'رفض',
      withdraw: 'سحب الطلب',
      answered: {
        approve: 'عُدّل العقد.',
        reject: 'رُفض التعديل.',
        withdraw: 'سُحب طلب التعديل.',
      },
    },
    errors: {
      reason_required: 'اكتب السبب.',
      amount_invalid: 'هذا السعر غير صالح. يجب أن يكون أكبر من صفر.',
      change_empty: 'غيّر السعر أو الملاحظات أولًا.',
      contract_not_active: 'لم يعد هذا العقد ساريًا، فلا يمكن تعديله أو إنهاؤه.',
      change_already_pending: 'يوجد تعديل آخر بانتظار الرد. أكمله أولًا.',
      change_not_pending: 'تم الرد على هذا التعديل أو استُبدل. راجع العقد من جديد.',
      change_not_yours_to_answer: 'هذا الرد من حق الشركة الأخرى.',
      award_not_found: 'لم نعثر على هذه الترسية.',
      award_not_pending: 'رد الشريك على هذه الترسية، فلا يمكن سحبها.',
    },
  },
  marketplaceRequests: {
    join: {
      declined: 'رُفض طلبك الأخير. يمكنك إرسال طلب جديد.',
    },
    history: {
      awardWithdrawn: 'سُحبت الترسية من {name}',
    },
    status: {
      contract: {
        materialized: 'جاهز للبدء',
      },
    },
    errors: {
      offer_not_open: 'سُحب هذا العرض أو تم الرد عليه أو انتهت مدته. يمكن للشريك إرسال عرض جديد.',
      amount_invalid: 'هذا السعر غير صالح. يجب أن يكون أكبر من صفر.',
      award_changed: 'تغيّرت هذه الترسية أثناء اطلاعك عليها. أغلق النافذة وراجع السعر من جديد.',
      request_not_publishable: 'يمكن نشر المسودات فقط. أعد تحميل الصفحة لمعرفة حالة هذا الطلب.',
      work_package_not_open: 'انتهى هذا العمل أو أُلغي.',
      participant_suspended: 'أُوقفت شركتك عن العمل كشريك. تواصل مع الدعم للمتابعة.',
      participant_rejected: 'رُفض انضمام شركتك كشريك. تواصل مع الدعم للمتابعة.',
      participant_not_approved: 'ما زالت شركتك بانتظار الموافقة.',
    },
  },
  networkLabels: {
    marketplace_award_status: {
      revoked: 'مسحوبة',
    },
    marketplace_event_type: {
      award: {
        withdrawn: 'سحب ترسية',
      },
      contract: {
        terminated: 'إنهاء عقد',
        change_proposed: 'طلب تعديل عقد',
        change_accepted: 'قبول تعديل عقد',
        change_rejected: 'رفض تعديل عقد',
        change_withdrawn: 'سحب طلب تعديل عقد',
        change_lapsed: 'إغلاق طلب تعديل عقد بعد إنجاز العمل',
      },
    },
  },
};

export default messages;
