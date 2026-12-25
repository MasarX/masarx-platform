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
      linkForAnotherAccount: 'هذا الرابط لحساب مختلف. سجّل الخروج من وحدة التحكم، ثم افتح الرابط مرة أخرى.',
    },
    authCallback: {
      unableToComplete: 'تعذّر إكمال تسجيل الدخول',
      failedTitle: 'فشل رابط تسجيل الدخول',
      loadingTitle: 'جارٍ إكمال تسجيل الدخول',
      loadingHint: 'يرجى الانتظار بينما تتحقق وحدة التحكم من جلستك.',
      backToSignIn: 'العودة إلى تسجيل الدخول',
      confirmTitle: 'تأكيد حسابك',
      confirmHint: 'سيسجّل هذا الرابط دخولك باسم {email}. تابع فقط إذا كان هذا حسابك.',
      confirmAction: 'تسجيل الدخول',
      confirmCancel: 'إلغاء',
      linkExpired:
        'انتهت صلاحية هذا الرابط أو سبق استخدامه. اطلب من المسؤول رابطًا جديدًا، أو سجّل الدخول مرة أخرى.',
    },
    setPassword: {
      title: 'تعيين كلمة مرور جديدة',
      intro: 'سُجّل خروجك من كل الأجهزة. اختر كلمة مرور جديدة للحساب {email}.',
      introNoEmail: 'سُجّل خروجك من كل الأجهزة. اختر كلمة مرور جديدة لحسابك.',
      newPassword: 'كلمة المرور الجديدة',
      confirmPassword: 'أعد كتابة كلمة المرور الجديدة',
      rule: 'استخدم {min} حرفًا على الأقل.',
      tooLong: 'كلمة المرور هذه طويلة جدًا. اختر كلمة أقصر.',
      mismatch: 'كلمتا المرور غير متطابقتين.',
      save: 'حفظ كلمة المرور',
      saving: 'جارٍ الحفظ…',
      weak: 'كلمة المرور هذه سهلة التخمين. اختر كلمة أخرى.',
      same: 'اختر كلمة مرور لم تستخدمها هنا من قبل.',
      expired: 'انتهت صلاحية هذا الرابط. اطلب من المسؤول رابطًا جديدًا.',
      network: 'تعذّر الوصول إلى الخادم. تحقق من اتصالك وحاول مرة أخرى.',
      failed: 'لم تُحفظ كلمة المرور. حاول مرة أخرى.',
      doneTitle: 'حُفظت كلمة المرور الجديدة',
      doneHint: 'سجّل الدخول بها أينما تعمل. للسائقين: افتح تطبيق السائق.',
      openConsole: 'تسجيل الدخول إلى وحدة التحكم',
      openPortal: 'فتح البوابة',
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
