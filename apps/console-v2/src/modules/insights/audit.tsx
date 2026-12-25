// audit.tsx: the audit log. "Activity" is the readable, tamper-evident trail (`audit_events`);
// "Record changes" is every stored row change of the last 30 days (`audit_table_changes`).
// Both need `audit_log.read`, which the server checks as well.
import { useState } from 'react';
import { PageHeader } from '@/components/PageHeader';
import { StateView } from '@/components/StateView';
import { useScopedSearch } from '@/hooks/useScopedSearch';
import { CAP } from '@/lib/capabilities';
import { useI18n } from '@/lib/i18n';
import { useCapability } from '@/lib/identity';
import { AuditActivity } from './_audit-activity';
import { AuditRecords } from './_audit-records';
import { InsightsTabs } from './_tabs';

export function AuditModule() {
  const { t } = useI18n();
  const canRead = useCapability(CAP.AUDIT_LOG_READ);
  const { tab: linked } = useScopedSearch<{ tab?: string }>();
  const [tab, setTab] = useState(linked === 'records' ? 'records' : 'activity');

  return (
    <div className="page">
      <PageHeader moduleKey="audit" />
      {canRead ? (
        <InsightsTabs
          label={t('insightsAudit.tabs.label')}
          value={tab}
          onChange={setTab}
          tabs={[
            { key: 'activity', label: t('insightsAudit.tabs.activity') },
            { key: 'records', label: t('insightsAudit.tabs.records') },
          ]}
        >
          {tab === 'activity' ? <AuditActivity /> : <AuditRecords />}
        </InsightsTabs>
      ) : (
        <StateView
          kind="denied"
          capability={CAP.AUDIT_LOG_READ}
          hint={t('insightsAudit.states.deniedNoPermission')}
        />
      )}
    </div>
  );
}
