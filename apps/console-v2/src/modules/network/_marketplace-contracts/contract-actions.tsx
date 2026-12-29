// What a company can do with an award or a running contract: take it back, ask for a change, answer one, end it.
import { useState } from 'react';
import { Button } from '@/components/Button';
import { pushToast } from '@/components/toastStore';
import { CAP } from '@/lib/capabilities';
import { fill, useI18n } from '@/lib/i18n';
import {
  RUNNING_CONTRACT,
  useContractRoom,
  useProposeContractChange,
  useRespondContractChange,
  useTerminateContract,
  useWithdrawAward,
  type Json,
} from '@/lib/marketplace-contracts-queries';
import { ActionDialog, bar, Field } from '../_marketplace/parts';
import { parseNumber } from '../_marketplace/records';
import { agreedPrice, isolate, isOpenDispute, record, records, text } from './model';
import {
  Hint,
  LoadState,
  Section,
  useContractNames,
  useMarketplaceTenantCurrency,
  useRefusalText,
} from './parts';

/** The contract runs and none of its work is finished yet. */
const isRunning = (room: Json): boolean =>
  RUNNING_CONTRACT.includes(text(record(room.contract).status)) &&
  !records(room.work_packages).some((work) => ['completed', 'settled'].includes(text(work.status)));

/** One question with a reason the other company will read. */
function ReasonDialog({
  copy,
  name,
  capability,
  write,
  onClose,
}: {
  copy: 'withdrawAward' | 'end';
  name?: string;
  capability: string;
  write: {
    isPending: boolean;
    error: unknown;
    mutate: (reason: string, options: { onSuccess: () => void }) => void;
  };
  onClose: () => void;
}) {
  const { t } = useI18n();
  const refusalText = useRefusalText();
  const [reason, setReason] = useState('');
  const [tried, setTried] = useState(false);
  const key = `marketplaceContracts.${copy}`;
  return (
    <ActionDialog
      title={t(`${key}.title`)}
      note={fill(t(`${key}.note`), { name: isolate(name || t('marketplaceContracts.partner')) })}
      confirm={t(`${key}.confirm`)}
      kind="danger"
      capability={capability}
      busy={write.isPending}
      error={write.error ? refusalText(write.error) : null}
      onClose={onClose}
      onConfirm={() => {
        setTried(true);
        if (!reason.trim()) return;
        write.mutate(reason.trim(), {
          onSuccess: () => {
            pushToast(t(`${key}.done`), 'good');
            onClose();
          },
        });
      }}
    >
      <Field
        label={t('marketplaceContracts.change.reason')}
        error={tried && !reason.trim() ? t('marketplaceContracts.errors.reason_required') : undefined}
      >
        <textarea
          rows={2}
          maxLength={500}
          value={reason}
          onChange={(event) => setReason(event.target.value)}
        />
      </Field>
    </ActionDialog>
  );
}

export function WithdrawAwardDialog({
  awardId,
  name,
  onClose,
}: {
  awardId: string;
  name?: string;
  onClose: () => void;
}) {
  const withdraw = useWithdrawAward();
  return (
    <ReasonDialog
      copy="withdrawAward"
      name={name}
      capability={CAP.MARKETPLACE_AWARDS_WRITE}
      write={{
        ...withdraw,
        mutate: (reason, options) => withdraw.mutate({ award_id: awardId, reason }, options),
      }}
      onClose={onClose}
    />
  );
}

export function EndContractDialog({ contractId, onClose }: { contractId: string; onClose: () => void }) {
  const end = useTerminateContract();
  return (
    <ReasonDialog
      copy="end"
      capability={CAP.MARKETPLACE_CONTRACTS_WRITE}
      write={{
        ...end,
        mutate: (reason, options) => end.mutate({ contract_id: contractId, reason }, options),
      }}
      onClose={onClose}
    />
  );
}

