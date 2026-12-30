import { useState } from 'react';
import { Button } from '@/components/Button';
import { Chip, type ChipKind } from '@/components/Chip';
import { StateView } from '@/components/StateView';
import { pushToast } from '@/components/toastStore';
import { useI18n } from '@/lib/i18n';
import { useAcknowledgeUpgradeNotice, useUpgradeNoticeDashboard } from '@/lib/queries';
import type { UpgradeNoticeRecord } from '@/lib/data-source';

const STATUS_TONE: Record<UpgradeNoticeRecord['remediation_status'], ChipKind> = {
  open: 'danger',
  in_progress: 'warn',
  resolved: 'good',
};

export function UpgradeNoticesPanel() {
  const { t } = useI18n();
  const query = useUpgradeNoticeDashboard();
  const acknowledge = useAcknowledgeUpgradeNotice();
  const [expanded, setExpanded] = useState<string | null>(null);
  const records = query.data?.records ?? [];
  const setStatus = (row: UpgradeNoticeRecord, status: UpgradeNoticeRecord['remediation_status']) => {
    acknowledge.mutate(
      { notice_type: row.notice_type, record_id: row.record_id, remediation_status: status },
      {
        onSuccess: () => pushToast(t('dashboard.upgradeNotices.saved'), 'good'),
        onError: (error) =>
          pushToast(error instanceof Error ? error.message : t('dashboard.upgradeNotices.failed'), 'danger'),
      },
    );
  };

  return (
    <section className="card" aria-labelledby="upgrade-notices-title" style={{ marginBlock: 16 }}>
      <div
        className="card__header"
        style={{ display: 'flex', justifyContent: 'space-between', gap: 12, alignItems: 'center' }}
      >
        <div>
          <h2 id="upgrade-notices-title" className="card__title">
            {t('dashboard.upgradeNotices.title')}
          </h2>
          <p className="card__subtitle">{t('dashboard.upgradeNotices.subtitle')}</p>
        </div>
        <Chip label={String(query.data?.total ?? 0)} kind={records.length ? 'danger' : 'good'} size="sm" />
      </div>
      {query.isPending ? <StateView kind="loading" title={t('dashboard.upgradeNotices.loading')} /> : null}
      {query.isError ? (
        <StateView
          kind="error"
          title={t('dashboard.upgradeNotices.error')}
          onRetry={() => void query.refetch()}
        />
      ) : null}
      {!query.isPending && !query.isError && !records.length ? (
        <StateView kind="empty" title={t('dashboard.upgradeNotices.empty')} />
      ) : null}
      {records.length ? (
        <ul style={{ listStyle: 'none', padding: 0, margin: 0 }}>
          {records.map((row) => {
            const open = expanded === `${row.notice_type}:${row.record_id}`;
            const label = t(`dashboard.upgradeNotices.types.${row.notice_type}`);
            return (
              <li
                key={`${row.notice_type}:${row.record_id}`}
                style={{ borderTop: '1px solid var(--line)', padding: '10px 0' }}
              >
                <button
                  type="button"
                  aria-expanded={open}
                  onClick={() => setExpanded(open ? null : `${row.notice_type}:${row.record_id}`)}
                  style={{
                    background: 'none',
                    border: 0,
                    padding: 0,
                    width: '100%',
                    textAlign: 'start',
                    cursor: 'pointer',
                  }}
                >
                  <span
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      gap: 12,
                      alignItems: 'center',
                    }}
                  >
                    <span>
                      <strong>{label}</strong>{' '}
                      <span className="mono">
                        <bdi>{row.record_id}</bdi>
                      </span>
                    </span>
                    <Chip
                      label={t(`dashboard.upgradeNotices.status.${row.remediation_status}`)}
                      kind={STATUS_TONE[row.remediation_status]}
                      size="xs"
                    />
                  </span>
                </button>
                {open ? (
                  <div role="region" aria-label={label} style={{ paddingTop: 8 }}>
                    <p>{t(`dashboard.upgradeNotices.reasons.${row.reason}`, row.reason)}</p>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                      {row.remediation_status !== 'in_progress' ? (
                        <Button
                          label={t('dashboard.upgradeNotices.actions.acknowledge')}
                          kind="ghost"
                          size="sm"
                          disabled={acknowledge.isPending}
                          onClick={() => setStatus(row, 'in_progress')}
                        />
                      ) : null}
                      {row.remediation_status !== 'resolved' ? (
                        <Button
                          label={t('dashboard.upgradeNotices.actions.resolve')}
                          kind="primary"
                          size="sm"
                          disabled={acknowledge.isPending}
                          onClick={() => setStatus(row, 'resolved')}
                        />
                      ) : null}
                      {row.remediation_status !== 'open' ? (
                        <Button
                          label={t('dashboard.upgradeNotices.actions.reopen')}
                          kind="ghost"
                          size="sm"
                          disabled={acknowledge.isPending}
                          onClick={() => setStatus(row, 'open')}
                        />
                      ) : null}
                    </div>
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}
    </section>
  );
}
