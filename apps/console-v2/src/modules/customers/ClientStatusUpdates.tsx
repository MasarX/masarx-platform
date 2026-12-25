// ClientStatusUpdates.tsx: where delivery partner status updates are passed on to one client
// (`client_webhook_policy`), which statuses go and how MasarX signs in to the client's system.
import { useState } from 'react';
import { Button } from '@/components/Button';
import { RuleLoadState, RuleSaveBar, RuleSource, toastRuleResult } from '@/components/RuleParts';
import { StateView } from '@/components/StateView';
import { UseDefaultSetting } from '@/components/UseDefaultSetting';
import { getLookups } from '@/lib/api';
import { CAP } from '@/lib/capabilities';
import {
  checkClientUpdates,
  isSignInMode,
  NO_SIGN_IN,
  readClientUpdates,
  SIGN_IN_TYPES,
  STATUS_MODES,
  writeClientUpdates,
  type ClientUpdateForm,
  type StatusMode,
} from '@/lib/client-update-policy';
import { useI18n } from '@/lib/i18n';
import { useCapability } from '@/lib/identity';
import { useRuleSetting } from '@/lib/integration-rules';
import { useResourceList } from '@/lib/queries';
import { ModuleTabPanel, ModuleTabs } from '../platform/module-tabs';
import { ClientUpdateDeliveries, ClientUpdateKey } from './ClientUpdateDeliveries';

const ROOT = 'integrationRules.client';
const TABS = ['settings', 'deliveries', 'key'] as const;

interface CredentialRow extends Record<string, unknown> {
  id: string;
  auth_type?: string | null;
  status?: string | null;
  provider_label?: string | null;
}

type Setting = ReturnType<typeof useRuleSetting>;

