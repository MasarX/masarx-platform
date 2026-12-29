import { useEffect, useMemo, useState } from 'react';
import { Button } from '@/components/Button';
import { Icon } from '@/components/Icon';
import { useIdentity } from '@/lib/identity';
import { useOnboardingReadiness } from '@/lib/queries';
import { useConsoleNavigator } from '@/lib/useConsoleNavigator';
import { fill, useI18n } from '@/lib/i18n';
import {
  ACTIVATION_CHECKLIST_VERSION,
  activationChecklistDismissalKey,
  activationChecklistItems,
  type ActivationChecklistItemKey,
} from '../../../../packages/ui/src/onboarding/activation-checklist';

const PATHS: Record<ActivationChecklistItemKey, string> = {
  settings: '/platform/organization-settings',
  workflows: '/workflows/bindings',
  connections: '/integrations/catalog',
  labels: '/platform/labels',
};

const legacyKey = (organizationId: string) => `console-v2.getting-started.${organizationId}`;

export function ActivationChecklist() {
  const identity = useIdentity();
  const { t } = useI18n();
  const navigate = useConsoleNavigator();
  const organizationId = identity.currentTenantId();
  const userId = identity.user.id;
  const scopeType = identity.currentScopeType();
  if (!organizationId || !userId || scopeType !== 'tenant' || identity.supportSession) return null;
  return (
    <ActivationChecklistForOrganization
      organizationId={organizationId}
      userId={userId}
      navigate={navigate}
      t={t}
    />
  );
}

function ActivationChecklistForOrganization({
  organizationId,
  userId,
  navigate,
  t,
}: {
  organizationId: string;
  userId: string;
  navigate: (href: string) => void;
  t: (path: string, fallback?: string) => string;
}) {
  const query = useOnboardingReadiness('tenant', organizationId);
  const storageKey = useMemo(
    () => activationChecklistDismissalKey(userId, organizationId, ACTIVATION_CHECKLIST_VERSION),
    [organizationId, userId],
  );
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    try {
      // Remove the old tenant-only key. It could hide another user's checklist.
      localStorage.removeItem(legacyKey(organizationId));
      setDismissed(localStorage.getItem(storageKey) === '1');
    } catch {
      setDismissed(false);
    }
  }, [organizationId, storageKey]);

  if (dismissed || query.isPending) return null;
  if (query.isError || !query.data) {
    return (
      <section
        className="start-card"
        aria-labelledby="activation-card-title"
        data-testid="activation-checklist-error"
      >
        <header className="start-card__head">
          <h2 id="activation-card-title">{t('dashboard.activation.title')}</h2>
          <span>{t('dashboard.activation.unavailable')}</span>
        </header>
      </section>
    );
  }

  const items = activationChecklistItems(query.data);
  if (!items.length || items.every((item) => item.completed)) return null;
  const done = items.filter((item) => item.completed).length;
  const dismiss = () => {
    try {
      localStorage.setItem(storageKey, '1');
    } catch {
      // Storage is optional. The checklist remains usable for this render.
    }
    setDismissed(true);
  };

  return (
    <section
      className="start-card"
      aria-labelledby="activation-card-title"
      data-testid="activation-checklist"
    >
      <header className="start-card__head">
        <h2 id="activation-card-title">{t('dashboard.activation.title')}</h2>
        <span>{fill(t('dashboard.activation.progress'), { done, total: items.length })}</span>
        <Button label={t('dashboard.activation.hide')} kind="ghost" size="sm" onClick={dismiss} />
      </header>
      <details open>
        <summary className="sr-only">{t('dashboard.activation.details')}</summary>
        <ol className="start-card__steps">
          {items.map((item) => (
            <li key={item.key} className={item.completed ? 'is-done' : undefined}>
              {item.completed ? (
                <span>
                  <Icon name="check" size={14} />
                  {t(`dashboard.activation.steps.${item.key}`)}
                  <span className="sr-only">{t('dashboard.activation.done')}</span>
                </span>
              ) : (
                <button type="button" onClick={() => navigate(PATHS[item.key])}>
                  <Icon name="plus" size={14} />
                  {t(`dashboard.activation.steps.${item.key}`)}
                </button>
              )}
            </li>
          ))}
        </ol>
      </details>
    </section>
  );
}
