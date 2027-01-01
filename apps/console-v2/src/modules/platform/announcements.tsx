import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useActiveAnnouncements } from '@/lib/useActiveAnnouncements';
import { useState } from 'react';
import { PageHeader } from '@/components/PageHeader';
import { Button } from '@/components/Button';
import { StateView } from '@/components/StateView';
import { useI18n } from '@/lib/i18n';
import { CAP } from '@/lib/capabilities';
import { useIdentity } from '@/lib/identity';
import * as api from '@/lib/api';
const PRODUCTS = ['console', 'portal', 'fieldops'] as const;
type Kind = 'announcement' | 'maintenance';
type Draft = {
  kind: Kind;
  organization_id: string;
  title_en: string;
  title_ar: string;
  body_en: string;
  body_ar: string;
  severity: 'info' | 'warning' | 'critical';
  starts_at: string;
  ends_at: string;
  timezone: string;
  products: string[];
  roles: string;
  requires_ack: boolean;
  auto_clear: boolean;
};
const emptyDraft = (): Draft => ({
  kind: 'announcement',
  organization_id: '',
  title_en: '',
  title_ar: '',
  body_en: '',
  body_ar: '',
  severity: 'info',
  starts_at: '',
  ends_at: '',
  timezone: 'UTC',
  products: [...PRODUCTS],
  roles: '',
  requires_ack: false,
  auto_clear: true,
});
function toIso(value: string): string {
  return value ? new Date(value.endsWith('Z') ? value : `${value}:00Z`).toISOString() : '';
}
export function AnnouncementsModule() {
  const identity = useIdentity();
  const tenant = identity.isTenantUser() && identity.user.organization_id;
  if (!identity.hasCapability(CAP.SYSTEM_WRITE) || (!identity.isPlatformUser() && !tenant)) {
    return <StateView kind="denied" capability={CAP.SYSTEM_WRITE} />;
  }
  return <AnnouncementEditor organizationId={tenant || null} />;
}

