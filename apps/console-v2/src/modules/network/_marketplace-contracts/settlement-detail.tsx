// One settlement: the work it pays for, what was recorded, and settle or reverse.
import { Button } from '@/components/Button';
import { KvGrid, type KvRow } from '@/components/KvGrid';
import { fill, useI18n } from '@/lib/i18n';
import { useContractRoom, useSettlementWorkspace, type Json } from '@/lib/marketplace-contracts-queries';
import { useConsoleNavigator } from '@/lib/useConsoleNavigator';
import { DATE_ONLY } from '../_network-labels';
import {
  entryKind,
  isOpenDispute,
  isolate,
  ownEntries,
  paymentState,
  record,
  records,
  reversalOf,
  text,
  workAmount,
} from './model';
import {
  contractHref,
  disputeHref,
  Hint,
  LoadState,
  PaymentChip,
  Row,
  Section,
  useContractNames,
  useMarketplaceTenantCurrency,
} from './parts';
import { SettleAction } from './settle-action';

export function SettlementDetail({
  contractId,
  workPackageId,
}: {
  contractId: string;
  workPackageId: string;
}) {
  const workspace = useSettlementWorkspace(contractId, workPackageId);
  const room = useContractRoom(contractId);
  if (!workspace.data || !room.data) {
    return (
      <LoadState
        error={workspace.error ?? room.error}
        onRetry={() => void Promise.all([workspace.refetch(), room.refetch()])}
      />
    );
  }
  return <DetailBody room={room.data} workspace={workspace.data} />;
}

function DetailBody({ room, workspace }: { room: Json; workspace: Json }) {
  const { t, fmtCurrency, fmtDateTime } = useI18n();
  const tenantCurrency = useMarketplaceTenantCurrency();
  const go = useConsoleNavigator();
  const names = useContractNames(room);
  const contract = record(workspace.contract);
  const work = record(workspace.work_package);
  const disputes = records(room.disputes);
  const state = paymentState(work, contract, disputes);
  const price = workAmount(work, room, tenantCurrency);
  const reason = text(reversalOf(work).reason);
  const blocking = state === 'disputed' ? disputes.find(isOpenDispute) : undefined;
  const entries = ownEntries(workspace, names.ownOrgId, names.seesBoth, text(work.id));
  const rows: KvRow[] = [
    { key: 'work', label: t('marketplaceContracts.work'), value: <bdi>{names.workName(work)}</bdi> },
    { key: 'customer', label: t('marketplaceContracts.customer'), value: <bdi>{names.customer}</bdi> },
    { key: 'partner', label: t('marketplaceContracts.partner'), value: <bdi>{names.partner}</bdi> },
    {
      key: 'amount',
      label: t('marketplaceContracts.amount'),
      value: price ? (
        <bdi>{fmtCurrency(price.amount, price.currency)}</bdi>
      ) : (
        t('marketplaceContracts.noAmount')
      ),
    },
    { key: 'status', label: t('marketplaceContracts.status'), value: <PaymentChip state={state} /> },
    ...(reason
      ? [{ key: 'reason', label: t('marketplaceContracts.settlements.reason'), value: <bdi>{reason}</bdi> }]
      : []),
  ];

  return (
    <div>
      <KvGrid rows={rows} />
      {state === 'disputed' || state === 'manual' || state === 'reversed' ? (
        <div style={{ marginTop: 8 }}>
          <Hint>{t(`marketplaceContracts.paymentHint.${state}`)}</Hint>
        </div>
      ) : null}
      {state === 'ready' && !names.isParty ? (
        <div style={{ marginTop: 8 }}>
          <Hint>{t('marketplaceContracts.paymentHint.otherCompany')}</Hint>
        </div>
      ) : null}
      {state === 'paid' && !names.mayReverse ? (
        <div style={{ marginTop: 8 }}>
          <Hint>
            {fill(t('marketplaceContracts.paymentHint.partnerReverses'), { partner: isolate(names.partner) })}
          </Hint>
        </div>
      ) : null}
      <Section title={t('marketplaceContracts.settlements.title')}>
        {entries.length === 0 ? <Hint>{t('marketplaceContracts.settlements.none')}</Hint> : null}
        {entries.map((entry) => (
          <Row
            key={text(entry.id)}
            end={<bdi>{fmtCurrency(Number(entry.amount), text(entry.currency))}</bdi>}
          >
            <strong>{t(`marketplaceContracts.settlements.entries.${entryKind(entry, contract)}`)}</strong>
            <Hint>{fmtDateTime(text(entry.occurred_at), DATE_ONLY)}</Hint>
          </Row>
        ))}
      </Section>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 14 }}>
        <SettleAction room={room} work={work} />
        {blocking ? (
          <Button
            label={t('marketplaceContracts.disputes.open')}
            kind="ghost"
            onClick={() => go(disputeHref(text(blocking.id)))}
          />
        ) : null}
        <Button
          label={t('marketplaceContracts.settlements.openContract')}
          kind="ghost"
          onClick={() => go(contractHref(text(contract.id)))}
        />
      </div>
    </div>
  );
}
