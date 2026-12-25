const messages = {
  fieldOperations: {
    assign: {
      who: 'الإسناد إلى',
      driverMode: 'سائق لدينا',
      partnerMode: 'شريك',
      driver: 'السائق',
      vehicle: 'المركبة',
      partner: 'الشريك',
      choose: 'اختر…',
      noVehicle: 'بدون مركبة',
      noDrivers: 'لا يوجد سائق نشط لاختياره.',
      noPartners: 'لا يوجد شريك معتمد لاختياره.',
      reason: 'سبب التغيير',
      submit: 'إسناد',
      unnamed: 'بلا اسم',
      choicesFailed: 'تعذّر تحميل السائقين والمركبات والشركاء.',
      choicesDenied: 'ليست لديك صلاحية إسناد عمليات الاستلام.',
      noOrganization: 'اختر مؤسسة أولًا.',
      done: 'أُسندت إلى {name}',
      confirmed: 'تأكّد الإسناد',
      someFailed: 'أُسندت {done} من أصل {total} من الموجات. {reason}',
      errors: {
        driver_required: 'اختر سائقًا.',
        partner_required: 'اختر شريكًا.',
        reason_required: 'اكتب سبب نقل الموجة إلى شريك.',
        partner_disabled: 'سياسة الاستلام لديكم لا تسمح بالشركاء.',
        capacity: 'عدد صناديق الموجة أكبر من سعة هذا الاختيار.',
        driver_unavailable: 'لم يعد هذا السائق نشطًا. اختر سائقًا آخر.',
        vehicle_unavailable: 'لم تعد هذه المركبة نشطة. اختر مركبة أخرى.',
        closed: 'أُغلقت هذه الموجة بالفعل.',
        denied: 'ليست لديك صلاحية إسناد هذه الموجة.',
        unconfirmed: 'أُرسل التغيير ولم يتأكّد حفظه. حدّث القائمة للتحقق.',
        failed: 'لم تُسند الموجة. حاول مرة أخرى.',
      },
    },
    proposal: {
      title: 'السائق يطلب موعد توصيل جديدًا',
      date: 'الموعد المقترح: {date}',
      accept: 'قبول الموعد الجديد',
      accepted: 'نُقل التوصيل إلى {date}',
      errors: {
        denied: 'ليست لديك صلاحية نقل موعد هذا التوصيل.',
        conflict: 'تغيّرت المحطة أو تغيّر الطلب. حدّث القائمة.',
        failed: 'لم يُنقل موعد التوصيل. حاول مرة أخرى.',
      },
    },
    routePlans: {
      selectAll: 'تحديد كل الشحنات',
    },
  },
};

export default messages;
