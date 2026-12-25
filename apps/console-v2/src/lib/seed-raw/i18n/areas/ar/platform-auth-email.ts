// Platform auth email URL policy: Console V2 copy in English and Arabic (issue #302).
import type { CatalogShape } from '@/lib/i18n-catalog';
import type English from '../en/platform-auth-email';

const messages: CatalogShape<typeof English> = {
  platformAuthEmail: {
    copyableUrl: {
      copyUrl: 'نسخ العنوان',
      copyOne: 'نسخ {url}',
    },
    authEmailModule: {
      youDoNotHave: 'ليس لديك إذن لعرض سياسة روابط بريد المصادقة.',
      readOnly: 'للقراءة فقط',
      copyAll: 'نسخ الكل',
      copyRawJson: 'نسخ JSON الخام',
      copySummary: 'نسخ الملخص',
      copyPolicyReference: 'نسخ مسار الملف',
      showRawFile: 'عرض الملف الخام',
      rawFile: 'الملف الخام',
      state: 'الحالة',
      environment: 'البيئة',
      lastChecked: 'آخر فحص',
      lastReviewed: 'آخر مراجعة: {last_audit_at}',
      changedBy: 'يغيّرها',
      releaseProcess: 'عملية الإصدار',
      cannotEdit: 'لا يمكنك تعديل هذه القائمة هنا. تتغيّر مع كل إصدار.',
      callbackTitle: 'بعد تسجيل الدخول',
      callbackHint: 'الصفحة التي يصل إليها المستخدم بعد تسجيل الدخول.',
      redirectTitle: 'الروابط المسموح بها في الرسائل',
      redirectHint: 'لا تفتح رسائل تسجيل الدخول إلا هذه العناوين.',
      emptyHint: 'لا توجد قائمة عناوين لهذه البيئة.',
    },
    status: {
      green: 'تم الفحص',
      yellow: 'تحتاج إلى فحص',
      red: 'لم تجتز الفحص',
      unknown: 'الحالة غير معروفة',
    },
    environments: {
      ci: 'الاختبارات الآلية',
      dev: 'التطوير',
      stg: 'ما قبل الإنتاج',
      prod: 'الإنتاج',
    },
    copy: {
      copied: 'تم النسخ · {label}',
      copyFailed: 'فشل النسخ',
      clipboardUnavailable: 'الحافظة غير متاحة',
      url: 'العنوان',
      allUrls: 'كل العناوين',
      rawPolicyJson: 'JSON الخام للسياسة',
      policyReference: 'مسار الملف',
      policySummary: 'ملخص السياسة',
    },
    summary: {
      sourceFile: 'الملف المصدر: {value}',
      environment: 'البيئة: {value}',
      auditStatus: 'حالة التدقيق: {value}',
      callbackUrls: 'عناوين رد الاستدعاء: {count}',
      redirectUrls: 'عناوين إعادة التوجيه: {count}',
    },
  },
};

export default messages;
