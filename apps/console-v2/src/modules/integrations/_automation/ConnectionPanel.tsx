// ConnectionPanel.tsx: create a connection, and check, replace, sign in to or revoke one.
// A secret is typed in once and is never read back: the server does not return it and this screen does not ask.
import { useState } from 'react';
import { zonedDateTimeInputToUtc } from '@/lib/date-input';
import { Button } from '@/components/Button';
import { KvGrid } from '@/components/KvGrid';
import { StateView } from '@/components/StateView';
import { pushToast } from '@/components/toastStore';
import { useSignInSetUp } from '@/lib/automation-marketplace-queries';
import { CAP } from '@/lib/capabilities';
import {
  checkConnection,
  createConnection,
  renewSignIn,
  revokeConnection,
  rotateConnection,
  startSignIn,
  type AuthType,
} from '@/lib/data-source/automation-marketplace';
import { useI18n } from '@/lib/i18n';
import { useCapability } from '@/lib/identity';
import { useCompleteResourceList } from '@/lib/queries';
import { AUTH_TYPES, SCOPE_TYPES } from './manifest';
import {
  Actions,
  ScopeFields,
  SelectField,
  StatusChip,
  TextField,
  useScopes,
  useWord,
  useWrite,
  WriteError,
  type ConnectionRow,
  type Scope,
} from './shared';

const SIGN_IN: AuthType = 'oauth2_authorization_code_pkce';

type Secret = { username: string; value: string };
const EMPTY: Secret = { username: '', value: '' };

/** The stored shape for each kind of credential, or null while it is incomplete. */
function secretPayload(authType: AuthType, { username, value }: Secret): Record<string, string> | null {
  if (authType === SIGN_IN || !value) return null;
  if (authType === 'basic_auth') return username ? { username, password: value } : null;
  return authType === 'bearer_token' ? { token: value } : { secret: value };
}

/** A date means the end of that day in the organization's zone. */
const endOfDay = (date: string, timeZone: string) =>
  date ? zonedDateTimeInputToUtc(`${date}T23:59`, timeZone) : null;

function SecretFields({
  authType,
  value,
  onChange,
}: {
  authType: AuthType;
  value: Secret;
  onChange: (value: Secret) => void;
}) {
  const { t } = useI18n();
  return (
    <>
      {authType === 'basic_auth' ? (
        <TextField
          label={t('automationMarketplace.connection.username')}
          value={value.username}
          onChange={(username) => onChange({ ...value, username })}
          technical
          required
        />
      ) : null}
      <TextField
        label={t(`automationMarketplace.secret.${authType}`)}
        type="password"
        value={value.value}
        technical
        required
        onChange={(next) => onChange({ ...value, value: next })}
        hint={t('automationMarketplace.connection.secretHint')}
      />
    </>
  );
}

interface ProviderRow extends Record<string, unknown> {
  id: string;
  name?: string | null;
  enabled?: boolean | null;
}

