// List views, joined columns and drawer copy of the customer screens (clients, senders, recipients).
const messages = {
  customerViews: {
    all: 'الكل',
    notActive: 'غير نشط',
    empty: 'لا يوجد شيء في هذا العرض',
    clients: {
      label: 'عروض العملاء',
      contractEnding: 'عقود تنتهي قريبًا',
      contractEnded: 'عقود منتهية',
      endsSoon: 'ينتهي قريبًا',
      ended: 'منتهٍ',
      openEnded: 'بلا تاريخ انتهاء',
      activeShipments: 'الشحنات النشطة',
      senders: 'المرسلون',
      recipients: 'المستلمون',
      deliveryWindowStart: 'بداية فترة التوصيل',
      deliveryWindowEnd: 'نهاية فترة التوصيل',
    },
    senders: {
      label: 'عروض المرسلين',
      createdBySystem: 'أنشأه النظام',
      createdBy: 'أنشأه',
      system: 'النظام',
      person: 'شخص',
      systemDetail: 'النظام، عند وصول أول شحنة',
      recreate: 'إعادة الإنشاء عند الحذف',
      activeShipments: 'الشحنات النشطة',
      lastShipment: 'آخر شحنة',
    },
    recipients: {
      label: 'عروض المستلمين',
      phoneProblem: 'مشكلة في الهاتف',
      phoneCheck: 'فحص الهاتف',
      quietHours: 'فترة الهدوء',
      quietRange: 'من {from} إلى {to}',
      quietFrom: 'من {from}',
      quietTo: 'حتى {to}',
      quietNone: 'لا يوجد',
    },
  },
};
export default messages;
