import { useMemo, useState } from 'react';
import { PageHeader } from '@/components/PageHeader';
import { Button } from '@/components/Button';
import { Chip } from '@/components/Chip';
import { StateView } from '@/components/StateView';
import { ClientApiKeys } from '@/modules/integrations/ClientApiKeys';
import { CAP } from '@/lib/capabilities';
import { useCapability } from '@/lib/identity';
import { useI18n } from '@/lib/i18n';
import { fill } from '@/lib/i18n-catalog';

type HubView = 'overview' | 'keys' | 'webhooks' | 'reference' | 'logs' | 'quotas';
type HubCardId = Exclude<HubView, 'overview'> | 'events' | 'delivery' | 'integrations';

type HubCard = {
  id: HubCardId;
  title: string;
  description: string;
  href?: string;
  capability: string;
  icon: string;
  deniedHint?: string;
};

const CARD_CAPABILITIES = [
  CAP.API_GATEWAY_READ,
  CAP.INTEGRATIONS_READ,
  CAP.WEBHOOKS_READ,
  CAP.INTEGRATION_PLUGINS_READ,
  CAP.OBSERVABILITY_READ,
  CAP.TOKEN_ROTATION_READ,
  CAP.TOKEN_ROTATION_REQUEST,
  CAP.TOKEN_ROTATION_APPROVE,
] as const;

function LinkCard({ card, onOpen, allowed }: { card: HubCard; onOpen: () => void; allowed: boolean }) {
  const { t } = useI18n();
  return (
    <article
      className="card"
      data-testid={`developer-card-${card.id}`}
      aria-labelledby={`developer-card-title-${card.id}`}
    >
      <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12 }}>
        <div>
          <h2 id={`developer-card-title-${card.id}`} style={{ margin: 0 }}>
            {card.title}
          </h2>
          <p className="field__hint" style={{ marginTop: 6 }}>
            {card.description}
          </p>
        </div>
        <Chip
          label={allowed ? t('developerHub.available') : t('developerHub.restricted')}
          kind={allowed ? 'good' : 'neutral'}
          size="xs"
        />
      </div>
      {allowed ? (
        card.href ? (
          <a className="btn btn--ghost" href={card.href}>
            {t('developerHub.open')}
          </a>
        ) : (
          <Button label={t('developerHub.open')} iconName={card.icon} kind="ghost" onClick={onOpen} />
        )
      ) : (
        <StateView kind="denied" capability={card.capability} hint={card.deniedHint} />
      )}
    </article>
  );
}

function ApiReference({ sandbox }: { sandbox: boolean }) {
  const { t } = useI18n();
  const [operation, setOperation] = useState('createShipment');
  const operations = useMemo(
    () => [
      {
        id: 'createShipment',
        method: 'POST',
        path: '/api/v1/shipments',
        body: '{\n  "reference": "order_123",\n  "recipient": { "name": "Example" }\n}',
      },
      { id: 'readShipment', method: 'GET', path: '/api/v1/shipments/{reference}', body: '' },
    ],
    [],
  );
  const selected = operations.find((item) => item.id === operation) ?? operations[0];
  const configuredEndpoint = String(import.meta.env.VITE_API_GATEWAY_BASE_URL ?? '').trim();
  const sandboxEndpoint = String(import.meta.env.VITE_API_GATEWAY_SANDBOX_BASE_URL ?? '').trim();
  const endpoint =
    (sandbox ? sandboxEndpoint || configuredEndpoint : configuredEndpoint) || '/functions/v1/api-gateway';
  const curl = fill(
    t(selected.id === 'createShipment' ? 'developerHub.curlCreate' : 'developerHub.curlRead'),
    {
      endpoint,
      path: selected.path,
    },
  );
  return (
    <section
      className="card"
      aria-labelledby="developer-reference-title"
      data-testid="developer-api-reference"
    >
      <h2 id="developer-reference-title">{t('developerHub.referenceTitle')}</h2>
      <p className="field__hint">{t('developerHub.referenceHint')}</p>
      <label className="field" style={{ maxWidth: 480 }}>
        <span className="field__label">{t('developerHub.operation')}</span>
        <select value={operation} onChange={(event) => setOperation(event.target.value)}>
          {operations.map((item) => (
            <option key={item.id} value={item.id}>
              {item.method} {item.path}
            </option>
          ))}
        </select>
      </label>
      <div
        className="card mono"
        style={{ whiteSpace: 'pre-wrap', direction: 'ltr', marginTop: 12 }}
        aria-label={t('developerHub.curlLabel')}
      >
        {curl}
      </div>
      <p className="field__hint" role="status">
        {t('developerHub.referenceSafeHint')}
      </p>
    </section>
  );
}