export function ConnectionForm({
  onDone,
  onCancel,
}: {
  onDone: (connectionId: string) => void;
  onCancel: () => void;
}) {
  const { t, timeZone } = useI18n();
  const word = useWord();
  const { tenantId } = useScopes([]);
  const [scope, setScope] = useState<Scope>({ type: 'tenant', id: tenantId ?? '' });
  const [name, setName] = useState('');
  const [service, setService] = useState('');
  const [providerId, setProviderId] = useState('');
  const [authType, setAuthType] = useState<AuthType>('api_key');
  const [secret, setSecret] = useState(EMPTY);
  const [expires, setExpires] = useState('');
  const canReadProviders = useCapability(CAP.INTEGRATIONS_READ);
  const providers = useCompleteResourceList<ProviderRow>('providers', undefined, {
    enabled: canReadProviders,
  });
  const create = useWrite(createConnection, t('automationMarketplace.connection.created'));
  const payload = secretPayload(authType, secret);
  const serviceValid = /^[a-z0-9_-]+$/.test(service);
  const ready = Boolean(scope.id && name.trim() && serviceValid && (payload || authType === SIGN_IN));

  return (
    <form
      autoComplete="off"
      onSubmit={(event) => {
        event.preventDefault();
        if (!ready || create.pending) return;
        create.run(
          {
            scopeType: scope.type,
            scopeId: scope.id,
            providerId: providerId || null,
            providerKey: service,
            name: name.trim(),
            authType,
            secret: payload,
            expiresAt: authType === SIGN_IN ? null : endOfDay(expires, timeZone),
          },
          (id) => {
            setSecret(EMPTY);
            onDone(id);
          },
        );
      }}
    >
      <TextField label={t('automationMarketplace.columns.name')} value={name} onChange={setName} required />
      <TextField
        label={t('automationMarketplace.connection.service')}
        value={service}
        onChange={(value) => setService(value.trim().toLowerCase())}
        technical
        required
        hint={t(
          service && !serviceValid
            ? 'automationMarketplace.connection.serviceInvalid'
            : 'automationMarketplace.connection.serviceHint',
        )}
      />
      <SelectField
        label={t('automationMarketplace.connection.provider')}
        value={providerId}
        onChange={setProviderId}
        placeholder={t('automationMarketplace.none')}
        options={(providers.data?.rows ?? [])
          .filter((row) => row.enabled !== false && row.name)
          .map((row) => ({ value: row.id, label: row.name! }))}
        hint={t('automationMarketplace.connection.providerHint')}
      />
      <ScopeFields types={SCOPE_TYPES} value={scope} onChange={setScope} />
      <SelectField
        label={t('automationMarketplace.connection.auth')}
        value={authType}
        onChange={(value) => {
          setAuthType(value as AuthType);
          setSecret(EMPTY);
        }}
        options={AUTH_TYPES.map((value) => ({ value, label: word('auth', value) }))}
        hint={authType === SIGN_IN ? t('automationMarketplace.connection.signInLater') : undefined}
      />
      {authType === SIGN_IN ? null : (
        <>
          <SecretFields authType={authType} value={secret} onChange={setSecret} />
          <TextField
            label={t('automationMarketplace.connection.expires')}
            type="date"
            value={expires}
            onChange={setExpires}
          />
        </>
      )}
      <WriteError error={create.error} />
      <Actions>
        <Button
          type="submit"
          label={t('automationMarketplace.connection.create')}
          kind="primary"
          capability={CAP.AUTOMATION_MARKETPLACE_MANAGE_CONNECTIONS}
          disabled={!ready || create.pending}
        />
        <Button
          label={t('automationMarketplace.form.cancel')}
          kind="ghost"
          disabled={create.pending}
          onClick={onCancel}
        />
      </Actions>
    </form>
  );
}

