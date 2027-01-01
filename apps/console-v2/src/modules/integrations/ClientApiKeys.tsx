// ClientApiKeys.tsx: the API keys clients made for their own systems, for the organization or for one client.
// Staff see and stop them, and decide who may have any. Only the client can make one or see its secret.
import { useState } from 'react';
import { apiKeyFacts, apiKeyLabels, ApiKeyUsage } from '@masarx/ui/client-api-key-usage';
import { Button } from '@/components/Button';
import { Chip, type ChipKind } from '@/components/Chip';
import { DataTable, type DataTableColumn } from '@/components/DataTable';
import { KvGrid } from '@/components/KvGrid';
import { StateView } from '@/components/StateView';
import { pushToast } from '@/components/toastStore';
import { useDrawer } from '@/hooks/useOverlay';
import { CAP } from '@/lib/capabilities';
import { useClientApiKeys, useStopClientApiKey, useSwitchClientApiKeys } from '@/lib/client-api-keys-queries';
import {
  clientApiKeyRefusal,
  KEYS_SHOWN,
  loadClientApiKeyUsage,
  type ClientApiKey,
  type ClientApiKeyList,
  type ClientApiKeyScope,
} from '@/lib/data-source/client-api-keys';
import { fill, useI18n } from '@/lib/i18n';
import { useCapability, useIdentity } from '@/lib/identity';

const ROOT = 'clientApiKeys';
const stateOf = (key: ClientApiKey): { word: string; kind: ChipKind } =>
  key.problem
    ? { word: 'notWorking', kind: 'neutral' }
    : key.replaced
      ? { word: 'replaced', kind: 'warn' }
      : { word: 'working', kind: 'good' };

export function ClientApiKeys({ clientId }: { clientId?: string }) {
  const { t } = useI18n();
  const canRead = useCapability(CAP.API_GATEWAY_READ);
  const identity = useIdentity();
  const organizationId = identity.currentTenantId();
  if (!canRead) return <StateView kind="denied" capability={CAP.API_GATEWAY_READ} />;
  if (!clientId && !organizationId)
    return <StateView kind="empty" title={t(`${ROOT}.chooseOrganization`)} hint="" />;
  // The drawer retains its body until closed. Never carry it into another account or client.
  return (
    <KeyList
      key={JSON.stringify([identity.user.id, organizationId, clientId])}
      organizationId={organizationId}
      clientId={clientId}
    />
  );
}

function useScopeLabel(scopes: ClientApiKeyList['scopes']) {
  const { t, locale } = useI18n();
  return apiKeyLabels(scopes, locale, (right) =>
    t(`${ROOT}.rightNames.${right.replaceAll('.', '_')}`, right),
  );
}

