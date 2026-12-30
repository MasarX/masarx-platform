import { useMemo, useState, type FormEvent } from 'react';
import { Button } from '@/components/Button';
import { Chip } from '@/components/Chip';
import { PageHeader } from '@/components/PageHeader';
import { StateView } from '@/components/StateView';
import { pushToast } from '@/components/toastStore';
import { CAP } from '@/lib/capabilities';
import { useI18n } from '@/lib/i18n';
import { useCapability, useIdentity } from '@/lib/identity';
import { useCompleteResourceList, useUpsertWebhookSource } from '@/lib/queries';
import { checkConnection } from '@/lib/data-source/automation-marketplace';

type Connection = {
  id: string;
  name?: string | null;
  provider_key?: string | null;
  status?: string | null;
  auth_type?: string | null;
  secret_storage_mode?: string | null;
  owner_scope_type?: string | null;
  owner_scope_id?: string | null;
  oauth_metadata?: { scopes?: string[] | null; scope?: string | null } | null;
  metadata?: Record<string, unknown> | null;
};

type Plugin = { id: string; name?: string | null; plugin_kind?: string | null; status?: string | null };
type MappingProfile = { id: string; mapping_key?: string | null; mapping_label?: string | null };

const samplePath = '/api/v1/shipments';

export function subscriptionIdentifier(tenantId: string, eventName: string) {
  return `developer-${tenantId}-${eventName}`.replace(/[^a-z0-9]+/gi, '-').toLowerCase();
}

export function authorizedScopes(connection: Connection | undefined) {
  const metadata = connection?.oauth_metadata;
  if (Array.isArray(metadata?.scopes) && metadata.scopes.length > 0) return metadata.scopes.join(', ');
  if (typeof metadata?.scope === 'string' && metadata.scope.trim())
    return metadata.scope.trim().split(/\s+/).join(', ');
  return '—';
}

function secretStorageLabel(t: (key: string) => string, mode: string | null | undefined) {
  if (mode === 'vault') return t('developerHub.vault');
  return mode ?? '—';
}

function sampleCurl(sandbox: boolean) {
  const base = sandbox ? 'https://sandbox.api.masarx.example' : 'https://api.masarx.example';
  return `curl --request GET \\\n  --url ${base}${samplePath} \\\n  --header 'Authorization: Bearer $MASARX_API_KEY' \\\n  --header 'Idempotency-Key: <unique-request-id>'`;
}

function sampleTypescript(sandbox: boolean) {
  const base = sandbox ? 'https://sandbox.api.masarx.example' : 'https://api.masarx.example';
  return `const response = await fetch('${base}${samplePath}', {\n  headers: {\n    Authorization: \`Bearer \${process.env.MASARX_API_KEY}\`,\n    'Idempotency-Key': crypto.randomUUID(),\n  },\n});\nconst shipments = await response.json();`;
}

function scopeLabel(
  t: (key: string) => string,
  type: string | null | undefined,
  id: string | null | undefined,
  tenantId?: string | null,
) {
  if (type === 'tenant' && id === tenantId) return t('developerHub.tenantScope');
  const label = type
    ? ((
        {
          tenant: t('developerHub.tenantScope'),
          client: t('developerHub.clientScope'),
          sender: t('developerHub.senderScope'),
        } as Record<string, string>
      )[type] ?? type)
    : t('developerHub.unknownScope');
  return id ? `${label} · ${id}` : label;
}

