// The contract room: terms, milestones, work with its payment, disputes and settlements of one contract.
import { Button } from '@/components/Button';
import { CapabilityLock } from '@/components/CapabilityLock';
import { KvGrid, type KvRow } from '@/components/KvGrid';
import { CAP } from '@/lib/capabilities';
import { fill, useI18n } from '@/lib/i18n';
import { useCapability } from '@/lib/identity';
import { useContractRoom, type Json } from '@/lib/marketplace-contracts-queries';
import { useConsoleNavigator } from '@/lib/useConsoleNavigator';
import { DATE_ONLY, NetworkChip } from '../_network-labels';
import {
  agreedPrice,
  entryKind,
  milestonesOf,
  nextMilestone,
  ownEntries,
  paymentState,
  record,
  records,
  text,
  workAmount,
} from './model';
import {
  disputeHref,
  Hint,
  LoadState,
  PaymentChip,
  Row,
  Section,
  settlementHref,
  useMarketplaceTenantCurrency,
  useContractNames,
} from './parts';
import { ContractActions, PendingChange } from './contract-actions';
import { SettleAction } from './settle-action';

export function ContractRoom({ contractId }: { contractId: string }) {
  const canRead = useCapability(CAP.MARKETPLACE_CONTRACTS_READ);
  const room = useContractRoom(contractId, canRead);
  if (!canRead)
    return (
      <div style={{ marginTop: 12 }}>
        <CapabilityLock capability={CAP.MARKETPLACE_CONTRACTS_READ} />
      </div>
    );
  if (!room.data) return <LoadState error={room.error} onRetry={() => void room.refetch()} />;
  return <RoomBody room={room.data} />;
}

/** Codes in the terms that have a word; a code without one is shown as people wrote it. */
function useTermWord() {
  const { t } = useI18n();
  return (value: unknown) =>
    t(`marketplaceContracts.words.${text(value)}`, '') || text(value).replace(/[_-]+/g, ' ');
}

function Terms({ room }: { room: Json }) {
  const { t, fmtCurrency, fmtDateTime } = useI18n();
  const tenantCurrency = useMarketplaceTenantCurrency();
  const names = useContractNames(room);
  const word = useTermWord();
  const contract = record(room.contract);
  const terms: Json = { ...record(record(room.offer).terms), ...record(contract.terms) };
  const price = agreedPrice(room, tenantCurrency);
  const amount = price ? fmtCurrency(price.amount, price.currency) : t('marketplaceContracts.noAmount');
  const serviceDay = text(record(record(room.request).request_details).service_date);
  const ended = text(contract.status) === 'terminated';
  const termination = record(record(contract.metadata).termination);
  const endedBy =
    termination.by_organization_id === contract.supplier_organization_id
      ? names.partner
      : termination.by_organization_id === contract.requester_organization_id
        ? names.customer
        : t('marketplaceContracts.terms.endedByStaff');
  const values: Array<[string, string]> = [
    ['customer', names.customer],
    ['partner', names.partner],
    ['request', text(record(room.request).title)],
    [
      'terms.price',
      price?.basis
        ? fill(t('marketplaceContracts.terms.pricePer'), { amount, unit: word(price.basis) })
        : amount,
    ],
    ['terms.service', word(terms.service_level)],
    [
      'terms.proof',
      [terms.proof_requirements]
        .flat()
        .map(word)
        .filter(Boolean)
        .join(t('marketplaceContracts.listSeparator')),
    ],
    ['terms.serviceDay', serviceDay ? fmtDateTime(serviceDay, DATE_ONLY) : ''],
    ['terms.paid', word(contract.settlement_mode_key)],
    ['terms.reason', text(record(room.award).award_reason)],
    ['terms.notes', text(terms.notes)],
    ['terms.endedBy', termination.at && ended ? endedBy : ''],
    ['terms.endReason', ended ? text(termination.reason) : ''],
  ];
  const rows: KvRow[] = values
    .filter(([, value]) => value)
    .map(([key, value]) => ({ key, label: t(`marketplaceContracts.${key}`), value: <bdi>{value}</bdi> }));
  return <KvGrid rows={rows} />;
}

