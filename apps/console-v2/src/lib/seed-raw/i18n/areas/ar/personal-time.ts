// المنطقة الزمنية للشخص، ومنطقة الأوقات المكتوبة.
import type { CatalogShape } from '@/lib/i18n-catalog';
import type English from '../en/personal-time';

const messages: CatalogShape<typeof English> = {
  personalTime: {
    label: 'المنطقة الزمنية',
    same: 'مثل المؤسسة ({zone})',
    hint: 'تغيّر الأوقات التي تراها فقط. الأوقات التي تكتبها تبقى حسب المنطقة الزمنية للمؤسسة.',
    saved: 'تم حفظ منطقتك الزمنية.',
    failed: 'لم تُحفظ المنطقة الزمنية. حاول مرة أخرى.',
    typed: 'الأوقات هنا حسب {zone}.',
    invalid: 'أدخل تاريخًا ووقتًا صحيحين.',
  },
};
export default messages;
