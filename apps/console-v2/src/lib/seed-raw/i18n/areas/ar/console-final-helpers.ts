// Auth callback, auth session helpers, workflow condition validation, and webhook envelope helpers (#302).
import type { CatalogShape } from '@/lib/i18n-catalog';
import type English from '../en/console-final-helpers';

const messages: CatalogShape<typeof English> = {
  consoleFinal: {
    auth: {
      platformScope: 'المنصة',
      consoleUser: 'مستخدم وحدة التحكم',
      callbackNoSession: 'لم يُرجع رابط تسجيل الدخول جلسة لوحدة التحكم',
      inviteExpired: 'انتهت صلاحية دعوة وحدة التحكم هذه. اطلب من المسؤول إرسال دعوة جديدة.',
      accountSuspended: 'حسابك في وحدة التحكم موقوف. تواصل مع المسؤول.',
      inviteAcceptFailed: 'تعذّر قبول دعوة وحدة التحكم',
    },
    authCallback: {
      unableToComplete: 'تعذّر إكمال تسجيل الدخول',
      failedTitle: 'فشل رابط تسجيل الدخول',
      loadingTitle: 'جارٍ إكمال تسجيل الدخول',
      loadingHint: 'يرجى الانتظار بينما تتحقق وحدة التحكم من جلستك.',
      backToSignIn: 'العودة إلى تسجيل الدخول',
    },
    conditionModel: {
      nestingTooDeep: 'التداخل عميق جدًا (الحد الأقصى {maxDepth}).',
      fieldRequired: 'الحقل مطلوب.',
      valueEmpty: 'القيمة فارغة.',
      numericRequired: 'مطلوب قيمة رقمية.',
      invalidRegex: 'تعبير نمطي غير صالح.',
      notSingleChild: 'يجب أن يحتوي شرط النفي على عنصر فرعي واحد بالضبط.',
      emptyGroup: 'مجموعة فارغة.',
      always: '— دائمًا —',
    },
    webhookEnvelope: {
      noRunYet: 'لم يُنفَّذ أي تشغيل بعد',
      unclassifiedFailure: 'فشل غير مصنّف',
    },
    webhookReplay: {
      inboxEventReference: 'حدث صندوق الوارد {id}',
    },
  },
};

export default messages;
