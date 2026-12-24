import { Button } from '@/components/Button';
import { CAP } from '@/lib/capabilities';
import type { ExternalIntakeTokenTarget } from '@/lib/external-intake-token-handoff';
import { fill, useT } from '@/lib/i18n';
import { useIdentity } from '@/lib/identity';
import { useConsoleNavigator } from '@/lib/useConsoleNavigator';
import { usePhoneWidth } from './_use-phone-width';

export function externalIntakeTargetPath(target: ExternalIntakeTokenTarget): string {
  return target === 'api-gateway' ? '/insights/api-gateway' : '/integrations/webhook-tester';
}

const EXTERNAL_INTAKE_WORKSPACE_GROUPS = [
  {
    id: 'setup',
    labelKey: 'integrationsIntake.workspaceToolbar.groups.setup',
    actions: [
      {
        labelKey: 'routes.titles./integrations/sources',
        iconName: 'plug',
        href: '/integrations/sources',
        capability: CAP.WEBHOOKS_READ,
      },
      {
        labelKey: 'routes.titles./integrations/credentials',
        iconName: 'key',
        href: '/integrations/credentials',
        capability: CAP.PROVIDER_AUTH_READ,
      },
      {
        labelKey: 'routes.titles./integrations/mapping',
        iconName: 'git',
        href: '/integrations/mapping',
        capability: CAP.MAPPINGS_READ,
      },
    ],
  },
  {
    id: 'test',
    labelKey: 'integrationsIntake.workspaceToolbar.groups.test',
    actions: [
      {
        labelKey: 'routes.titles./integrations/webhook-tester',
        iconName: 'webhook',
        href: '/integrations/webhook-tester',
        capability: CAP.WEBHOOKS_READ,
      },
      {
        labelKey: 'routes.titles./insights/api-gateway',
        iconName: 'gauge',
        href: '/insights/api-gateway',
        capability: CAP.API_GATEWAY_READ,
      },
    ],
  },
  {
    id: 'review',
    labelKey: 'integrationsIntake.workspaceToolbar.groups.review',
    actions: [
      {
        labelKey: 'integrationsIntake.workspaceToolbar.actions.inboxFailuresReplay',
        iconName: 'download',
        href: '/integrations/intake',
        capability: CAP.WEBHOOKS_READ,
      },
      {
        labelKey: 'integrationsIntake.workspaceToolbar.actions.apiRequestsReplay',
        iconName: 'list',
        href: '/insights/api-gateway?view=requests',
        capability: CAP.API_GATEWAY_READ,
      },
      {
        labelKey: 'integrationsIntake.workspaceToolbar.actions.apiAuthFailures',
        iconName: 'shield',
        href: '/insights/api-gateway?view=auth',
        capability: CAP.API_GATEWAY_READ,
      },
    ],
  },
] as const;

export function ExternalIntakeWorkspaceToolbar({ activePath }: { activePath?: string }) {
  const go = useConsoleNavigator();
  const t = useT();
  const { hasCapability } = useIdentity();
  const isPhone = usePhoneWidth();
  const workspaceLabel = t('integrationsIntake.workspaceToolbar.workspace');

  if (isPhone) {
    return (
      <div className="dash-toolbar" role="toolbar" aria-label={workspaceLabel}>
        <label className="field" style={{ width: '100%' }}>
          <span className="field__label">{t('intakeScreens.stepPicker')}</span>
          <select className="field" value={activePath ?? ''} onChange={(event) => go(event.target.value)}>
            {EXTERNAL_INTAKE_WORKSPACE_GROUPS.map((group) => (
              <optgroup key={group.id} label={t(group.labelKey)}>
                {group.actions.map((action) => (
                  <option key={action.href} value={action.href} disabled={!hasCapability(action.capability)}>
                    {t(action.labelKey)}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>
        </label>
      </div>
    );
  }

  return (
    <div className="dash-toolbar" role="toolbar" aria-label={workspaceLabel}>
      {EXTERNAL_INTAKE_WORKSPACE_GROUPS.map((group) => {
        const groupLabel = t(group.labelKey);
        return (
          <div
            key={group.id}
            className="dash-toolbar__group external-intake-toolbar__group"
            role="group"
            aria-label={fill(t('integrationsIntake.workspaceToolbar.groupAria'), { group: groupLabel })}
          >
            <span className="external-intake-toolbar__group-label">{groupLabel}</span>
            {group.actions.map((action) => {
              const actionLabel = t(action.labelKey);
              const isActive = activePath === action.href;
              return (
                <Button
                  key={action.href}
                  kind={isActive ? 'primary' : 'ghost'}
                  size="sm"
                  iconName={action.iconName}
                  label={actionLabel}
                  capability={action.capability}
                  ariaLabel={fill(
                    t(isActive ? 'intakeScreens.currentStep' : 'integrationsIntake.workspaceToolbar.openActionAria'),
                    { action: actionLabel },
                  )}
                  onClick={() => go(action.href)}
                />
              );
            })}
          </div>
        );
      })}
    </div>
  );
}