function Milestones({ room }: { room: Json }) {
  const { t, fmtDateTime } = useI18n();
  const names = useContractNames(room);
  const next = nextMilestone(room);
  const rows: KvRow[] = milestonesOf(room, names.workName).map((step) => ({
    key: `${step.key}-${step.at}-${step.work ?? ''}`,
    label: fmtDateTime(step.at, DATE_ONLY),
    value: (
      <>
        {t(`marketplaceContracts.milestones.${step.key}`)}
        {step.work ? (
          <>
            {' '}
            · <bdi>{step.work}</bdi>
          </>
        ) : null}
      </>
    ),
  }));
  if (next) {
    rows.push({
      key: next,
      label: t('marketplaceContracts.milestones.next'),
      value: <span style={{ color: 'var(--ink-3)' }}>{t(`marketplaceContracts.milestones.${next}`)}</span>,
    });
  }
  return <KvGrid rows={rows} />;
}

function RoomBody({ room }: { room: Json }) {
  const { t, fmtCurrency, fmtDateTime } = useI18n();
  const tenantCurrency = useMarketplaceTenantCurrency();
  const go = useConsoleNavigator();
  const names = useContractNames(room);
  const contract = record(room.contract);
  const packages = records(room.work_packages);
  const disputes = records(room.disputes);
  const entries = ownEntries(room, names.ownOrgId, names.seesBoth);

  return (
    <div>
      <PendingChange room={room} />
      <Section title={t('marketplaceContracts.terms.title')}>
        <Terms room={room} />
        <ContractActions room={room} />
      </Section>
      <Section title={t('marketplaceContracts.milestones.title')}>
        <Milestones room={room} />
      </Section>

      <Section title={t('marketplaceContracts.packages.title')}>
        {packages.length === 0 ? <Hint>{t('marketplaceContracts.packages.empty')}</Hint> : null}
        {packages.map((work) => {
          const state = paymentState(work, contract, disputes);
          const price = workAmount(work, room, tenantCurrency);
          return (
            <Row
              key={text(work.id)}
              end={
                <>
                  <NetworkChip category="marketplace_work_package_status" value={text(work.status)} />
                  {state === 'waiting' || state === 'paid' ? null : <PaymentChip state={state} />}
                  <SettleAction room={room} work={work} />
                </>
              }
            >
              <strong>
                <bdi>{names.workName(work)}</bdi>
              </strong>
              <Hint>
                {price ? (
                  <bdi>{fmtCurrency(price.amount, price.currency)}</bdi>
                ) : (
                  t('marketplaceContracts.noAmount')
                )}
              </Hint>
              {state === 'disputed' || state === 'manual' || state === 'reversed' ? (
                <Hint>{t(`marketplaceContracts.paymentHint.${state}`)}</Hint>
              ) : null}
            </Row>
          );
        })}
      </Section>

      <Section title={t('marketplaceContracts.disputes.title')}>
        {disputes.length === 0 ? <Hint>{t('marketplaceContracts.disputes.empty')}</Hint> : null}
        {disputes.map((dispute) => (
          <Row
            key={text(dispute.id)}
            end={
              <>
                <NetworkChip category="dispute_status" value={text(dispute.status)} />
                <Button
                  label={t('common.open')}
                  kind="ghost"
                  capability={CAP.DISPUTES_READ}
                  onClick={() => go(disputeHref(text(dispute.id)))}
                />
              </>
            }
          >
            <strong>
              <bdi>{text(dispute.title) || t('marketplaceContracts.disputes.untitled')}</bdi>
            </strong>
            <Hint>{fmtDateTime(text(dispute.created_at), DATE_ONLY)}</Hint>
          </Row>
        ))}
      </Section>

      <Section title={t('marketplaceContracts.settlements.title')}>
        {entries.length === 0 ? <Hint>{t('marketplaceContracts.settlements.none')}</Hint> : null}
        {entries.map((entry) => {
          const workPackageId = text(record(entry.metadata).marketplace_work_package_id);
          return (
            <Row
              key={text(entry.id)}
              end={
                <>
                  <bdi>{fmtCurrency(Number(entry.amount), text(entry.currency))}</bdi>
                  {workPackageId ? (
                    <Button
                      label={t('common.open')}
                      kind="ghost"
                      onClick={() => go(settlementHref(workPackageId))}
                    />
                  ) : null}
                </>
              }
            >
              <strong>{t(`marketplaceContracts.settlements.entries.${entryKind(entry, contract)}`)}</strong>
              <Hint>{fmtDateTime(text(entry.occurred_at), DATE_ONLY)}</Hint>
            </Row>
          );
        })}
      </Section>
    </div>
  );
}
