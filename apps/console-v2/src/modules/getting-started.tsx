// getting-started.tsx: the first steps of a new organization, on Home. Each step is ticked from the
// organization's own records, and the list goes away when they are all done or someone hides it.
import { useEffect, useState, type MouseEvent } from 'react';
import { Button } from '@/components/Button';
import { Icon } from '@/components/Icon';
import { CAP } from '@/lib/capabilities';
import { fill, useI18n } from '@/lib/i18n';
import { useIdentity } from '@/lib/identity';
import { useDashboardWorkCounts } from '@/lib/queries';
import { useConsoleNavigator } from '@/lib/useConsoleNavigator';

interface Step {
  /** Copy under dashboard.start.steps. */
  id: string;
  resource: string;
  capability: string;
  href: string;
  /** Records needed before the step counts as done. */
  needs: number;
}

const STEPS: Step[] = [
  // The first administrator is already a user.
  { id: 'team', resource: 'users', capability: CAP.USERS_MANAGE, href: '/platform/users', needs: 2 },
  { id: 'branch', resource: 'branches', capability: CAP.BRANCHES_WRITE, href: '/network/branches', needs: 1 },
  { id: 'client', resource: 'clients', capability: CAP.CLIENTS_WRITE, href: '/customers/clients', needs: 1 },
  { id: 'sender', resource: 'senders', capability: CAP.SENDERS_WRITE, href: '/customers/senders', needs: 1 },
  {
    id: 'shipment',
    resource: 'shipments',
    capability: CAP.SHIPMENTS_WRITE,
    href: '/operate/shipments',
    needs: 1,
  },
];

const storageKey = (tenantId: string) => `console-v2.getting-started.${tenantId}`;

export function GettingStarted() {
  const identity = useIdentity();
  const tenantId = identity.currentTenantId();
  // Platform staff and support visits set nothing up here.
  if (!tenantId || identity.currentScopeType() !== 'tenant' || identity.supportSession) return null;
  return <GettingStartedList key={tenantId} tenantId={tenantId} />;
}

function GettingStartedList({ tenantId }: { tenantId: string }) {
  const { hasCapability } = useIdentity();
  const { t } = useI18n();
  const go = useConsoleNavigator();
  const [hidden, setHidden] = useState(() => localStorage.getItem(storageKey(tenantId)) !== null);
  const allowed = hidden ? [] : STEPS.filter((step) => hasCapability(step.capability));
  const { data } = useDashboardWorkCounts(allowed.map((step) => step.resource));

  const totals = new Map((data ?? []).map((row) => [row.resource, row.total]));
  // A step whose records this role cannot count is left out, because it could never be ticked.
  const steps = allowed.flatMap((step) => {
    const total = totals.get(step.resource);
    return typeof total === 'number' ? [{ ...step, done: total >= step.needs }] : [];
  });
  const done = steps.filter((step) => step.done).length;
  const finished = steps.length > 0 && steps.length === allowed.length && done === steps.length;

  // Remember it, so that a running organization is not counted again on every visit.
  useEffect(() => {
    if (finished) localStorage.setItem(storageKey(tenantId), 'done');
  }, [finished, tenantId]);

  if (hidden || done === steps.length) return null;

  const hide = () => {
    localStorage.setItem(storageKey(tenantId), 'hidden');
    setHidden(true);
  };
  const open = (event: MouseEvent<HTMLAnchorElement>, href: string) => {
    if (event.button !== 0 || event.metaKey || event.altKey || event.ctrlKey || event.shiftKey) return;
    event.preventDefault();
    go(href);
  };

  return (
    <section className="start-card" aria-labelledby="start-card-title" data-testid="getting-started">
      <header className="start-card__head">
        <h2 id="start-card-title">{t('dashboard.start.title')}</h2>
        <span>{fill(t('dashboard.start.progress'), { done, total: steps.length })}</span>
        <Button label={t('dashboard.start.hide')} kind="ghost" size="sm" onClick={hide} />
      </header>
      <ol className="start-card__steps">
        {steps.map((step) => (
          <li key={step.id} className={step.done ? 'is-done' : undefined}>
            {step.done ? (
              <span>
                <Icon name="check" size={14} />
                {t(`dashboard.start.steps.${step.id}`)}
                <span className="sr-only">{t('dashboard.start.done')}</span>
              </span>
            ) : (
              <a href={step.href} onClick={(event) => open(event, step.href)}>
                <Icon name="plus" size={14} />
                {t(`dashboard.start.steps.${step.id}`)}
              </a>
            )}
          </li>
        ))}
      </ol>
    </section>
  );
}
