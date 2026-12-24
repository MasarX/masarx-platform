// Test webhook intake, credentials, inbound requests, sources and API request intake.
import type { CatalogShape } from '@/lib/i18n-catalog';
import type English from '../en/integrations-intake-screens';

const messages: CatalogShape<typeof English> = {
  intakeScreens: {
    stepPicker: 'خطوة الاستقبال',
    currentStep: '{action}، الخطوة الحالية',
    webhookTest: {
      setup: 'إعداد الاختبار',
      waysToTest: 'طرق الاختبار',
      checkPlugin: 'فحص الإضافة',
      sendRealTest: 'إرسال اختبار حقيقي',
      result: 'النتيجة',
      copyAsCurl: 'نسخ كأمر cURL',
      curlCopied: 'تم النسخ. أضف العنوان والرمز والمفاتيح الخاصة بك.',
      curlNotCopied: 'تعذّر النسخ. منعه المتصفح.',
      openInbound: 'فتح الطلبات الواردة',
      anyAnswer: 'أي نتيجة',
      repeatKeyAndSignature: 'مفتاح عدم التكرار والتوقيع',
      replayInbox: 'إعادة تشغيل الوارد',
      replayPluginCheck: 'إعادة فحص الإضافة',
      webhookSource: 'مصدر Webhook',
      pending: 'بانتظار التأكيد',
      none: 'لا يوجد',
      notSent: 'لم يُرسل',
      statusOk: 'سليم',
      statusNeedsAttention: 'يحتاج إلى انتباه',
      errors: {
        repeatKeyNotUuid: 'يجب أن يكون هذا المفتاح بصيغة UUID. أنشئ مفتاحًا جديدًا قبل الإرسال.',
        repeatTokenGone: 'لم يعد الرمز الأخير محفوظًا هنا. الصق رمز مصدر أولاً.',
        tokenRequired: 'الصق رمز مصدر لإرسال اختبار حقيقي.',
      },
      outcomes: {
        accepted: 'مقبول',
        succeeded: 'نجح',
        failed: 'فشل',
        pending: 'قيد الانتظار',
        processing: 'قيد المعالجة',
        failedMissingShipment: 'فشل، لم تُؤكَّد شحنة',
        authRejected: 'رُفضت المصادقة',
        duplicateReplayed: 'أُعيد تشغيل طلب مكرر',
        terminalFailure: 'فشل نهائي',
        failurePreserved: 'تم الاحتفاظ بالفشل النهائي',
        replayQueued: 'إعادة التشغيل في قائمة الانتظار',
        replayReceived: 'وصل تأكيد إعادة التشغيل',
      },
      steps: {
        unnamed: 'خطوة',
        verifySignature: 'التوقيع',
        parsePayload: 'صيغة الرسالة',
        applyMapping: 'مطابقة الحقول',
        validateSchema: 'القواعد',
        bindWorkflow: 'سير العمل',
        respond: 'الرد',
      },
      toasts: {
        duplicateReplayed: 'أعاد المستقبِل تشغيل طلب مكرر',
        shipmentCreated: 'أنشأ المستقبِل الشحنة {value}',
        authRejected: 'رفض المستقبِل المصادقة',
        failed: 'فشل طلب المستقبِل',
        noShipment: 'انتهى المستقبِل دون شحنة مؤكدة',
        queued: 'الطلب في قائمة انتظار المستقبِل. تأكيد الشحنة قيد الانتظار.',
      },
    },
  },
};

export default messages;
