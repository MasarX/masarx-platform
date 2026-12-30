import { Chip } from '@/components/Chip';
import { useI18n } from '@/lib/i18n';
import { webhookCircuitLabelKey, type WebhookCircuitState } from '@masarx/api/webhook-catalog';

type Props = {
  circuitState?: WebhookCircuitState;
};

export function WebhookCatalogStatusCard({ circuitState = 'closed' }: Props) {
  const { t, locale } = useI18n();
  const stateKey = webhookCircuitLabelKey(circuitState);
  return (
    <section
      className="card"
      data-testid="webhook-catalog-status"
      dir={locale === 'ar' ? 'rtl' : 'ltr'}
      aria-label={t('integrationsWebhookCatalog.title')}
      style={{ margin: '0 16px 12px', display: 'grid', gap: '6px', background: 'var(--paper-2)' }}
    >
      <div className="dt-toolbar" style={{ margin: 0 }}>
        <strong>{t('integrationsWebhookCatalog.title')}</strong>
        <Chip label={t(stateKey)} kind={circuitState === 'closed' ? 'good' : 'warn'} size="xs" />
      </div>
      <p className="state__hint" style={{ margin: 0 }}>
        {t('integrationsWebhookCatalog.summary')}
      </p>
      <div className="dt-toolbar" style={{ margin: 0 }}>
        <span>{t('integrationsWebhookCatalog.eventSchemas')}</span>
        <span>{t('integrationsWebhookCatalog.testEvent')}</span>
        <span>{t('integrationsWebhookCatalog.state')}</span>
      </div>
    </section>
  );
}