function AnnouncementEditor({ organizationId }: { organizationId: string | null }) {
  const { locale, t } = useI18n();
  const client = useQueryClient();
  const [draft, setDraft] = useState<Draft>(emptyDraft);
  const query = useActiveAnnouncements('console');
  const save = useMutation({
    mutationFn: async () => {
      const args = {
        organization_id: organizationId ?? (draft.organization_id || null),
        title_en: draft.title_en,
        title_ar: draft.title_ar,
        body_en: draft.body_en,
        body_ar: draft.body_ar,
        severity: draft.severity,
        starts_at: toIso(draft.starts_at),
        ends_at: draft.ends_at ? toIso(draft.ends_at) : null,
        timezone: draft.timezone,
        audience: {
          products: draft.products,
          roles: draft.roles
            .split(',')
            .map((v) => v.trim())
            .filter(Boolean),
        },
        requires_ack: draft.requires_ack,
        auto_clear: draft.auto_clear,
      };
      return draft.kind === 'maintenance'
        ? api.ui_maintenance_window_upsert_v1(args)
        : api.ui_platform_announcement_upsert_v1(args);
    },
    onSuccess: () => {
      setDraft(emptyDraft());
      void client.invalidateQueries({ queryKey: ['active-announcements'] });
    },
  });
  const set = <K extends keyof Draft>(key: K, value: Draft[K]) =>
    setDraft((current) => ({ ...current, [key]: value }));
  const canPublish =
    draft.title_en.trim() &&
    draft.title_ar.trim() &&
    draft.body_en.trim() &&
    draft.body_ar.trim() &&
    draft.products.length > 0 &&
    draft.starts_at &&
    (draft.kind === 'announcement' || draft.ends_at);
  return (
    <div className="page" dir={locale === 'ar' ? 'rtl' : 'ltr'}>
      <PageHeader eyebrow={t('announcements.eyebrow')} titleAccent={t('announcements.title')} />
      <div style={{ display: 'grid', gap: 16, maxWidth: 900 }}>
        <section className="card" style={{ padding: 16 }} data-testid="announcement-editor">
          <h2 style={{ marginTop: 0, fontSize: 16 }}>{t('announcements.newTitle')}</h2>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              if (canPublish && !save.isPending) save.mutate();
            }}
            style={{ display: 'grid', gap: 10 }}
          >
            <div className="form-grid form-grid--2">
              <label>
                {t('announcements.kind')}
                <select value={draft.kind} onChange={(e) => set('kind', e.target.value as Kind)}>
                  <option value="announcement">{t('announcements.announcement')}</option>
                  <option value="maintenance">{t('announcements.maintenance')}</option>
                </select>
              </label>
              <label>
                {t('announcements.severity')}
                <select
                  value={draft.severity}
                  onChange={(e) => set('severity', e.target.value as Draft['severity'])}
                >
                  <option value="info">{t('announcements.info')}</option>
                  <option value="warning">{t('announcements.warning')}</option>
                  <option value="critical">{t('announcements.critical')}</option>
                </select>
              </label>
            </div>
            {!organizationId && (
              <label>
                {t('announcements.organization')}
                <input
                  value={draft.organization_id}
                  onChange={(e) => set('organization_id', e.target.value)}
                />
              </label>
            )}
            <div className="form-grid form-grid--2">
              <label>
                {t('announcements.titleEn')}
                <input required value={draft.title_en} onChange={(e) => set('title_en', e.target.value)} />
              </label>
              <label>
                {t('announcements.titleAr')}
                <input
                  required
                  dir="rtl"
                  value={draft.title_ar}
                  onChange={(e) => set('title_ar', e.target.value)}
                />
              </label>
            </div>
            <div className="form-grid form-grid--2">
              <label>
                {t('announcements.bodyEn')}
                <textarea
                  required
                  rows={3}
                  value={draft.body_en}
                  onChange={(e) => set('body_en', e.target.value)}
                />
              </label>
              <label>
                {t('announcements.bodyAr')}
                <textarea
                  required
                  dir="rtl"
                  rows={3}
                  value={draft.body_ar}
                  onChange={(e) => set('body_ar', e.target.value)}
                />
              </label>
            </div>
            <div className="form-grid form-grid--3">
              <label>
                {t('announcements.starts')}
                <input
                  required
                  type="datetime-local"
                  value={draft.starts_at}
                  onChange={(e) => set('starts_at', e.target.value)}
                />
              </label>
              <label>
                {t('announcements.ends')}
                <input
                  type="datetime-local"
                  required={draft.kind === 'maintenance'}
                  value={draft.ends_at}
                  onChange={(e) => set('ends_at', e.target.value)}
                />
              </label>
              <label>
                {t('announcements.timezone')}
                <input required value={draft.timezone} onChange={(e) => set('timezone', e.target.value)} />
              </label>
            </div>
            <details>
              <summary>{t('announcements.details')}</summary>
              <p className="state__hint">{t('announcements.hint')}</p>
              <fieldset>
                <legend>{t('announcements.products')}</legend>
                {PRODUCTS.map((product) => (
                  <label key={product} style={{ display: 'inline-flex', gap: 6, marginInlineEnd: 12 }}>
                    <input
                      type="checkbox"
                      checked={draft.products.includes(product)}
                      onChange={(e) =>
                        set(
                          'products',
                          e.target.checked
                            ? [...draft.products, product]
                            : draft.products.filter((value) => value !== product),
                        )
                      }
                    />
                    {t(`announcements.${product}`)}
                  </label>
                ))}
              </fieldset>
              <label>
                {t('announcements.roles')}
                <input value={draft.roles} onChange={(e) => set('roles', e.target.value)} />
              </label>
            </details>
            <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap' }}>
              <label>
                <input
                  type="checkbox"
                  checked={draft.requires_ack}
                  onChange={(e) => set('requires_ack', e.target.checked)}
                />{' '}
                {t('announcements.ack')}
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={draft.auto_clear}
                  onChange={(e) => set('auto_clear', e.target.checked)}
                />{' '}
                {t('announcements.clear')}
              </label>
            </div>
            {save.isError && <p role="alert">{t('announcements.failure')}</p>}
            <Button
              type="submit"
              label={save.isSuccess ? t('announcements.saved') : t('announcements.save')}
              kind="primary"
              disabled={!canPublish || save.isPending}
              testId="announcement-publish"
            />
          </form>
        </section>
        <section className="card" style={{ padding: 16 }} data-testid="active-announcements-list">
          <h2 style={{ marginTop: 0, fontSize: 16 }}>{t('announcements.active')}</h2>
          {query.isError ? (
            <StateView kind="error" onRetry={() => void query.refetch()} />
          ) : query.data?.length ? (
            query.data.map((row) => (
              <div
                key={`${row.kind}-${row.id}`}
                style={{ borderTop: '1px solid var(--line)', padding: '10px 0' }}
              >
                <strong>
                  <bdi>{locale === 'ar' ? row.title_ar : row.title_en}</bdi>
                </strong>
                <span className="state__hint">
                  {' '}
                  · {t(`announcements.${row.kind}`)} · <bdi>{row.timezone}</bdi>
                </span>
              </div>
            ))
          ) : (
            <p className="state__hint">{t('announcements.empty')}</p>
          )}
        </section>
      </div>
    </div>
  );
}