function UpdatesForm({
  clientId,
  setting,
  onDone,
  onOpenHistory,
}: {
  clientId: string;
  setting: Setting;
  onDone: () => void;
  onOpenHistory: () => void;
}) {
  const { t } = useI18n();
  const canSeeCredentials = useCapability(CAP.PROVIDER_AUTH_READ);
  const canSeeHistory = useCapability(CAP.OBSERVABILITY_READ);
  const credentials = useResourceList<CredentialRow>(
    'integration_credential_directory',
    { page_size: 500 },
    { enabled: canSeeCredentials },
  );
  const [initial] = useState(() => readClientUpdates(setting.value));
  const [form, setForm] = useState(initial);
  const patch = (next: Partial<ClientUpdateForm>) => setForm((prev) => ({ ...prev, ...next }));

  const types: readonly string[] = isSignInMode(form.signIn) ? SIGN_IN_TYPES[form.signIn] : [];
  const usable = (credentials.data?.rows ?? []).filter(
    (row) => types.includes(row.auth_type ?? '') && row.status !== 'revoked' && row.status !== 'expired',
  );
  const problem = checkClientUpdates(form);

  return (
    <div style={{ textAlign: 'start' }} data-testid="client-updates-form">
      <p style={{ marginBottom: 12 }}>{t(`${ROOT}.note`)}</p>
      <RuleSource setting={setting} inheritedHint={t(`${ROOT}.inheritedHint`)} />
      {setting.isOwn && setting.ready ? (
        <div style={{ marginBottom: 12 }}>
          <UseDefaultSetting
            override={{ category: 'client_webhook_policy', scopeType: 'client', scopeId: clientId }}
            effect={t('settingsOverrides.clientUpdates')}
            capability={CAP.SETTINGS_REQUEST}
            needsApproval={setting.needsApproval}
            onDone={onDone}
          />
        </div>
      ) : null}
      <label style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 12 }}>
        <input
          type="checkbox"
          checked={form.enabled}
          onChange={(event) => patch({ enabled: event.target.checked })}
        />
        {t(`${ROOT}.enabled`)}
      </label>
      <label className="field">
        <span className="field__label">{t(`${ROOT}.url`)}</span>
        <input
          type="url"
          dir="ltr"
          value={form.url}
          onChange={(event) => patch({ url: event.target.value.trim() })}
        />
      </label>
      <label className="field">
        <span className="field__label">{t(`${ROOT}.statusMode`)}</span>
        <select
          value={form.statusMode}
          onChange={(event) => patch({ statusMode: event.target.value as StatusMode })}
        >
          {STATUS_MODES.map((mode) => (
            <option key={mode} value={mode}>
              {t(`${ROOT}.statusModes.${mode}`)}
            </option>
          ))}
        </select>
      </label>
      {form.statusMode === 'all' ? null : (
        <fieldset style={{ border: 0, padding: 0, margin: '0 0 12px' }}>
          <legend className="field__label">{t(`${ROOT}.statuses`)}</legend>
          <div
            style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(150px, 1fr))', gap: 6 }}
          >
            {getLookups('shipment_status').map((status) => (
              <label key={status.value} style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                <input
                  type="checkbox"
                  checked={form.statuses.includes(status.value)}
                  onChange={(event) =>
                    patch({
                      statuses: event.target.checked
                        ? [...form.statuses, status.value]
                        : form.statuses.filter((value) => value !== status.value),
                    })
                  }
                />
                {status.label}
              </label>
            ))}
          </div>
        </fieldset>
      )}
      <label style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 12 }}>
        <input
          type="checkbox"
          checked={form.internalChanges}
          onChange={(event) => patch({ internalChanges: event.target.checked })}
        />
        {t(`${ROOT}.internal`)}
      </label>
      <label className="field">
        <span className="field__label">{t(`${ROOT}.signIn`)}</span>
        <select
          value={form.signIn}
          disabled={!canSeeCredentials}
          onChange={(event) =>
            patch({
              signIn: event.target.value as ClientUpdateForm['signIn'],
              credentialId: '',
              apiKeyHeader: '',
            })
          }
        >
          {[NO_SIGN_IN, ...Object.keys(SIGN_IN_TYPES), ...(initial.signIn === 'other' ? ['other'] : [])].map(
            (mode) => (
              <option key={mode} value={mode}>
                {t(`${ROOT}.signIns.${mode}`)}
              </option>
            ),
          )}
        </select>
        {canSeeCredentials ? null : <span className="field__hint">{t(`${ROOT}.credentialsDenied`)}</span>}
      </label>
      {isSignInMode(form.signIn) ? (
        <label className="field">
          <span className="field__label">{t(`${ROOT}.credential`)}</span>
          <select
            value={form.credentialId}
            disabled={!canSeeCredentials || credentials.isLoading}
            onChange={(event) => patch({ credentialId: event.target.value })}
          >
            <option value="">{t(`${ROOT}.chooseCredential`)}</option>
            {form.credentialId && !usable.some((row) => row.id === form.credentialId) ? (
              <option value={form.credentialId}>{t(`${ROOT}.currentCredential`)}</option>
            ) : null}
            {usable.map((row) => (
              <option key={row.id} value={row.id}>
                {row.provider_label || t(`${ROOT}.credential`)}
              </option>
            ))}
          </select>
          {credentials.isSuccess && usable.length === 0 ? (
            <span className="field__hint">{t(`${ROOT}.noCredentials`)}</span>
          ) : null}
        </label>
      ) : null}
      {form.signIn === 'api_key_header' ? (
        <label className="field">
          <span className="field__label">{t(`${ROOT}.header`)}</span>
          <input
            dir="ltr"
            value={form.apiKeyHeader}
            onChange={(event) => patch({ apiKeyHeader: event.target.value.trim() })}
          />
        </label>
      ) : null}
      {canSeeHistory ? (
        <Button label={t(`${ROOT}.history`)} iconName="history" kind="ghost" onClick={onOpenHistory} />
      ) : null}
      <div style={{ marginTop: 12 }}>
        <RuleSaveBar
          setting={setting}
          problem={
            problem
              ? t(`${ROOT}.problem.${problem}`)
              : JSON.stringify(form) === JSON.stringify(initial)
                ? t('integrationRules.noChange')
                : null
          }
          edit={(current) => writeClientUpdates(current, initial, form)}
          onSaved={(result) => {
            toastRuleResult(result, t);
            onDone();
          }}
        />
      </div>
    </div>
  );
}

export function ClientStatusUpdates({
  clientId,
  onDone,
  onOpenHistory,
}: {
  clientId: string;
  onDone: () => void;
  onOpenHistory: () => void;
}) {
  const { t } = useI18n();
  const [tab, setTab] = useState<(typeof TABS)[number]>('settings');
  return (
    <>
      <ModuleTabs
        idPrefix="client-updates"
        label={t('selfService.updates.tabsLabel')}
        tabs={TABS.map((key) => ({ key, label: t(`selfService.updates.tabs.${key}`) }))}
        active={tab}
        onChange={setTab}
      />
      <ModuleTabPanel idPrefix="client-updates" active={tab}>
        {tab === 'settings' ? (
          <UpdateSettings clientId={clientId} onDone={onDone} onOpenHistory={onOpenHistory} />
        ) : tab === 'deliveries' ? (
          <ClientUpdateDeliveries clientId={clientId} />
        ) : (
          <ClientUpdateKey clientId={clientId} />
        )}
      </ModuleTabPanel>
    </>
  );
}

function UpdateSettings({
  clientId,
  onDone,
  onOpenHistory,
}: {
  clientId: string;
  onDone: () => void;
  onOpenHistory: () => void;
}) {
  const canRead = useCapability(CAP.SETTINGS_READ);
  const setting = useRuleSetting('client_webhook_policy', 'client', clientId, canRead);
  if (!canRead) return <StateView kind="denied" capability={CAP.SETTINGS_READ} />;
  if (!setting.query.isSuccess) return <RuleLoadState setting={setting} />;
  return <UpdatesForm clientId={clientId} setting={setting} onDone={onDone} onOpenHistory={onOpenHistory} />;
}