export function DeveloperHub() {
  const { t } = useI18n();
  const apiGatewayRead = useCapability(CAP.API_GATEWAY_READ);
  const integrationsRead = useCapability(CAP.INTEGRATIONS_READ);
  const webhooksRead = useCapability(CAP.WEBHOOKS_READ);
  const pluginsRead = useCapability(CAP.INTEGRATION_PLUGINS_READ);
  const observabilityRead = useCapability(CAP.OBSERVABILITY_READ);
  const tokenRotationRead = useCapability(CAP.TOKEN_ROTATION_READ);
  const tokenRotationRequest = useCapability(CAP.TOKEN_ROTATION_REQUEST);
  const tokenRotationApprove = useCapability(CAP.TOKEN_ROTATION_APPROVE);
  const [view, setView] = useState<HubView>('overview');
  const [sandbox, setSandbox] = useState(false);
  const cards: HubCard[] = [
    {
      id: 'integrations',
      title: t('developerHub.cards.integrations.title'),
      description: t('developerHub.cards.integrations.description'),
      href: '/integrations/health',
      capability: CAP.INTEGRATIONS_READ,
      icon: 'cloud',
      deniedHint: t('developerHub.integrationsDenied'),
    },
    {
      id: 'keys',
      title: t('developerHub.cards.keys.title'),
      description: t('developerHub.cards.keys.description'),
      capability: CAP.API_GATEWAY_READ,
      icon: 'key',
    },
    {
      id: 'webhooks',
      title: t('developerHub.cards.webhooks.title'),
      description: t('developerHub.cards.webhooks.description'),
      href: '/integrations/sources',
      capability: CAP.WEBHOOKS_READ,
      icon: 'webhook',
    },
    {
      id: 'events',
      title: t('developerHub.cards.events.title'),
      description: t('developerHub.cards.events.description'),
      href: '/insights/domain-events',
      capability: CAP.OBSERVABILITY_READ,
      icon: 'list',
    },
    {
      id: 'delivery',
      title: t('developerHub.cards.delivery.title'),
      description: t('developerHub.cards.delivery.description'),
      href: '/integrations/intake',
      capability: CAP.WEBHOOKS_READ,
      icon: 'inbox',
    },
    {
      id: 'reference',
      title: t('developerHub.cards.reference.title'),
      description: t('developerHub.cards.reference.description'),
      capability: CAP.API_GATEWAY_READ,
      icon: 'code',
    },
    {
      id: 'logs',
      title: t('developerHub.cards.logs.title'),
      description: t('developerHub.cards.logs.description'),
      href: '/insights/api-gateway?view=requests',
      capability: CAP.API_GATEWAY_READ,
      icon: 'list',
    },
    {
      id: 'quotas',
      title: t('developerHub.cards.quotas.title'),
      description: t('developerHub.cards.quotas.description'),
      href: '/insights/api-gateway?view=auth',
      capability: CAP.API_GATEWAY_READ,
      icon: 'gauge',
    },
  ];
  const capabilityState: Record<string, boolean> = {
    [CAP.API_GATEWAY_READ]: apiGatewayRead,
    [CAP.INTEGRATIONS_READ]: integrationsRead,
    [CAP.WEBHOOKS_READ]: webhooksRead,
    [CAP.INTEGRATION_PLUGINS_READ]: pluginsRead,
    [CAP.OBSERVABILITY_READ]: observabilityRead,
    [CAP.TOKEN_ROTATION_READ]: tokenRotationRead,
    [CAP.TOKEN_ROTATION_REQUEST]: tokenRotationRequest,
    [CAP.TOKEN_ROTATION_APPROVE]: tokenRotationApprove,
  };
  const anyAccess = CARD_CAPABILITIES.some((capability) => capabilityState[capability]);
  if (!anyAccess) return <StateView kind="denied" capability={CAP.API_GATEWAY_READ} />;

  const openCard = (card: HubCard) => {
    if (card.id === 'keys' || card.id === 'reference') setView(card.id);
  };

  return (
    <div data-testid="developer-hub" style={{ paddingBottom: 24 }}>
      <PageHeader
        eyebrow={t('developerHub.eyebrow')}
        titleAccent={t('developerHub.titleAccent')}
        titlePlain={t('developerHub.titlePlain')}
        pills={[<Chip key="scope" label={t('developerHub.scope')} kind="info" />]}
      />
      <p className="field__hint" style={{ margin: '0 0 14px' }}>
        {t('developerHub.subtitle')}
      </p>
      <nav aria-label={t('developerHub.navigation')} className="tabs" style={{ marginBottom: 14 }}>
        {(['overview', 'keys', 'webhooks', 'reference', 'logs', 'quotas'] as HubView[]).map((item) => {
          const destination =
            item === 'webhooks'
              ? '/integrations/sources'
              : item === 'logs'
                ? '/insights/api-gateway?view=requests'
                : item === 'quotas'
                  ? '/insights/api-gateway?view=auth'
                  : null;
          return destination ? (
            <a key={item} className="tabs__tab" href={destination}>
              {t(`developerHub.tabs.${item}`)}
            </a>
          ) : (
            <button
              key={item}
              type="button"
              className="tabs__tab"
              aria-current={view === item ? 'page' : undefined}
              onClick={() => setView(item)}
            >
              {t(`developerHub.tabs.${item}`)}
            </button>
          );
        })}
      </nav>

      <div
        className="card"
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
          marginBottom: 14,
        }}
      >
        <div>
          <h2 style={{ margin: 0 }}>{t('developerHub.sandbox.title')}</h2>
          <p className="field__hint" style={{ marginTop: 4 }}>
            {t('developerHub.sandbox.description')}
          </p>
        </div>
        <Button
          label={sandbox ? t('developerHub.sandbox.live') : t('developerHub.sandbox.sandbox')}
          kind={sandbox ? 'ghost' : 'primary'}
          ariaPressed={sandbox}
          onClick={() => setSandbox((current) => !current)}
          testId="developer-sandbox-toggle"
        />
      </div>

      {view === 'keys' ? <ClientApiKeys /> : null}
      {view === 'reference' ? <ApiReference sandbox={sandbox} /> : null}
      {view === 'overview' ? (
        <div
          style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(250px, 1fr))', gap: 12 }}
        >
          {cards.map((card) => (
            <LinkCard
              key={card.id}
              card={card}
              allowed={Boolean(capabilityState[card.capability])}
              onOpen={() => openCard(card)}
            />
          ))}
          <article className="card" data-testid="developer-card-rotation">
            <h2>{t('developerHub.cards.rotation.title')}</h2>
            <p className="field__hint">{t('developerHub.cards.rotation.description')}</p>
            {tokenRotationRead ? (
              <a className="btn btn--ghost" href="/platform/access?tab=token-changes">
                {t('developerHub.open')}
              </a>
            ) : (
              <StateView kind="denied" capability={CAP.TOKEN_ROTATION_READ} />
            )}
          </article>
        </div>
      ) : null}
      {view === 'webhooks' || view === 'logs' || view === 'quotas' ? (
        <StateView kind="empty" title={t('developerHub.openingTitle')} hint={t('developerHub.openingHint')} />
      ) : null}
    </div>
  );
}
