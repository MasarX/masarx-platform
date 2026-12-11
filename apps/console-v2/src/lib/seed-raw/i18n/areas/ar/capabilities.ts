// The permission phrases built from capability names (lib/capabilities).
// The names are the shared label map in @masarx/config, also read by the Next.js apps (#2319).
import capabilityLabelsAr from '@masarx/config/capability-labels/ar';
import type { CatalogShape } from '@/lib/i18n-catalog';
import type English from '../en/capabilities';

const messages: CatalogShape<typeof English> = {
  capabilities: {
    required: 'يلزم إذن {label}',
    requires: 'يتطلب إذن {label}',
    fallback: 'هذا الإجراء',
    fallbackTitle: 'هذا الإجراء',
    or: ' أو ',
    scopeAnd: '{scope} و{requirement}',
    scopeRequired: 'يلزم {scope}',
    scope: {
      platform: 'نطاق المنصة',
      tenant: 'نطاق المستأجر',
      client: 'نطاق العميل',
      sender: 'نطاق المرسل',
      other: 'النطاق المطلوب',
    },
    labels: capabilityLabelsAr,
  },
};

export default messages;
