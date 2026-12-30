import type English from '../en/insights-metrics';
const messages: typeof English = {
  modules: { metricHealth: { eyebrow: 'الرؤى', accent: 'صحّة', plain: 'المقاييس' } },
  insightsMetrics: {
    eyebrow: 'الرؤى',
    titleAccent: 'صحّة',
    titlePlain: 'المقاييس',
    window: 'الساعة الأخيرة',
    tableLabel: 'تجميعات صحّة المقاييس',
    healthy: 'سليم',
    columns: {
      metric: 'المقياس',
      samples: 'العينات',
      p95: 'المئين 95',
      errorRate: 'معدّل الأخطاء',
      status: 'الحالة',
    },
    alert: { warning: 'مراقبة', critical: 'حرج' },
    drawer: {
      title: 'تفاصيل المقياس — {metric}',
      close: 'إغلاق',
      percentiles: 'المئين 50 / 95 / 99',
      window: 'نهاية النافذة',
      scope: 'نطاق المستأجر',
      global: 'المنصّة',
    },
    states: {
      denied: 'ليست لديك صلاحية لعرض صحّة المقاييس.',
      error: 'صحّة المقاييس غير متاحة مؤقتًا.',
      loading: 'جارٍ تحميل صحّة المقاييس…',
      empty: 'لا تتوفر تجميعات مقاييس لهذا النطاق الزمني.',
    },
  },
};
export default messages;