function ChangeForm({ room, onClose }: { room: Json; onClose: () => void }) {
  const { t, fmtNumber } = useI18n();
  const tenantCurrency = useMarketplaceTenantCurrency();
  const refusalText = useRefusalText();
  const propose = useProposeContractChange();
  const price = agreedPrice(room, tenantCurrency);
  const before = text(record(record(room.contract).terms).notes);
  const [amount, setAmount] = useState(price ? String(price.amount) : '');
  const [notes, setNotes] = useState(before);
  const [reason, setReason] = useState('');
  const [tried, setTried] = useState(false);
  const value = parseNumber(amount);
  const nextAmount = value === price?.amount ? null : value;
  const nextNotes = notes.trim() && notes.trim() !== before ? notes.trim() : null;
  const errors = {
    amount:
      amount.trim() && (value === null || value <= 0)
        ? t('marketplaceContracts.errors.amount_invalid')
        : nextAmount === null && nextNotes === null
          ? t('marketplaceContracts.errors.change_empty')
          : undefined,
    reason: reason.trim() ? undefined : t('marketplaceContracts.errors.reason_required'),
  };
  return (
    <ActionDialog
      title={t('marketplaceContracts.change.title')}
      note={t('marketplaceContracts.change.note')}
      confirm={t('marketplaceContracts.change.confirm')}
      capability={CAP.MARKETPLACE_CONTRACTS_WRITE}
      busy={propose.isPending}
      error={propose.error ? refusalText(propose.error) : null}
      onClose={onClose}
      onConfirm={() => {
        setTried(true);
        if (errors.amount || errors.reason) return;
        propose.mutate(
          {
            contract_id: text(record(room.contract).id),
            amount: nextAmount,
            notes: nextNotes,
            reason: reason.trim(),
          },
          {
            onSuccess: () => {
              pushToast(t('marketplaceContracts.change.done'), 'good');
              onClose();
            },
          },
        );
      }}
    >
      <Field
        label={t('marketplaceContracts.terms.price')}
        hint={
          price
            ? fill(t('marketplaceContracts.change.now'), {
                amount: isolate(`${fmtNumber(price.amount)} ${price.currency}`),
              })
            : undefined
        }
        error={tried ? errors.amount : undefined}
      >
        <input inputMode="decimal" value={amount} onChange={(event) => setAmount(event.target.value)} />
      </Field>
      <Field label={t('marketplaceContracts.terms.notes')} optional>
        <textarea
          rows={2}
          maxLength={1000}
          value={notes}
          onChange={(event) => setNotes(event.target.value)}
        />
      </Field>
      <Field label={t('marketplaceContracts.change.reason')} error={tried ? errors.reason : undefined}>
        <textarea
          rows={2}
          maxLength={500}
          value={reason}
          onChange={(event) => setReason(event.target.value)}
        />
      </Field>
    </ActionDialog>
  );
}

/** Asks for a change from the contract list, which does not hold the price: the contract is read first. */
export function ChangeContractDialog({ contractId, onClose }: { contractId: string; onClose: () => void }) {
  const { t } = useI18n();
  const room = useContractRoom(contractId);
  if (room.data) return <ChangeForm room={room.data} onClose={onClose} />;
  return (
    <ActionDialog
      title={t('marketplaceContracts.change.title')}
      confirm={t('marketplaceContracts.change.confirm')}
      busy
      onClose={onClose}
      onConfirm={() => undefined}
    >
      <LoadState error={room.error} onRetry={() => void room.refetch()} />
    </ActionDialog>
  );
}

/**
 * Only shown while the server would accept it. A dispute keeps the contract alive for both companies;
 * platform staff, who decide it, can still end the contract.
 */