export function DeveloperHubModule() {
  const { t } = useI18n();
  const identity = useIdentity();
  const tenantId = identity.currentTenantId();
  const canRead = useCapability(CAP.INTEGRATIONS_READ);
  const canConnections = useCapability(CAP.AUTOMATION_MARKETPLACE_MANAGE_CONNECTIONS);
  const canWebhooks = useCapability(CAP.WEBHOOKS_WRITE);
  const canMappings = useCapability(CAP.MAPPINGS_READ);
  const tenantFilter = useMemo(
    () => (tenantId ? { filter: { organization_id: tenantId } } : undefined),
    [tenantId],
  );
  const connections = useCompleteResourceList<Connection>('integration_connections', tenantFilter, {
    enabled: canConnections && Boolean(tenantId),
  });
  const plugins = useCompleteResourceList<Plugin>('integration_plugins', tenantFilter, {
    enabled: useCapability(CAP.INTEGRATION_PLUGINS_READ) && Boolean(tenantId),
  });
  const mappingProfiles = useCompleteResourceList<MappingProfile>('mapping_config_directory', tenantFilter, {
    enabled: canWebhooks && canMappings && Boolean(tenantId),
  });
  const upsertWebhook = useUpsertWebhookSource();
  const [sandbox, setSandbox] = useState(true);
  const [selectedConnection, setSelectedConnection] = useState('');
  const [eventName, setEventName] = useState('shipment.delivered');
  const [subscriptionName, setSubscriptionName] = useState('');
  const [mappingConfigId, setMappingConfigId] = useState('');
  const [verified, setVerified] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
  const rows = connections.data?.rows ?? [];
  const mappingRows = mappingProfiles.data?.rows ?? [];
  const selected = useMemo(
    () => rows.find((row) => row.id === selectedConnection) ?? rows[0],
    [rows, selectedConnection],
  );

  async function copySample(kind: 'curl' | 'typescript') {
    const value = kind === 'curl' ? sampleCurl(sandbox) : sampleTypescript(sandbox);
    try {
      await navigator.clipboard.writeText(value);
      setCopied(kind);
      pushToast(t('developerHub.copied'), 'good');
    } catch {
      pushToast(t('developerHub.copyFailed'), 'warn');
    }
  }

  async function verifyConnection() {
    if (!selected) return;
    try {
      const ok = await checkConnection(selected.id);
      setVerified(ok);
      pushToast(t(ok ? 'developerHub.sandboxVerified' : 'developerHub.sandboxFailed'), ok ? 'good' : 'warn');
    } catch (error) {
      setVerified(false);
      pushToast(error instanceof Error ? error.message : t('developerHub.sandboxFailed'), 'warn');
    }
  }

  function createSubscription(event: FormEvent) {
    event.preventDefault();
    const name = subscriptionName.trim() || eventName;
    const selectedMappingConfigId = mappingConfigId || mappingRows[0]?.id;
    if (!tenantId || !name || !selectedMappingConfigId) return;
    upsertWebhook.mutate(
      {
        organization_id: tenantId,
        source_identifier: subscriptionIdentifier(tenantId, eventName),
        name,
        provider_type: 'custom',
        mapping_config_id: selectedMappingConfigId,
        enabled: true,
        hmac_enabled: false,
      },
      {
        onSuccess: () => {
          setSubscriptionName('');
          pushToast(t('developerHub.subscriptionCreated'), 'good');
        },
        onError: () => pushToast(t('developerHub.subscriptionFailed'), 'warn'),
      },
    );
  }

  if (!canRead)
    return (
      <div className="page">
        <StateView kind="denied" capability={CAP.INTEGRATIONS_READ} />
      </div>
    );

  return (
    <div className="page" data-testid="developer-hub">
      <PageHeader eyebrow={t('developerHub.eyebrow')} titlePlain={t('developerHub.title')} />
      <div style={{ display: 'grid', gap: 16 }}>
        <section className="card" aria-labelledby="developer-hub-onboarding">
          <div className="card__header">
            <div>
              <h2 id="developer-hub-onboarding">{t('developerHub.onboarding')}</h2>
              <p className="state__hint">{t('developerHub.onboardingHint')}</p>
            </div>
            <Chip
              label={sandbox ? t('developerHub.sandbox') : t('developerHub.live')}
              kind={sandbox ? 'info' : 'warn'}
              size="xs"
            />
          </div>
          <label className="field" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <input type="checkbox" checked={sandbox} onChange={(event) => setSandbox(event.target.checked)} />
            {t('developerHub.useSandbox')}
          </label>
          <div style={{ display: 'grid', gap: 8, gridTemplateColumns: 'repeat(auto-fit,minmax(280px,1fr))' }}>
            <div>
              <h3>{t('developerHub.curl')}</h3>
              <pre dir="ltr" className="mono" data-testid="developer-hub-curl">
                {sampleCurl(sandbox)}
              </pre>
              <Button
                label={copied === 'curl' ? t('developerHub.copied') : t('developerHub.copy')}
                onClick={() => void copySample('curl')}
                kind="ghost"
              />
            </div>
            <div>
              <h3>{t('developerHub.typescript')}</h3>
              <pre dir="ltr" className="mono" data-testid="developer-hub-typescript">
                {sampleTypescript(sandbox)}
              </pre>
              <Button
                label={copied === 'typescript' ? t('developerHub.copied') : t('developerHub.copy')}
                onClick={() => void copySample('typescript')}
                kind="ghost"
              />
            </div>
          </div>
        </section>

        <section className="card" aria-labelledby="developer-hub-connections">
          <div className="card__header">
            <div>
              <h2 id="developer-hub-connections">{t('developerHub.connections')}</h2>
              <p className="state__hint">{t('developerHub.connectionsHint')}</p>
            </div>
            {verified ? <Chip label={t('developerHub.verified')} kind="good" size="xs" /> : null}
          </div>
          {!canConnections ? (
            <StateView kind="denied" capability={CAP.AUTOMATION_MARKETPLACE_MANAGE_CONNECTIONS} />
          ) : rows.length === 0 ? (
            <StateView
              kind="empty"
              title={t('developerHub.noConnections')}
              hint={t('developerHub.noConnectionsHint')}
            />
          ) : (
            <div style={{ display: 'grid', gap: 8 }}>
              <select
                aria-label={t('developerHub.connection')}
                value={selected?.id ?? ''}
                onChange={(event) => setSelectedConnection(event.target.value)}
              >
                {rows.map((row) => (
                  <option key={row.id} value={row.id}>
                    {row.name ?? row.provider_key ?? row.id}
                  </option>
                ))}
              </select>
              {selected ? (
                <div className="kv-grid">
                  <div>
                    <b>{t('developerHub.scope')}</b>
                    <span>{scopeLabel(t, selected.owner_scope_type, selected.owner_scope_id, tenantId)}</span>
                  </div>
                  <div>
                    <b>{t('developerHub.auth')}</b>
                    <span>{selected.auth_type ?? '—'}</span>
                  </div>
                  <div>
                    <b>{t('developerHub.consentScopes')}</b>
                    <span dir="ltr">{authorizedScopes(selected)}</span>
                  </div>
                  <div>
                    <b>{t('developerHub.secretStorage')}</b>
                    <span>{secretStorageLabel(t, selected.secret_storage_mode)}</span>
                  </div>
                  <div>
                    <b>{t('developerHub.status')}</b>
                    <span>{selected.status ?? '—'}</span>
                  </div>
                </div>
              ) : null}
              <Button
                label={t('developerHub.testConnection')}
                kind="primary"
                capability={CAP.AUTOMATION_MARKETPLACE_MANAGE_CONNECTIONS}
                onClick={() => void verifyConnection()}
              />
            </div>
          )}
        </section>

        <section className="card" aria-labelledby="developer-hub-webhooks">
          <div className="card__header">
            <div>
              <h2 id="developer-hub-webhooks">{t('developerHub.webhooks')}</h2>
              <p className="state__hint">{t('developerHub.webhooksHint')}</p>
            </div>
          </div>
          {!canWebhooks ? (
            <StateView kind="denied" capability={CAP.WEBHOOKS_WRITE} />
          ) : !canMappings ? (
            <StateView kind="denied" capability={CAP.MAPPINGS_READ} />
          ) : mappingRows.length === 0 ? (
            <StateView
              kind="empty"
              title={t('developerHub.noMappingProfiles')}
              hint={t('developerHub.noMappingProfilesHint')}
            />
          ) : (
            <form onSubmit={createSubscription} style={{ display: 'grid', gap: 8 }}>
              <label className="field">
                <span className="field__label">{t('developerHub.event')}</span>
                <select value={eventName} onChange={(event) => setEventName(event.target.value)}>
                  <option value="shipment.created">{t('developerHub.eventShipmentCreated')}</option>
                  <option value="shipment.delivered">{t('developerHub.eventShipmentDelivered')}</option>
                  <option value="shipment.failed">{t('developerHub.eventShipmentFailed')}</option>
                </select>
              </label>
              <label className="field">
                <span className="field__label">{t('developerHub.mappingProfile')}</span>
                <select
                  value={mappingConfigId || mappingRows[0]?.id || ''}
                  onChange={(event) => setMappingConfigId(event.target.value)}
                >
                  {mappingRows.map((row) => (
                    <option key={row.id} value={row.id}>
                      {row.mapping_label ?? row.mapping_key ?? row.id}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field">
                <span className="field__label">{t('developerHub.subscriptionName')}</span>
                <input
                  value={subscriptionName}
                  onChange={(event) => setSubscriptionName(event.target.value)}
                  placeholder={t('developerHub.subscriptionNamePlaceholder')}
                />
              </label>
              <p className="field__hint">{t('developerHub.vaultHint')}</p>
              <Button
                type="submit"
                label={t('developerHub.createSubscription')}
                kind="primary"
                capability={CAP.WEBHOOKS_WRITE}
                disabled={upsertWebhook.isPending}
              />
            </form>
          )}
        </section>

        <section className="card" aria-labelledby="developer-hub-capabilities">
          <div className="card__header">
            <div>
              <h2 id="developer-hub-capabilities">{t('developerHub.capabilities')}</h2>
              <p className="state__hint">{t('developerHub.capabilitiesHint')}</p>
            </div>
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
            {(plugins.data?.rows ?? []).map((plugin) => (
              <Chip
                key={plugin.id}
                label={`${plugin.name ?? plugin.id} · ${plugin.plugin_kind ?? 'plugin'}`}
                kind="neutral"
                size="xs"
              />
            ))}
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 12 }}>
            <Button
              label={t('developerHub.openPluginStudio')}
              kind="ghost"
              capability={CAP.INTEGRATION_PLUGINS_WRITE}
              onClick={() => window.location.assign('/integrations/plugin-studio')}
            />
            <Button
              label={t('developerHub.openMarketplace')}
              kind="ghost"
              capability={CAP.AUTOMATION_MARKETPLACE_READ}
              onClick={() => window.location.assign('/integrations/automation')}
            />
          </div>
        </section>
      </div>
    </div>
  );
}
