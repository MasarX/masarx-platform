// Platform configuration and scope ladder: Console V2 copy in English and Arabic (issue #302).
import type { CatalogShape } from '@/lib/i18n-catalog';
import type English from '../en/platform-config';

const messages: CatalogShape<typeof English> = {
  platformConfig: {
    scopeBox: {
      inherit: 'من المستوى الأعلى',
      resolvedFrom: 'المصدر: {resolved_from}',
    },
    resolvedValuePanel: {
      largeSavedPolicyValue: 'ما الذي يحتويه',
    },
    compareScopesBody: {
      resolvesTheSameSetting: 'القيمة التي يحصل عليها كل مستوى. المستوى الأدنى يحل محل الأعلى.',
    },
    configModule: {
      compareScopes: 'مقارنة المستويات · {category}',
      close: 'إغلاق',
      compareScopesFailed: 'فشلت مقارنة المستويات',
      requestSettingsChange: 'طلب تغيير',
      changePreviewReady: 'معاينة التغيير جاهزة',
      changeRequestSubmitted: 'تم إرسال طلب التغيير',
      changePreviewCouldNot: 'تعذّر إعداد معاينة التغيير. راجع تفاصيل الإعداد وحاول مرة أخرى.',
      settingApplied: 'تم تطبيق الإعداد',
      settingCouldNotBe: 'تعذّر تطبيق الإعداد. راجع تفاصيل الإعداد وحاول مرة أخرى.',
      platform: 'المنصة',
      youDoNotHave: 'ليس لديك إذن لعرض الإعدادات.',
      compareScopes2: 'مقارنة المستويات',
      requestChange: 'طلب تغيير',
      approvalRequired: 'يتطلب اعتمادًا',
      noSettingsCategoriesRegistered: 'لا توجد إعدادات بعد.',
      setting: 'الإعداد',
      schemaIdServerSide: 'المخطط',
      autoApply: 'يُطبّق فورًا',
      scopes: 'يمكن ضبطه على مستوى: {value}',
      theSavedPolicySource: 'المستوى الذي تأتي منه هذه القيمة مفقود.',
      openPolicyHistory: 'السجل',
      overrideReplaces: '{resolved_from} يحل محل {override_of}',
      resolvedValue: 'القيمة المستخدمة',
      scopeLadder: 'من يقرر',
      titleAccent: 'الإعدادات',
      settingsList: 'قائمة الإعدادات',
      searchSettings: 'البحث في الإعدادات',
      noSettingsMatch: 'لا يوجد إعداد يطابق البحث.',
      settingCouldNotLoad: 'تعذّر تحميل هذا الإعداد.',
      valueHidden: 'هذه القيمة مخفية عن دورك.',
    },
  },
};

export default messages;