function KeyList(scope: ClientApiKeyScope) {
  const { clientId } = scope;
  const { t } = useI18n();
  const keys = useClientApiKeys(scope);
  const scopeLabel = useScopeLabel(keys.data?.scopes);
  const drawer = useDrawer();
  if (keys.isError) {
    return clientApiKeyRefusal(keys.error) === 'not_allowed' ? (
      <StateView kind="denied" />
    ) : (
      <StateView kind="error" onRetry={() => void keys.refetch()} />
    );
  }
  if (!keys.data) return <StateView kind="loading" />;

  const rights = (key: ClientApiKey) => key.rights.map(scopeLabel).join(t(`${ROOT}.and`));
  const columns: DataTableColumn<ClientApiKey>[] = [
    { key: 'name', label: t(`${ROOT}.name`), sortable: true, phone: 'name' },
    ...(clientId
      ? []
      : [{ key: 'client_name', label: t(`${ROOT}.client`), sortable: true, filterable: true } as const]),
    {
      key: 'problem',
      label: t(`${ROOT}.state`),
      sortable: true,
      phone: 'status',
      render: (_raw, key) => (
        <Chip label={t(`${ROOT}.${stateOf(key).word}`)} kind={stateOf(key).kind} size="xs" />
      ),
      searchText: (key) => t(`${ROOT}.${stateOf(key).word}`),
    },
    { key: 'rights', label: t(`${ROOT}.rights`), render: (_raw, key) => rights(key), searchText: rights },
    {
      key: 'last_used_at',
      label: t(`${ROOT}.lastUsed`),
      type: 'datetime',
      format: 'datetime',
      sortable: true,
    },
    { key: 'prefix', label: t(`${ROOT}.starts`), mono: true, render: (raw) => <bdi>{String(raw)}</bdi> },
    { key: 'expires_at', label: t(`${ROOT}.until`), type: 'datetime', format: 'datetime', sortable: true },
    {
      key: 'created_at',
      label: t(`${ROOT}.created`),
      type: 'datetime',
      format: 'datetime',
      sortable: true,
      hidden: true,
    },
  ];

  return (
    <div data-testid="client-api-keys" style={{ textAlign: 'start' }}>
      <Allowed scope={scope} list={keys.data} />
      {keys.data.total > KEYS_SHOWN ? (
        <p className="field__hint">{fill(t(`${ROOT}.latest`), { count: KEYS_SHOWN })}</p>
      ) : null}
      <DataTable
        viewKey={clientId ? 'client.api-keys' : 'integrations.client-api-keys'}
        columns={columns}
        rows={keys.data.items}
        emptyText={t(`${ROOT}.none`)}
        defaultView={{ sort: 'created_at', sortDir: 'desc' }}
        onRowClick={(key) =>
          drawer.open({
            title: key.name,
            size: 'sm',
            body: <KeyDetails apiKey={key} scopes={keys.data?.scopes} onDone={drawer.close} />,
          })
        }
      />
      {drawer.node}
    </div>
  );
}

