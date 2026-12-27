// Cancelling and returning, when a client or a sender asks for it in the portal.
const messages = {
  changeStops: {
    types: { cancel: 'إلغاء الشحنة', return: 'إرجاع الشحنة' },
    client: 'العميل، من البوابة',
    why: 'سبب الطلب',
    noReason: 'لم يُذكر سبب.',
    effect: {
      cancel: 'الموافقة تلغي الشحنة.',
      return: 'الموافقة تنشئ شحنة إرجاع إلى المرسل.',
    },
    done: {
      cancel: 'تمت الموافقة وأُلغيت الشحنة.',
      return: 'تمت الموافقة وأُنشئ الإرجاع.',
    },
    refusal: {
      shipment_write_required: 'يمكنك رفض هذا الطلب، أما الموافقة فلمن يملك صلاحية تعديل الشحنات فقط.',
      shipment_status_not_allowed: 'تقدّمت الشحنة إلى مرحلة أخرى، ولم يعد هذا ممكنًا.',
      shipment_delete_window_expired: 'انتهى الوقت المسموح لإلغاء هذه الشحنة.',
      shipment_return_already_open: 'لهذه الشحنة إرجاع مفتوح بالفعل.',
      shipment_return_already_completed: 'أُرجعت هذه الشحنة من قبل.',
      operation_not_finished: 'لم يكتمل التغيير بعد. ما زال الطلب مفتوحًا، حاول بعد قليل.',
      request_closed: 'أُغلق هذا الطلب دون قرار، فلا يمكن البت فيه الآن.',
    },
  },
};
export default messages;
