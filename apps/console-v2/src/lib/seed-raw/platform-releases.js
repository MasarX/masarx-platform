// platform-releases.js: demo release notes. Mirrors public.platform_releases as api.list_releases_v1 returns it to
// platform staff (supabase/migrations/20261225114800_platform_releases_v1.sql), with the lookups of that migration.
import { lookups } from './lookups.js';

Object.assign(lookups, {
  release_status: [
    { value: 'draft', label: 'Draft', tone: 'warn', rank: 10, metadata: { label_ar: 'مسودة' } },
    { value: 'published', label: 'Published', tone: 'good', rank: 20, metadata: { label_ar: 'منشور' } },
    { value: 'archived', label: 'Archived', tone: 'neutral', rank: 30, metadata: { label_ar: 'مؤرشف' } },
  ],
  release_change_kind: [
    { value: 'new', label: 'New', tone: 'good', rank: 10, metadata: { label_ar: 'جديد' } },
    { value: 'improved', label: 'Improved', tone: 'info', rank: 20, metadata: { label_ar: 'تحسين' } },
    { value: 'fixed', label: 'Fixed', tone: 'neutral', rank: 30, metadata: { label_ar: 'إصلاح' } },
    { value: 'security', label: 'Security', tone: 'warn', rank: 40, metadata: { label_ar: 'أمان' } },
    { value: 'action', label: 'Action needed', tone: 'danger', rank: 50, metadata: { label_ar: 'يتطلب إجراء' } },
  ],
  release_area: [
    { value: 'console', label: 'Console', rank: 10, metadata: { label_ar: 'لوحة التحكم', customer_visible: false } },
    { value: 'portal', label: 'Portal', rank: 20, metadata: { label_ar: 'البوابة', customer_visible: true } },
    { value: 'driver_app', label: 'Driver app', rank: 30, metadata: { label_ar: 'تطبيق السائق', customer_visible: false } },
    { value: 'tracking', label: 'Tracking page', rank: 40, metadata: { label_ar: 'صفحة التتبع', customer_visible: true } },
    { value: 'api', label: 'API and integrations', rank: 50, metadata: { label_ar: 'الواجهة البرمجية والتكاملات', customer_visible: true } },
  ],
});

export const platform_releases = [
  {
    id: 'rel_1_5_0',
    version: '1.5.0',
    title: 'Pickup waves',
    title_ar: '',
    summary: '',
    summary_ar: '',
    status: 'draft',
    changes: [
      {
        kind: 'new',
        area: 'console',
        title: 'Pickup waves assign drivers for you',
        title_ar: '',
        body: '',
        body_ar: '',
        flag_key: 'pickup_wave_auto_assign',
      },
    ],
    published_at: null,
    created_at: '2026-04-26T08:00:00Z',
    updated_at: '2026-04-26T08:00:00Z',
  },
  {
    id: 'rel_1_4_0',
    version: '1.4.0',
    title: 'Faster dispatch',
    title_ar: 'توزيع أسرع',
    summary: 'Plan and send routes from one screen.',
    summary_ar: 'خطّط المسارات وأرسلها من شاشة واحدة.',
    status: 'published',
    changes: [
      {
        kind: 'new',
        area: 'console',
        title: 'One dispatch screen',
        title_ar: 'شاشة توزيع واحدة',
        body: 'Routes, drivers and stops are together.',
        body_ar: 'المسارات والسائقون والمحطات في مكان واحد.',
        flag_key: 'unified_dispatch_v2',
      },
      {
        kind: 'fixed',
        area: 'portal',
        title: 'Labels print in the right order',
        title_ar: 'تُطبع الملصقات بالترتيب الصحيح',
        body: '',
        body_ar: '',
        flag_key: null,
      },
    ],
    published_at: '2026-04-22T09:00:00Z',
    created_at: '2026-04-21T09:00:00Z',
    updated_at: '2026-04-22T09:00:00Z',
  },
];