export function ConnectionPanel({
  connection,
  onLeave = (url) => window.location.assign(url),
}: {
  connection: ConnectionRow;
  /** Sends the browser to the provider's sign-in page. */
  onLeave?: (url: string) => void;
}) {
  const { t, fmtDateTime, timeZone } = useI18n();
  const word = useWord();
  const scopes = useScopes([connection.owner_scope_type]);
  const [mode, setMode] = useState<'details' | 'replace' | 'revoke'>('details');
  const [secret, setSecret] = useState(EMPTY);
  const [expires, setExpires] = useState('');
  const [reason, setReason] = useState('');
  const signsIn = connection.auth_type === SIGN_IN;
  const revoked = connection.status === 'revoked';
  const setUp = useSignInSetUp(connection.id, signsIn && !revoked);
  const check = useWrite(checkConnection);
  const rotate = useWrite(rotateConnection, t('automationMarketplace.connection.replaced'));
  const revoke = useWrite(revokeConnection, t('automationMarketplace.connection.revoked'));
  const start = useWrite(startSignIn);
  const renew = useWrite(renewSignIn);
  const pending = [check, rotate, revoke, start, renew].some((write) => write.pending);
  const payload = secretPayload(connection.auth_type, secret);
  const checked =
    connection.last_tested_at &&
    connection.last_tested_credential_generation === connection.credential_generation;
  const manage = CAP.AUTOMATION_MARKETPLACE_MANAGE_CONNECTIONS;

  if (mode === 'replace') {
    return (
      <form
        autoComplete="off"
        onSubmit={(event) => {
          event.preventDefault();
          if (payload && !pending)
            rotate.run(
              { connectionId: connection.id, secret: payload, expiresAt: endOfDay(expires, timeZone) },
              () => {
                setSecret(EMPTY);
                setMode('details');
              },
            );
        }}
      >
        <p>{t('automationMarketplace.connection.replaceHint')}</p>
        <SecretFields authType={connection.auth_type} value={secret} onChange={setSecret} />
        <TextField
          label={t('automationMarketplace.connection.expires')}
          type="date"
          value={expires}
          onChange={setExpires}
        />
        <WriteError error={rotate.error} />
        <Actions>
          <Button
            type="submit"
            label={t('automationMarketplace.connection.replace')}
            kind="primary"
            capability={manage}
            disabled={!payload || pending}
          />
          <Button
            label={t('automationMarketplace.form.cancel')}
            kind="ghost"
            disabled={pending}
            onClick={() => {
              setSecret(EMPTY);
              setMode('details');
            }}
          />
        </Actions>
      </form>
    );
  }
  if (mode === 'revoke') {
    return (
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (!pending)
            revoke.run({ connectionId: connection.id, reason: reason.trim() }, () => setMode('details'));
        }}
      >
        <p>{t('automationMarketplace.connection.revokeWarning')}</p>
        <TextField label={t('automationMarketplace.form.reason')} value={reason} onChange={setReason} />
        <WriteError error={revoke.error} />
        <Actions>
          <Button
            type="submit"
            label={t('automationMarketplace.connection.revoke')}
            kind="danger"
            capability={manage}
            disabled={pending}
          />
          <Button
            label={t('automationMarketplace.form.cancel')}
            kind="ghost"
            disabled={pending}
            onClick={() => setMode('details')}
          />
        </Actions>
      </form>
    );
  }

  return (
    <>
      <KvGrid
        rows={[
          {
            key: 'status',
            label: t('automationMarketplace.columns.status'),
            value: <StatusChip value={connection.status} />,
          },
          {
            key: 'service',
            label: t('automationMarketplace.connection.service'),
            value: <bdi dir="ltr">{connection.provider_key}</bdi>,
          },
          {
            key: 'auth',
            label: t('automationMarketplace.connection.auth'),
            value: word('auth', connection.auth_type),
          },
          {
            key: 'where',
            label: t('automationMarketplace.columns.where'),
            value: scopes.name({ type: connection.owner_scope_type, id: connection.owner_scope_id }),
          },
          {
            key: 'checked',
            label: t('automationMarketplace.connection.lastCheck'),
            value: checked
              ? fmtDateTime(connection.last_tested_at!)
              : t('automationMarketplace.connection.notChecked'),
          },
          {
            key: 'replaced',
            label: t('automationMarketplace.connection.lastReplaced'),
            value: connection.last_rotated_at ? fmtDateTime(connection.last_rotated_at) : null,
          },
          {
            key: 'expires',
            label: t('automationMarketplace.connection.expires'),
            value: connection.expires_at ? fmtDateTime(connection.expires_at) : null,
          },
        ]}
      />
      {revoked ? (
        <p>{t('automationMarketplace.connection.revokedHint')}</p>
      ) : (
        <p className="field__hint">{t('automationMarketplace.connection.checkHint')}</p>
      )}
      {signsIn && !revoked && setUp.data === false ? (
        <p role="status">{t('automationMarketplace.errors.signInNotSetUp')}</p>
      ) : null}
      {setUp.isError ? <StateView kind="error" onRetry={() => void setUp.refetch()} /> : null}
      <WriteError error={start.error ?? renew.error ?? check.error} />
      {revoked ? null : (
        <Actions>
          {signsIn ? (
            <>
              <Button
                label={t('automationMarketplace.connection.signIn')}
                iconName="external"
                kind="primary"
                capability={manage}
                disabled={setUp.data !== true || pending}
                onClick={() => start.run(connection.id, onLeave)}
              />
              <Button
                label={t('automationMarketplace.connection.renew')}
                iconName="refresh"
                capability={manage}
                disabled={setUp.data !== true || connection.status !== 'ready' || pending}
                onClick={() =>
                  renew.run(connection.id, ({ connected, stillWorks }) =>
                    pushToast(
                      t(
                        connected
                          ? 'automationMarketplace.connection.renewed'
                          : stillWorks
                            ? 'automationMarketplace.connection.renewLater'
                            : 'automationMarketplace.connection.signInAgain',
                      ),
                      connected ? 'good' : 'warn',
                    ),
                  )
                }
              />
            </>
          ) : null}
          <Button
            label={t('automationMarketplace.connection.check')}
            iconName="check"
            kind={signsIn ? undefined : 'primary'}
            capability={manage}
            disabled={pending}
            onClick={() =>
              check.run(connection.id, (found) =>
                pushToast(
                  t(
                    found
                      ? 'automationMarketplace.connection.checkPassed'
                      : 'automationMarketplace.connection.checkFailed',
                  ),
                  found ? 'good' : 'warn',
                ),
              )
            }
          />
          {signsIn ? null : (
            <Button
              label={t('automationMarketplace.connection.replace')}
              iconName="rotate"
              capability={manage}
              disabled={pending}
              onClick={() => setMode('replace')}
            />
          )}
          <Button
            label={t('automationMarketplace.connection.revoke')}
            iconName="trash"
            kind="danger"
            capability={manage}
            disabled={pending}
            onClick={() => setMode('revoke')}
          />
        </Actions>
      )}
    </>
  );
}
