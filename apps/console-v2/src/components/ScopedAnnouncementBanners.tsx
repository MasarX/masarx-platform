import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useActiveAnnouncements } from '@/lib/useActiveAnnouncements';
import { Button } from './Button';
import { isValidTimeZone, useI18n } from '@/lib/i18n';
import * as api from '@/lib/api';
function localized(locale: string, en: string, ar: string): string {
  return locale === 'ar' ? ar || en : en || ar;
}
export function ScopedAnnouncementBanners({ product = 'console' }: { product?: string }) {
  const { locale, t, fmtDateTime } = useI18n();
  const queryClient = useQueryClient();
  const query = useActiveAnnouncements(product);
  const acknowledge = useMutation({
    mutationFn: ({ id, kind }: { id: string; kind: api.PlatformAnnouncementRow['kind'] }) =>
      api.ui_announcement_acknowledge_v1(id, kind),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['active-announcements', product] }),
  });
  if (!query.isEnabled || query.isError || !query.data?.length) return null;
  return (
    <div
      className="scoped-announcements"
      data-testid={`${product}-announcement-banners`}
      dir={locale === 'ar' ? 'rtl' : 'ltr'}
    >
      {query.data.map((row) => (
        <section
          className={`scoped-announcement scoped-announcement--${row.severity}`}
          key={`${row.kind}-${row.id}`}
          role="status"
        >
          <div className="scoped-announcement__heading">
            <strong>
              <bdi>{localized(locale, row.title_en, row.title_ar)}</bdi>
            </strong>
            <span className="scoped-announcement__meta">
              <bdi>{t(`announcements.${row.kind}`)}</bdi>
            </span>
          </div>
          <details>
            <summary>{t('announcements.show')}</summary>
            <p>
              <bdi>{localized(locale, row.body_en, row.body_ar)}</bdi>
            </p>
            <div className="scoped-announcement__actions">
              {row.requires_ack ? (
                <Button
                  label={t('announcements.acknowledge')}
                  kind="ghost"
                  size="sm"
                  disabled={acknowledge.isPending}
                  onClick={() => acknowledge.mutate({ id: row.id, kind: row.kind })}
                />
              ) : null}
              {acknowledge.isError &&
                acknowledge.variables.id === row.id &&
                acknowledge.variables.kind === row.kind && (
                  <span role="alert">{t('announcements.ackFailed')}</span>
                )}
              <time dateTime={row.starts_at}>
                {fmtDateTime(row.starts_at, {
                  dateStyle: 'medium',
                  timeStyle: 'short',
                  timeZone: isValidTimeZone(row.timezone) ? row.timezone : undefined,
                })}
              </time>
            </div>
          </details>
        </section>
      ))}
    </div>
  );
}