export function ContractActions({ room }: { room: Json }) {
  const { t } = useI18n();
  const { isParty, seesBoth } = useContractNames(room);
  const [dialog, setDialog] = useState<'change' | 'end' | null>(null);
  const close = () => setDialog(null);
  const contract = record(room.contract);
  const blocked = !seesBoth && records(room.disputes).some(isOpenDispute);
  return (
    <>
      {(isParty || seesBoth) && isRunning(room) ? (
        <div style={{ ...bar, marginTop: 8 }}>
          {contract.pending_change || !isParty ? null : (
            <Button
              label={t('marketplaceContracts.change.open')}
              iconName="edit"
              kind="ghost"
              capability={CAP.MARKETPLACE_CONTRACTS_WRITE}
              onClick={() => setDialog('change')}
            />
          )}
          <Button
            label={t('marketplaceContracts.end.open')}
            iconName="close"
            kind="danger"
            capability={CAP.MARKETPLACE_CONTRACTS_WRITE}
            disabled={blocked}
            title={blocked ? t('marketplaceContracts.end.disputed') : undefined}
            onClick={() => setDialog('end')}
          />
        </div>
      ) : null}
      {/* Kept outside the check above: an ended contract must not close the window that says so. */}
      {dialog === 'change' ? <ChangeForm room={room} onClose={close} /> : null}
      {dialog === 'end' ? <EndContractDialog contractId={text(contract.id)} onClose={close} /> : null}
    </>
  );
}

/** A change that waits for an answer: the other company agrees or declines, the one that asked takes it back. */
export function PendingChange({ room }: { room: Json }) {
  const { t, fmtCurrency } = useI18n();
  const tenantCurrency = useMarketplaceTenantCurrency();
  const refusalText = useRefusalText();
  const names = useContractNames(room);
  const respond = useRespondContractChange();
  const contract = record(room.contract);
  const change = record(contract.pending_change);
  if (!text(change.id) || !isRunning(room)) return null;

  const mine = change.proposed_by_organization_id === names.ownOrgId;
  const price = agreedPrice(room, tenantCurrency);
  const asker =
    change.proposed_by_organization_id === contract.supplier_organization_id ? names.partner : names.customer;
  const answer = (decision: 'approve' | 'reject' | 'withdraw') =>
    respond.mutate(
      { contract_id: text(contract.id), change_id: text(change.id), decision },
      { onSuccess: () => pushToast(t(`marketplaceContracts.change.answered.${decision}`), 'good') },
    );
  const button = (decision: 'approve' | 'reject' | 'withdraw') => (
    <Button
      label={t(`marketplaceContracts.change.${decision}`)}
      kind={decision === 'approve' ? 'primary' : 'ghost'}
      capability={CAP.MARKETPLACE_CONTRACTS_WRITE}
      disabled={respond.isPending}
      onClick={() => answer(decision)}
    />
  );
  return (
    <Section title={t('marketplaceContracts.change.pending')}>
      <div className="card" style={{ display: 'grid', gap: 8 }}>
        <strong>
          {mine
            ? t('marketplaceContracts.change.waiting')
            : fill(t('marketplaceContracts.change.asked'), { name: isolate(asker) })}
        </strong>
        {change.amount == null ? null : (
          <span>
            {fill(t(`marketplaceContracts.change.${price ? 'price' : 'priceNew'}`), {
              from: price ? isolate(fmtCurrency(price.amount, price.currency)) : '',
              to: isolate(fmtCurrency(Number(change.amount), price?.currency || tenantCurrency)),
            })}
          </span>
        )}
        {text(change.notes) ? (
          <span>
            {t('marketplaceContracts.terms.notes')}: <bdi>{text(change.notes)}</bdi>
          </span>
        ) : null}
        <Hint>
          <bdi>{text(change.reason)}</bdi>
        </Hint>
        {respond.error ? (
          <p role="alert" style={{ margin: 0, color: 'var(--danger-ink)' }}>
            {refusalText(respond.error)}
          </p>
        ) : null}
        {names.isParty ? (
          <div style={bar}>
            {mine ? (
              button('withdraw')
            ) : (
              <>
                {button('approve')}
                {button('reject')}
              </>
            )}
          </div>
        ) : null}
      </div>
    </Section>
  );
}
