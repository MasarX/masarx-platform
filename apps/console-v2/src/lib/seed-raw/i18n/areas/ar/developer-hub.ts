import shared from '../../../../../../../shared/i18n/developer-ar.json';
export default {
  developerHub: {
    ...shared,
    titleAccent: 'مركز',
    titlePlain: 'المطوّرين',
    integrationsDenied: 'ليست لديك صلاحية integrations.read لهذه المؤسسة.',
    failures: 'الإخفاقات',
    enabled: 'مفعّل',
    disabled: 'معطّل',
    empty: 'لا توجد سجلات',
    cards: { ...shared.cards, logs: 'سجل الطلبات', integrations: 'صحة التكاملات' },
  },
};
