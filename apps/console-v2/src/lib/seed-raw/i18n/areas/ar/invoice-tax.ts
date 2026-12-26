// VAT numbers, and an invoice as a document.
import type { CatalogShape } from '@/lib/i18n-catalog';
import type English from '../en/invoice-tax';

const messages: CatalogShape<typeof English> = {
  invoiceTax: {
    tab: 'الفاتورة',
    title: 'فاتورة',
    print: 'طباعة أو حفظ بصيغة PDF',
    draftNote: 'تُضاف الأرقام الضريبية عند إرسال الفاتورة.',
    from: 'من',
    to: 'إلى',
    vatNumber: 'الرقم الضريبي',
    issued: 'تاريخ الإصدار {date}',
    due: 'تاريخ الاستحقاق {date}',
    period: 'الفترة {period}',
    beforeVat: 'المبلغ قبل الضريبة',
    vat: 'ضريبة القيمة المضافة',
    total: 'الإجمالي',
    saved: 'تم حفظ الرقم الضريبي. تحتفظ الفواتير المرسلة سابقًا بالرقم القديم.',
    invalid: 'هذا الرقم الضريبي غير صالح.',
    saveFailed: 'لم يُحفظ الرقم الضريبي. حاول مرة أخرى.',
  },
};

export default messages;
