// The contract and work behind a dispute, shown inside the dispute drawer.
import { Button } from '@/components/Button';
import { KvGrid, type KvRow } from '@/components/KvGrid';
import { CAP } from '@/lib/capabilities';
import { useI18n } from '@/lib/i18n';
import { useCapability } from '@/lib/identity';
import { useDisputeWorkspace, type Json } from '@/lib/marketplace-contracts-queries';
import { useConsoleNavigator } from '@/lib/useConsoleNavigator';
import { NetworkChip } from '../_network-labels';
import { isOpenDispute, record, reversalOf, text } from './model';
import { contractHref, Hint, LoadState, Section, useContractNames } from './parts';

export function DisputeWorkspace({ disputeId }: { disputeId: string }) {
  const canRead = useCapability(CAP.MARKETPLACE_DISPUTES_READ);
  const workspace = useDisputeWorkspace(disputeId, canRead);
  if (!canRead) return null;
  if (!workspace.data) return <LoadState error={workspace.error} onRetry={() => void workspace.refetch()} />;
  return <WorkspaceBody workspace={workspace.data} />;
}

function WorkspaceBody({ workspace }: { workspace: Json }) {
  const { t } = useI18n();
  const go = useConsoleNavigator();
  const names = useContractNames(workspace);
  const dispute = record(workspace.dispute);
  const contract = record(workspace.contract);
  const work = record(workspace.work_package);
  const about = [text(dispute.title), text(dispute.description)].filter(Boolean);
  const blocks =
    isOpenDispute(dispute) && text(work.status) === 'completed' && !text(reversalOf(work).reversed_at);
  const rows: KvRow[] = [];
  if (text(contract.id)) {
    rows.push(
      { key: 'contract', label: t('marketplaceContracts.contract'), value: <bdi>{names.title}</bdi> },
      {
        key: 'status',
        label: t('marketplaceContracts.status'),
        value: <NetworkChip category="marketplace_contract_status" value={text(contract.status)} />,
      },
    );
  }
  if (text(work.id)) {
    rows.push({
      key: 'work',
      label: t('marketplaceContracts.work'),
      value: (
        <span style={{ display: 'inline-flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
          <bdi>{names.workName(work)}</bdi>
          <NetworkChip category="marketplace_work_package_status" value={text(work.status)} />
        </span>
      ),
    });
  }

  return (
    <div>
      {about.length ? (
        <Section title={t('marketplaceContracts.workspace.about')}>
          {about.map((line) => (
            <p key={line} style={{ margin: '0 0 6px' }}>
              <bdi>{line}</bdi>
            </p>
          ))}
        </Section>
      ) : null}
      {rows.length ? (
        <Section title={t('marketplaceContracts.workspace.title')}>
          <KvGrid rows={rows} />
          {blocks ? (
            <div style={{ marginTop: 8 }}>
              <Hint>{t('marketplaceContracts.workspace.blocks')}</Hint>
            </div>
          ) : null}
          {text(contract.id) ? (
            <div style={{ marginTop: 8 }}>
              <Button
                label={t('marketplaceContracts.workspace.openContract')}
                kind="ghost"
                capability={CAP.MARKETPLACE_CONTRACTS_READ}
                onClick={() => go(contractHref(text(contract.id)))}
              />
            </div>
          ) : null}
        </Section>
      ) : null}
    </div>
  );
}
