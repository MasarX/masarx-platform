// InstallPanel.tsx: one installed copy, with its update and the choice to keep it separate.
import { useState } from 'react';
import { Link } from '@tanstack/react-router';
import { Button } from '@/components/Button';
import { KvGrid } from '@/components/KvGrid';
import { StateView } from '@/components/StateView';
import { pushToast } from '@/components/toastStore';
import { CAP } from '@/lib/capabilities';
import {
  applyUpgrade,
  forkInstall,
  previewUpgrade,
  type UpgradePreview,
} from '@/lib/data-source/automation-marketplace';
import { fill, useI18n } from '@/lib/i18n';
import { useCapability } from '@/lib/identity';
import { useCompleteResourceList } from '@/lib/queries';
import {
  Actions,
  StatusChip,
  TextField,
  useScopes,
  useWord,
  useWrite,
  WriteError,
  type ConnectionRow,
  type InstallRow,
  type VersionRow,
} from './shared';

interface VariableRow extends Record<string, unknown> {
  id: string;
  variable_key: string;
  value: unknown;
}
interface BindingRow extends Record<string, unknown> {
  id: string;
  binding_key: string;
  connection_id?: string | null;
}

export function InstallPanel({ install }: { install: InstallRow }) {
  const { t, fmtDateTime, fmtNumber } = useI18n();
  const word = useWord();
  const scopes = useScopes([install.target_scope_type]);
  const canReadConnections = useCapability(CAP.AUTOMATION_MARKETPLACE_MANAGE_CONNECTIONS);
  const versions = useCompleteResourceList<VersionRow>('automation_asset_listing_versions', {
    filter: { listing_id: install.listing_id },
  });
  const values = useCompleteResourceList<VariableRow>('automation_asset_install_variables', {
    filter: { install_id: install.id },
  });
  const bindings = useCompleteResourceList<BindingRow>('automation_asset_install_bindings', {
    filter: { install_id: install.id },
  });
  const connections = useCompleteResourceList<ConnectionRow>('integration_connections', undefined, {
    enabled: canReadConnections,
  });
  const [preview, setPreview] = useState<UpgradePreview | null>(null);
  const [forking, setForking] = useState(false);
  const [reason, setReason] = useState('');
  const check = useWrite(previewUpgrade);
  const upgrade = useWrite(applyUpgrade);
  const fork = useWrite(forkInstall, t('automationMarketplace.installed.forked'));
  const pending = check.pending || upgrade.pending || fork.pending;
  const isForked = install.install_status === 'forked' || Boolean(install.forked_at);
  const canChange = install.install_status === 'installed' && !isForked;
  const plugin = install.asset_kind === 'integration_plugin';
  const activated = (install.metadata?.activation_result as { activated?: unknown } | undefined)?.activated;

  const number = (id: string) => {
    const found = versions.data?.rows.find((row) => row.id === id);
    return found
      ? fill(t('automationMarketplace.version'), { number: fmtNumber(found.listing_version_no) })
      : t('automationMarketplace.unknown');
  };
  const details = [
    ...(values.data?.rows ?? []).map((row) => ({
      key: row.id,
      label: row.variable_key,
      value: <bdi>{typeof row.value === 'string' ? row.value : JSON.stringify(row.value)}</bdi>,
    })),
    ...(bindings.data?.rows ?? []).map((row) => ({
      key: row.id,
      label: fill(t('automationMarketplace.install.connection'), { name: row.binding_key }),
      value:
        connections.data?.rows.find((connection) => connection.id === row.connection_id)?.name ??
        t('automationMarketplace.installed.connectionHidden'),
    })),
  ];

  return (
    <>
      <KvGrid
        rows={[
          {
            key: 'status',
            label: t('automationMarketplace.columns.status'),
            value: <StatusChip value={install.install_status} />,
          },
          {
            key: 'version',
            label: t('automationMarketplace.installed.version'),
            value: number(install.current_listing_version_id),
          },
          {
            key: 'where',
            label: t('automationMarketplace.columns.where'),
            value: scopes.name({ type: install.target_scope_type, id: install.target_scope_id }),
          },
          {
            key: 'kind',
            label: t('automationMarketplace.columns.kind'),
            value: word('kind', install.asset_kind),
          },
          ...(typeof activated === 'boolean'
            ? [
                {
                  key: 'start',
                  label: t('automationMarketplace.installed.start'),
                  value: t(
                    activated
                      ? 'automationMarketplace.installed.startedActive'
                      : 'automationMarketplace.installed.startedDraft',
                  ),
                },
              ]
            : []),
          {
            key: 'at',
            label: t('automationMarketplace.columns.installed'),
            value: install.installed_at ? fmtDateTime(install.installed_at) : null,
          },
          ...details,
        ]}
      />
      {values.isError || bindings.isError || versions.isError ? (
        <StateView
          kind="error"
          onRetry={() => {
            void values.refetch();
            void bindings.refetch();
            void versions.refetch();
          }}
        />
      ) : null}
      {install.metadata?.pending_plugin_version_id ? (
        <p role="status">
          {t('automationMarketplace.installed.staged')}{' '}
          <Link to="/integrations/catalog" search={{ focus: install.installed_resource_id ?? '' } as never}>
            {t('automationMarketplace.installed.openPlugin')}
          </Link>
        </p>
      ) : null}
      {isForked ? <p>{t('automationMarketplace.installed.forkedHint')}</p> : null}
      {preview ? (
        <p role="status">
          {preview.hasChanges && !preview.forked
            ? fill(t('automationMarketplace.installed.change'), {
                from: number(preview.fromVersionId),
                to: number(preview.toVersionId),
              })
            : t('automationMarketplace.installed.upToDate')}
          {preview.hasChanges && !preview.forked
            ? ` ${t(plugin ? 'automationMarketplace.installed.changePlugin' : 'automationMarketplace.installed.changeWorkflow')}`
            : ''}
        </p>
      ) : null}
      <WriteError error={upgrade.error ?? check.error ?? fork.error} />
      {canChange && !forking ? (
        <Actions>
          {preview?.hasChanges && !preview.forked ? (
            <Button
              label={t('automationMarketplace.installed.apply')}
              kind="primary"
              capability={CAP.AUTOMATION_MARKETPLACE_UPGRADE}
              disabled={pending}
              onClick={() =>
                upgrade.run({ installId: install.id, versionId: preview.toVersionId }, (outcome) => {
                  setPreview(null);
                  pushToast(
                    t(
                      outcome === 'staged'
                        ? 'automationMarketplace.installed.staged'
                        : 'automationMarketplace.installed.applied',
                    ),
                    'good',
                  );
                })
              }
            />
          ) : (
            <Button
              label={t('automationMarketplace.installed.check')}
              iconName="refresh"
              kind="primary"
              capability={CAP.AUTOMATION_MARKETPLACE_UPGRADE}
              disabled={pending}
              onClick={() => check.run(install.id, setPreview)}
            />
          )}
          <Button
            label={t('automationMarketplace.installed.fork')}
            iconName="git"
            capability={CAP.AUTOMATION_MARKETPLACE_UPGRADE}
            disabled={pending}
            onClick={() => setForking(true)}
          />
        </Actions>
      ) : null}
      {canChange && forking ? (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (!pending) fork.run({ installId: install.id, reason: reason.trim() }, () => setForking(false));
          }}
        >
          <p>{t('automationMarketplace.installed.forkWarning')}</p>
          <TextField label={t('automationMarketplace.form.reason')} value={reason} onChange={setReason} />
          <Actions>
            <Button
              type="submit"
              label={t('automationMarketplace.installed.forkConfirm')}
              kind="primary"
              capability={CAP.AUTOMATION_MARKETPLACE_UPGRADE}
              disabled={pending}
            />
            <Button
              label={t('automationMarketplace.form.cancel')}
              kind="ghost"
              disabled={pending}
              onClick={() => setForking(false)}
            />
          </Actions>
        </form>
      ) : null}
    </>
  );
}
