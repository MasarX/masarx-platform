// Account page: data export, support visits and closing the account.
import type { CatalogShape } from '@/lib/i18n-catalog';
import type English from '../en/platform-account';

const messages: CatalogShape<typeof English> = {
  platformAccount: {
    eyebrow: 'المنصّة',
    title: 'الحساب',
    tenantOnly: 'هذه الصفحة لأعضاء المنظّمات.',
    loadFailed: 'تعذّر تحميل الحساب',
    export: {
      title: 'بياناتك',
      rows: {
        zero: 'لا توجد صفوف',
        one: 'صف واحد',
        two: 'صفّان',
        few: '{count} صفوف',
        many: '{count} صفًا',
        other: '{count} صف',
      },
      downloadAll: 'تنزيل الكل',
      downloadCsv: 'تنزيل CSV',
      downloadCsvFor: 'تنزيل {name} بصيغة CSV',
      progress: 'جارٍ تجهيز {name}: {done} من {total}',
      cancel: 'إلغاء',
      cancelled: 'أُلغي التنزيل',
      failed: 'تعذّر تنزيل {name}. لم يُحفظ أي ملف. حاول مرة أخرى.',
      done: 'التنزيل جاهز',
      last: 'آخر تنزيل: {when}',
      needsManage: 'اطلب من أحد المسؤولين تنزيل البيانات أو إغلاق الحساب.',
    },
    datasets: {
      organization: 'المنظّمة',
      users: 'المستخدمون',
      clients: 'العملاء',
      senders: 'المُرسلون',
      recipients: 'المُستلمون',
      addresses: 'العناوين',
      shipments: 'الشحنات',
      scan_events: 'عمليات المسح',
      tasks: 'المهام',
      route_runs: 'رحلات التوصيل',
      support_cases: 'حالات الدعم',
      billing_invoices: 'الفواتير',
    },
    support: {
      title: 'وصول الدعم',
      none: 'لم يدخل دعم مَسار إكس إلى هذا الحساب.',
    },
    close: {
      title: 'إغلاق الحساب',
      hint: {
        zero: 'يُغلق الحساب فورًا، فنزّل بياناتك أولًا.',
        one: 'يبقى الحساب مفتوحًا يومًا واحدًا لتنزيل بياناتك أو للتراجع.',
        two: 'يبقى الحساب مفتوحًا يومين لتنزيل بياناتك أو للتراجع.',
        few: 'يبقى الحساب مفتوحًا {count} أيام لتنزيل بياناتك أو للتراجع.',
        many: 'يبقى الحساب مفتوحًا {count} يومًا لتنزيل بياناتك أو للتراجع.',
        other: 'يبقى الحساب مفتوحًا {count} يوم لتنزيل بياناتك أو للتراجع.',
      },
      action: 'إغلاق الحساب',
      closing: 'سيُغلق هذا الحساب في {date}.',
      keep: 'الاحتفاظ بحسابي',
      keepHint: 'يبقى الحساب مفتوحًا ولا يتغيّر شيء.',
      scheduled: 'تمت جدولة إغلاق الحساب',
      kept: 'سيبقى الحساب مفتوحًا',
    },
  },
};

export default messages;
