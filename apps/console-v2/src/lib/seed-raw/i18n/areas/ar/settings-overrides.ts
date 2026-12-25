// Going back to the default of a setting.
import type { CatalogShape } from '@/lib/i18n-catalog';
import type English from '../en/settings-overrides';

const messages: CatalogShape<typeof English> = {
  settingsOverrides: {
    useDefault: 'استخدام الافتراضي',
    reason: 'السبب',
    send: 'إرسال للموافقة',
    approvalHint: 'يجب أن يوافق أحد زملائك أولًا. لن يتغير شيء قبل ذلك.',
    clientUpdates: 'يُزال الإعداد الخاص بهذا العميل، ويُستخدم الإعداد الافتراضي من الآن.',
    allWorkflows: 'إزالة كل الاختيارات الخاصة هنا',
    workflows:
      'تُزال كل الاختيارات المحددة هنا، بما فيها الخطوات المفعّلة أو الموقوفة، وتعود مسارات العمل المحددة في المستوى الأعلى.',
    done: {
      removed: 'عاد استخدام الإعداد الافتراضي',
      requested: 'أُرسل للموافقة. لن يتغير شيء حتى تتم الموافقة.',
      not_set: 'الإعداد الافتراضي مستخدم بالفعل',
    },
    failed: {
      reasonMissing: 'أدخل السبب.',
      inUse: 'ما زالت طلبات مستلمة تشير إلى هذا الإعداد، لذلك لا يمكن إزالته. غيّر قيمه بدلًا من ذلك.',
      notRemovable: 'لا يوجد إعداد افتراضي يمكن الرجوع إليه.',
      changed: 'تغيّر هذا الإعداد بعد إرسال الطلب. ارفض الطلب القديم، ثم أرسل طلبًا جديدًا عند الحاجة.',
      denied: 'ليست لديك صلاحية لإجراء هذا التغيير.',
      other: 'تعذّرت إزالة الإعداد ولم يتغير شيء. حاول مرة أخرى.',
    },
  },
};

export default messages;
