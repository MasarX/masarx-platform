// InstallForm.tsx: install a copy of a listing, as a draft or switched on.
import { useState } from 'react';
import { Button } from '@/components/Button';
import { CAP } from '@/lib/capabilities';
import { installListing } from '@/lib/data-source/automation-marketplace';
import { fill, useI18n } from '@/lib/i18n';
import { useCapability } from '@/lib/identity';
import { useCompleteResourceList } from '@/lib/queries';
import { readRequirements, typedValues } from './manifest';
import {
  Actions,
  ScopeFields,
  SelectField,
  TextField,
  useScopes,
  useWrite,
  WriteError,
  type ConnectionRow,
  type Scope,
  type VersionRow,
} from './shared';

export function InstallForm({
  version,
  onDone,
  onCancel,
}: {
  version: VersionRow;
  onDone: (installId: string) => void;
  onCancel: () => void;
}) {
  const { t } = useI18n();
  const needs = readRequirements(version.manifest);
  const { tenantId } = useScopes([]);
  const firstType = needs.scopeTypes[0] ?? 'tenant';
  const [scope, setScope] = useState<Scope>({
    type: firstType,
    id: firstType === 'tenant' ? (tenantId ?? '') : '',
  });
  const [entered, setEntered] = useState<Record<string, string>>({});
  const [chosen, setChosen] = useState<Record<string, string>>({});
  const [activate, setActivate] = useState(false);
  const canUseConnections = useCapability(CAP.AUTOMATION_MARKETPLACE_MANAGE_CONNECTIONS);
  const connections = useCompleteResourceList<ConnectionRow>('integration_connections', undefined, {
    enabled: canUseConnections && needs.connections.length > 0,
  });
  const install = useWrite(
    installListing,
    t(activate ? 'automationMarketplace.install.doneActive' : 'automationMarketplace.install.doneDraft'),
  );

  // The server accepts only a ready connection that belongs to the same place as the copy.
  const usable = (connections.data?.rows ?? []).filter(
    (row) => row.status === 'ready' && row.owner_scope_type === scope.type && row.owner_scope_id === scope.id,
  );
  const ready =
    Boolean(scope.id) &&
    needs.values.every(
      ({ key, type }) =>
        (entered[key] ?? '').trim() && (type !== 'number' || Number.isFinite(Number(entered[key]))),
    ) &&
    needs.connections.every(({ key }) => usable.some((row) => row.id === chosen[key]));

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        if (!ready || install.pending) return;
        install.run(
          {
            versionId: version.id,
            scopeType: scope.type,
            scopeId: scope.id,
            values: typedValues(needs.values, entered),
            connections: Object.fromEntries(needs.connections.map(({ key }) => [key, chosen[key]!])),
            activate,
          },
          onDone,
        );
      }}
    >
      <ScopeFields
        types={needs.scopeTypes}
        value={scope}
        onChange={(next) => {
          setScope(next);
          setChosen({});
        }}
      />
      {needs.values.map(({ key, type }) =>
        type === 'yes_no' ? (
          <SelectField
            key={key}
            label={key}
            value={entered[key] ?? ''}
            onChange={(value) => setEntered({ ...entered, [key]: value })}
            placeholder={t('automationMarketplace.form.choose')}
            options={[
              { value: 'yes', label: t('automationMarketplace.yes') },
              { value: 'no', label: t('automationMarketplace.no') },
            ]}
          />
        ) : (
          <TextField
            key={key}
            label={key}
            type={type}
            value={entered[key] ?? ''}
            onChange={(value) => setEntered({ ...entered, [key]: value })}
            required
          />
        ),
      )}
      {needs.connections.map(({ key, authTypes }) => {
        const options = usable
          .filter((row) => !authTypes.length || authTypes.includes(row.auth_type))
          .map((row) => ({ value: row.id, label: row.name }));
        return (
          <SelectField
            key={key}
            label={fill(t('automationMarketplace.install.connection'), { name: key })}
            value={chosen[key] ?? ''}
            onChange={(value) => setChosen({ ...chosen, [key]: value })}
            options={options}
            placeholder={t('automationMarketplace.form.choose')}
            hint={
              connections.isError
                ? t('automationMarketplace.install.connectionsFailed')
                : options.length || connections.isLoading
                  ? undefined
                  : t('automationMarketplace.install.noConnection')
            }
          />
        );
      })}
      <label style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
        <input type="checkbox" checked={activate} onChange={(event) => setActivate(event.target.checked)} />
        {t('automationMarketplace.install.activate')}
      </label>
      <p className="field__hint">
        {t(activate ? 'automationMarketplace.install.activeHint' : 'automationMarketplace.install.draftHint')}
      </p>
      <WriteError error={install.error} />
      <Actions>
        <Button
          type="submit"
          kind="primary"
          disabled={!ready || install.pending}
          capabilities={[
            CAP.AUTOMATION_MARKETPLACE_INSTALL,
            ...(needs.connections.length ? [CAP.AUTOMATION_MARKETPLACE_MANAGE_CONNECTIONS] : []),
          ]}
          label={t(
            activate
              ? 'automationMarketplace.install.submitActive'
              : 'automationMarketplace.install.submitDraft',
          )}
        />
        <Button
          label={t('automationMarketplace.form.cancel')}
          kind="ghost"
          disabled={install.pending}
          onClick={onCancel}
        />
      </Actions>
    </form>
  );
}
