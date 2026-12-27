// health-page.tsx: provider health and the work that runs in the background, under one screen.
import { useNavigate } from '@tanstack/react-router';
import { Button } from '@/components/Button';
import { PageHeader } from '@/components/PageHeader';
import { useScopedSearch } from '@/hooks/useScopedSearch';
import { useRefreshWork } from '@/lib/background-work-queries';
import { CAP } from '@/lib/capabilities';
import { useI18n } from '@/lib/i18n';
import { useIdentity } from '@/lib/identity';
import { LinkedRunsList } from './BackgroundWork';
import { CountTabs } from './CountTabs';
import { HealthModule } from './health';
import { DriverRefusalsList, EventsList, MessagesList, StoppedLabelsList } from './StoppedWork';
import { SystemWork } from './SystemWork';

const VIEWS = {
  messages: MessagesList,
  events: EventsList,
  labels: StoppedLabelsList,
  driver: DriverRefusalsList,
  'linked-runs': LinkedRunsList,
  system: SystemWork,
};

type HealthTab = 'providers' | keyof typeof VIEWS;

export function HealthPage() {
  const { t } = useI18n();
  const navigate = useNavigate();
  const search = useScopedSearch<{ tab?: string }>();
  const refresh = useRefreshWork();
  const identity = useIdentity();
  const can = identity.hasCapability;
  // The server answers these two only for organization and platform accounts.
  const staff = !identity.isPortalUser();
  const options: Array<{ id: HealthTab; label: string }> = [
    { id: 'providers', label: t('requestsJobs.tabs.providers') },
    ...(can(CAP.SHIPMENTS_READ) ? [{ id: 'messages' as const, label: t('requestsJobs.tabs.messages') }] : []),
    ...(can(CAP.WEBHOOKS_READ) ? [{ id: 'events' as const, label: t('backgroundWork.tabs.events') }] : []),
    ...(can(CAP.LABELS_READ) ? [{ id: 'labels' as const, label: t('backgroundWork.tabs.labels') }] : []),
    ...(staff && can(CAP.ROUTES_WRITE)
      ? [{ id: 'driver' as const, label: t('backgroundWork.tabs.driver') }]
      : []),
    ...(can(CAP.WORKFLOWS_READ)
      ? [{ id: 'linked-runs' as const, label: t('requestsJobs.tabs.linkedRuns') }]
      : []),
    ...(staff && can(CAP.OBSERVABILITY_READ)
      ? [{ id: 'system' as const, label: t('backgroundWork.tabs.system') }]
      : []),
  ];
  const tab = options.find((option) => option.id === search.tab)?.id ?? 'providers';
  const tabs =
    options.length > 1 ? (
      <CountTabs
        label={t('requestsJobs.tabs.label')}
        tabs={options}
        value={tab}
        onChange={(next) =>
          void navigate({
            to: '/integrations/health',
            search: (next === 'providers' ? {} : { tab: next }) as never,
          })
        }
      />
    ) : null;

  if (tab === 'providers') return <HealthModule sections={tabs} />;
  const View = VIEWS[tab];
  return (
    <div className="page">
      <PageHeader
        eyebrow={t('integrationsHealth.healthModule.integrations')}
        titleAccent={t('integrationsHealth.healthModule.titleAccent')}
        titlePlain={t('integrationsHealth.healthModule.titlePlain')}
        actions={[
          <Button
            key="refresh"
            label={t('common.refresh')}
            iconName="refresh"
            kind="ghost"
            onClick={refresh}
          />,
        ]}
      />
      {tabs}
      <View />
    </div>
  );
}
