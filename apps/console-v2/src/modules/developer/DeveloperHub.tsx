import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { DeveloperReference } from '../../../../shared/developer-reference';
import { PageHeader } from '@/components/PageHeader';
import { Button } from '@/components/Button';
import { Chip } from '@/components/Chip';
import { StateView } from '@/components/StateView';
import { ClientApiKeys } from '@/modules/integrations/ClientApiKeys';
import { TokenChanges } from '@/modules/platform/access-token-changes';
import { CAP } from '@/lib/capabilities';
import { liveRpc } from '@/lib/data-source';
import { useIdentity } from '@/lib/identity';
import { useI18n } from '@/lib/i18n';

const sections = [
  ['onboarding', CAP.INTEGRATIONS_READ, '/developer/onboarding'],
  ['integrations', CAP.INTEGRATIONS_READ, '/integrations/health'],
  ['keys', CAP.API_GATEWAY_READ],
  ['quotas', CAP.API_GATEWAY_READ],
  ['logs', CAP.API_GATEWAY_READ, '/insights/api-gateway?view=requests'],
  ['reference', CAP.API_GATEWAY_READ],
  ['webhooks', CAP.WEBHOOKS_READ],
  ['events', CAP.WEBHOOKS_READ],
  ['delivery', CAP.WEBHOOKS_READ, '/integrations/health?tab=events'],
  ['rotation', CAP.TOKEN_ROTATION_READ],
] as const;
type Section = (typeof sections)[number][0];

type Destination = { id: string; name: string; enabled: boolean; failure_count: number };
type EventSchema = { id: string; event_key: string; version: number; title_en: string; title_ar: string };

function Outbound({ events }: { events: boolean }) {
  const { user, currentTenantId, scope } = useIdentity();
  const { t, locale, fmtNumber } = useI18n();
  const org = currentTenantId();
  const query = useQuery({
    queryKey: ['developer', user.id, scope, org, events],
    enabled: events || Boolean(org),
    retry: false,
    queryFn: async () => {
      const result = events
        ? await liveRpc<EventSchema[]>('search_webhook_event_schemas_v1', { p_limit: 50 })
        : await liveRpc<Destination[]>('developer_destinations_v1', { p_organization_id: org });
      if (!result?.data) throw new Error('developer_read_unavailable');
      return result.data;
    },
  });
  if (!events && !org)
    return <StateView kind="empty" title={t('clientApiKeys.chooseOrganization')} hint="" />;
  if (query.isError) return <StateView kind="error" onRetry={() => void query.refetch()} />;
  if (!query.data) return <StateView kind="loading" />;
  if (!query.data.length) return <StateView kind="empty" title={t('developerHub.empty')} hint="" />;
  return (
    <ul>
      {query.data.map((row) => (
        <li key={row.id}>
          {'event_key' in row ? (
            <>
              {locale === 'ar' ? row.title_ar : row.title_en} ·{' '}
              <bdi>
                {row.event_key} v{row.version}
              </bdi>
            </>
          ) : (
            <>
              <bdi>{row.name}</bdi> · {t(row.enabled ? 'developerHub.enabled' : 'developerHub.disabled')} ·{' '}
              {t('developerHub.failures')} {fmtNumber(row.failure_count)}
            </>
          )}
        </li>
      ))}
    </ul>
  );
}

export function DeveloperHub() {
  const { t } = useI18n();
  const { hasCapability: can } = useIdentity();
  const [view, setView] = useState<Section | null>(null);
  if (!sections.some(([, cap]) => can(cap)))
    return <StateView kind="denied" capability={CAP.API_GATEWAY_READ} />;
  const active = sections.find(([id, cap]) => id === view && can(cap))?.[0];
  return (
    <div className="page" data-testid="developer-hub">
      <PageHeader titleAccent={t('developerHub.titleAccent')} titlePlain={t('developerHub.titlePlain')} />
      {active ? (
        <>
          <Button kind="ghost" label={t('developerHub.overview')} onClick={() => setView(null)} />
          <h2>{t(`developerHub.cards.${active}`)}</h2>
          {active === 'reference' && (
            <section className="card form-grid" data-testid="developer-api-reference">
              <DeveloperReference
                live={import.meta.env.VITE_API_GATEWAY_BASE_URL}
                sandbox={import.meta.env.VITE_API_GATEWAY_SANDBOX_BASE_URL}
                t={(key) => t(`developerHub.reference.${key}`)}
                fieldClass="field__input"
                codeClass="mono"
              />
            </section>
          )}
          {(active === 'keys' || active === 'quotas') && <ClientApiKeys />}
          {active === 'rotation' && <TokenChanges />}
          {(active === 'webhooks' || active === 'events') && <Outbound events={active === 'events'} />}
        </>
      ) : (
        <nav className="card" aria-label={t('developerHub.overview')}>
          {sections.map(([id, cap, href]) => {
            const allowed = can(cap);
            const title = t(`developerHub.cards.${id}`);
            return (
              <div
                key={id}
                data-testid={`developer-card-${id}`}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  flexWrap: 'wrap',
                }}
              >
                {!allowed ? (
                  <span>{title}</span>
                ) : href ? (
                  <a className="btn btn--ghost" href={href}>
                    {title}
                  </a>
                ) : (
                  <Button label={title} kind="ghost" onClick={() => setView(id)} />
                )}
                <Chip
                  label={t(allowed ? 'developerHub.available' : 'developerHub.restricted')}
                  kind={allowed ? 'good' : 'neutral'}
                  size="xs"
                />
                {!allowed && id === 'integrations' && (
                  <p className="field__hint">{t('developerHub.integrationsDenied')}</p>
                )}
              </div>
            );
          })}
        </nav>
      )}
    </div>
  );
}
