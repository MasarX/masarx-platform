// The organization profile form: name, language, colours and logo.
import type { CatalogShape } from '@/lib/i18n-catalog';
import type English from '../en/organization-profile';

const messages: CatalogShape<typeof English> = {
  organizationProfile: {
    name: 'الاسم',
    nameNeeded: 'أدخل الاسم.',
    language: 'اللغة',
    english: 'الإنجليزية',
    arabic: 'العربية',
    primaryColor: 'اللون الأساسي',
    secondaryColor: 'اللون الثانوي',
    pickColor: '{color}: اختيار',
    colorInvalid: 'اكتب # ثم ستة أحرف أو أرقام، مثل #0F766E.',
    logo: 'الشعار',
    logoHint: 'صورة PNG أو JPEG أو WebP، بحد أقصى 5 ميغابايت.',
    logoPreview: 'معاينة الشعار',
    logoPreviewFailed: 'الشعار محفوظ، لكن يتعذّر عرضه الآن.',
    logoType: 'اختر صورة بصيغة PNG أو JPEG أو WebP.',
    logoSize: 'اختر صورة لا يتجاوز حجمها 5 ميغابايت.',
    logoUnreadable: 'تعذّرت قراءة هذه الصورة. اختر صورة أخرى.',
    save: 'حفظ',
    saving: 'جارٍ الحفظ',
    saved: 'تم حفظ الملف التعريفي · {name}',
    loadFailed: 'تعذّر تحميل الملف التعريفي.',
    forbidden: 'لا يمكنك تعديل هذه المؤسسة.',
    saveFailed: 'لم يُحفظ الملف التعريفي. حاول مرة أخرى.',
    saveUnconfirmed: 'تعذّر التأكد من الحفظ. أعد تحميل الصفحة وتحقّق قبل المحاولة مجددًا.',
  },
};

export default messages;
