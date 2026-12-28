// Remaining shared Console V2 components localization (#302).
import type { CatalogShape } from '@/lib/i18n-catalog';
import type English from '../en/components-remaining';

const messages: CatalogShape<typeof English> = {
  componentsRemaining: {
    weekdays: {
      mon: 'الاثنين',
      tue: 'الثلاثاء',
      wed: 'الأربعاء',
      thu: 'الخميس',
      fri: 'الجمعة',
      sat: 'السبت',
      sun: 'الأحد',
    },
    capacityGauge: {
      defaultLabel: 'السعة',
      valueText: 'المستخدم {used} من {total} ({pct}%)',
    },
    coverageHeatmap: {
      gridLabel: 'التغطية حسب اليوم والساعة',
      cellLabel: '{day} {hour}:00 · تشبّع {pct}%',
    },
    errorBoundary: {
      title: 'حدث خطأ غير متوقع',
      fallbackMessage: 'حدث خطأ غير متوقع. تم إشعار الفريق المختص.',
      referenceLabel: 'الرقم المرجعي:',
      tryAgain: 'حاول مرة أخرى',
    },
    kvGrid: {
      clickToEdit: 'انقر للتعديل',
    },
    maintenanceCalendar: {
      gridLabel: 'جدول نوافذ الصيانة، 7 أيام في 24 ساعة',
      windowAria: '{title}، {range}',
    },
    mapBackdrop: {
      operatorMessage: {
        invalidBounds: 'حدّد نطاق خريطة افتراضيًا صالحًا قبل فتح الخريطة.',
        proprietaryProvider: 'استخدم مزوّد خرائط مجانيًا ومفتوحًا ومعتمدًا قبل فتح هذه الخريطة.',
        attributionRequired: 'اعرض إسناد المصدر المطلوب لخرائط الشوارع المفتوحة قبل فتح هذه الخريطة.',
        secureTileSource: 'استخدم مصدر بلاطات خرائط آمنًا ومعتمدًا قبل فتح هذه الخريطة.',
        validTileSource: 'حدّد مصدر بلاطات خرائط صالحًا قبل فتح هذه الخريطة.',
        checkMapSetup: 'تحقّق من إعداد الخريطة قبل فتح هذه الخريطة.',
      },
    },
    modal: {
      defaultTitle: 'نافذة حوار',
    },
    timelineLog: {
      labelsNotConfigured: 'تسميات الخط الزمني غير مهيأة.',
      eventDetails: 'تفاصيل {type}',
      buckets: {
        today: 'اليوم',
        yesterday: 'أمس',
        this_week: 'هذا الأسبوع',
        earlier: 'سابقًا',
      },
    },
  },
};

export default messages;
