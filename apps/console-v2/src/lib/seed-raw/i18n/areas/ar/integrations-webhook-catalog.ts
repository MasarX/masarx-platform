import type { CatalogShape } from '@/lib/i18n-catalog';
import type English from '../en/integrations-webhook-catalog';

const messages: CatalogShape<typeof English> = {
  integrationsWebhookCatalog: {
    title: 'دليل وجهات الويب هوك',
    summary: 'أدر نقاط نهاية المستأجر والعميل والاشتراكات وفحوصات الاسترداد من مكان واحد.',
    eventSchemas: 'مخططات الأحداث ذات الإصدارات',
    testEvent: 'إرسال حدث اختبار',
    circuit: {
      closed: 'سليم',
      disabled: 'معطّل تلقائيًا',
      half_open: 'فحص الاسترداد',
    },
    state: 'حالة قاطع الدائرة',
  },
};

export default messages;