/** Whether keys are allowed here. Turning them off stops every key in use until they are allowed again. */
function Allowed({ scope, list }: { scope: ClientApiKeyScope; list: ClientApiKeyList }) {
  const { t, fmtNumber } = useI18n();
  const change = useSwitchClientApiKeys(scope);
  const [asking, setAsking] = useState(false);
  const one = Boolean(scope.clientId);
  const run = (enabled: boolean | null) =>
    change.mutate(enabled, {
      onSuccess: () => {
        setAsking(false);
        pushToast(t(`${ROOT}.changed`), 'good');
      },
      onError: (error) =>
        pushToast(t(`${ROOT}.refusals.${clientApiKeyRefusal(error)}`, t(`${ROOT}.failed`)), 'danger'),
    });
  const next = list.enabled ? 'turnOff' : 'turnOn';
  return (
    <div style={{ marginBottom: 12 }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
        <span>{t(`${ROOT}.${one ? 'allowedOne' : 'allowed'}`)}</span>
        <Chip
          label={t(`${ROOT}.${list.enabled ? 'on' : 'off'}`)}
          kind={list.enabled ? 'good' : 'neutral'}
          size="xs"
        />
        {asking ? null : (
          <Button
            label={t(`${ROOT}.${next}`)}
            capability={CAP.API_GATEWAY_WRITE}
            onClick={() => setAsking(true)}
          />
        )}
        {one && list.own_setting && !asking ? (
          <Button
            label={t(`${ROOT}.follow`)}
            kind="ghost"
            capability={CAP.API_GATEWAY_WRITE}
            disabled={change.isPending}
            onClick={() => run(null)}
          />
        ) : null}
      </div>
      {!one && list.clients_with_own_setting > 0 ? (
        <p className="field__hint">
          {fill(t(`${ROOT}.ownSettings`), { count: fmtNumber(list.clients_with_own_setting) })}
        </p>
      ) : null}
      {asking ? (
        <div role="group" aria-label={t(`${ROOT}.${next}`)}>
          <p>{t(`${ROOT}.${next}Ask`)}</p>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
            <Button
              label={t(`${ROOT}.${next}`)}
              kind={list.enabled ? 'danger' : 'primary'}
              capability={CAP.API_GATEWAY_WRITE}
              disabled={change.isPending}
              onClick={() => run(!list.enabled)}
            />
            <Button label={t(`${ROOT}.cancel`)} kind="ghost" onClick={() => setAsking(false)} />
          </div>
        </div>
      ) : null}
    </div>
  );
}

function KeyDetails({
  apiKey: key,
  scopes,
  onDone,
}: {
  apiKey: ClientApiKey;
  scopes: ClientApiKeyList['scopes'];
  onDone: () => void;
}) {
  const { t, fmtDateTime, fmtNumber } = useI18n();
  const identity = useIdentity();
  const label = (name: string) => t(`${ROOT}.${name}`);
  const scopeLabel = useScopeLabel(scopes);
  const rights = key.rights.map(scopeLabel).join(label('and'));
  const stop = useStopClientApiKey();
  const [asking, setAsking] = useState(false);
  const [reason, setReason] = useState('');
  const time = (value: string | null, none: string) => (value ? fmtDateTime(value) : t(`${ROOT}.${none}`));
  const facts: [string, string | null][] = [
    [
      'state',
      key.problem
        ? t(`${ROOT}.problems.${key.problem}`, t(`${ROOT}.notWorking`))
        : t(`${ROOT}.${stateOf(key).word}`),
    ],
    ['client', key.client_name],
    ['sender', key.sender_name ?? t(`${ROOT}.anySender`)],
    ['rights', rights],
    ['starts', key.prefix],
    ['lastUsed', time(key.last_used_at, 'neverUsed')],
    ['until', time(key.expires_at, 'noEnd')],
    ['created', fmtDateTime(key.created_at)],
    ['by', key.owner_name],
    ['limit', fmtNumber(key.rate_limit_per_hour)],
  ];
  return (
    <div data-testid="client-api-key">
      <KvGrid
        rows={[
          ...facts.map(([name, value]) => ({ key: name, label: label(name), value: value ?? '—' })),
          ...apiKeyFacts(key, fmtNumber, label),
        ]}
      />
      <ApiKeyUsage
        row={key}
        organizationId={identity.currentTenantId()}
        clientId={key.client_id}
        userId={identity.user.id}
        load={loadClientApiKeyUsage}
        t={label}
        scopeLabel={scopeLabel}
        number={fmtNumber}
        dateTime={fmtDateTime}
        button={(text, onClick, disabled) => (
          <Button size="sm" label={text} onClick={onClick} disabled={disabled} />
        )}
      />
      {key.stopped_at || key.problem === 'ended' ? null : asking ? (
        <div style={{ marginTop: 12 }}>
          <p>{t(`${ROOT}.stopAsk`)}</p>
          <label className="field">
            <span className="field__label">{t(`${ROOT}.reason`)}</span>
            <input
              dir="auto"
              maxLength={500}
              value={reason}
              onChange={(event) => setReason(event.target.value)}
            />
          </label>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 8 }}>
            <Button
              label={t(`${ROOT}.stop`)}
              kind="danger"
              capability={CAP.API_GATEWAY_WRITE}
              disabled={stop.isPending}
              onClick={() =>
                stop.mutate(
                  { id: key.id, reason: reason.trim() },
                  {
                    onSuccess: () => {
                      onDone();
                      pushToast(t(`${ROOT}.stopped`), 'good');
                    },
                    onError: (error) =>
                      pushToast(
                        t(`${ROOT}.refusals.${clientApiKeyRefusal(error)}`, t(`${ROOT}.failed`)),
                        'danger',
                      ),
                  },
                )
              }
            />
            <Button label={t(`${ROOT}.cancel`)} kind="ghost" onClick={() => setAsking(false)} />
          </div>
        </div>
      ) : (
        <div style={{ marginTop: 12 }}>
          <Button
            label={t(`${ROOT}.stop`)}
            capability={CAP.API_GATEWAY_WRITE}
            onClick={() => setAsking(true)}
          />
        </div>
      )}
    </div>
  );
}
