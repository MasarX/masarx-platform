// health-page.tsx: provider health, sent messages and linked runs under one screen.
import { useNavigate } from '@tanstack/react-router';
import { PageHeader } from '@/components/PageHeader';
import { useScopedSearch } from '@/hooks/useScopedSearch';
import { CAP } from '@/lib/capabilities';
import { useI18n } from '@/lib/i18n';
import { useCapability } from '@/lib/identity';
import { LinkedRunsList, MessagesList } from './BackgroundWork';
import { CountTabs } from './CountTabs';
import { HealthModule } from './health';

type HealthTab = 'providers' | 'messages' | 'linked-runs';

export function HealthPage() {
  const { t } = useI18n();
  const navigate = useNavigate();
  const search = useScopedSearch<{ tab?: string }>();
  const canReadMessages = useCapability(CAP.SHIPMENTS_READ);
  const canReadRuns = useCapability(CAP.WORKFLOWS_READ);
  const options: Array<{ id: HealthTab; label: string }> = [
    { id: 'providers', label: t('requestsJobs.tabs.providers') },
    ...(canReadMessages ? [{ id: 'messages' as const, label: t('requestsJobs.tabs.messages') }] : []),
    ...(canReadRuns ? [{ id: 'linked-runs' as const, label: t('requestsJobs.tabs.linkedRuns') }] : []),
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
  return (
    <div className="page">
      <PageHeader
        eyebrow={t('integrationsHealth.healthModule.integrations')}
        titleAccent={t('integrationsHealth.healthModule.titleAccent')}
        titlePlain={t('integrationsHealth.healthModule.titlePlain')}
      />
      {tabs}
      {tab === 'messages' ? <MessagesList /> : <LinkedRunsList />}
    </div>
  );
}
