// Notices about work that went out of date and needs a person.
import type { CatalogShape } from '@/lib/i18n-catalog';
import type English from '../en/upgrade-notice';

const messages: CatalogShape<typeof English> = {
  upgradeNotice: {
    why: 'لماذا؟',
    labelDrafts: {
      count: {
        zero: '{count} مسودات أقدم من التصميم المستخدم',
        one: 'مسودة واحدة أقدم من التصميم المستخدم',
        two: 'مسودتان أقدم من التصميم المستخدم',
        few: '{count} مسودات أقدم من التصميم المستخدم',
        many: '{count} مسودة أقدم من التصميم المستخدم',
        other: '{count} مسودة أقدم من التصميم المستخدم',
      },
      open: 'هذه المسودة أقدم من التصميم المستخدم',
      why: 'بدأ استخدام تصميم ملصقات أحدث بعد إنشاء المسودة. نشر المسودة سيستبدله بالكامل، لذلك أُوقف نشرها. قارنها بالتصميم المستخدم، ثم تابع في مسودة جديدة أو أرشفها.',
      review: 'مراجعة المسودة',
      continue: 'المتابعة في مسودة جديدة',
      continued: 'أنت تعمل الآن في مسودة جديدة، وأُرشفت المسودة القديمة.',
      refused: 'يوجد تصميم ملصقات أحدث قيد الاستخدام. راجع هذه المسودة، ثم تابع في مسودة جديدة.',
    },
    settingsRequest:
      'يوجد تغيير أحدث لهذا الإعداد قيد الاستخدام. ارفض هذا الطلب، ثم أرسل طلبًا جديدًا عند الحاجة.',
  },
};

export default messages;
