// Settle and reverse for one work package: either company settles, only the partner or our staff reverse.
// Both ask first; a refusal stays in the window in words.
import { useState, type FormEvent } from 'react';
import { Button } from '@/components/Button';
import { pushToast } from '@/components/toastStore';
import { useModal } from '@/hooks/useOverlay';
import { CAP } from '@/lib/capabilities';
import { fill, useI18n } from '@/lib/i18n';
import { useFinalizeSettlement, useReverseSettlement, type Json } from '@/lib/marketplace-contracts-queries';
import { isolate, paymentState, record, records, text, workAmount } from './model';
import { useContractNames, useMarketplaceTenantCurrency, useRefusalText } from './parts';

type Mode = 'settle' | 'reverse';

function ConfirmForm({
  mode,
  room,
  work,
  onClose,
}: {
  mode: Mode;
  room: Json;
  work: Json;
  onClose: () => void;
}) {
  const { t, fmtCurrency } = useI18n();
  const tenantCurrency = useMarketplaceTenantCurrency();
  const names = useContractNames(room);
  const refusalText = useRefusalText();
  const finalize = useFinalizeSettlement();
  const reverse = useReverseSettlement();
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  const pending = finalize.isPending || reverse.isPending;
  const price = workAmount(work, room, tenantCurrency);
  const copy = `marketplaceContracts.${mode}`;

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (pending) return;
    setError('');
    try {
      if (mode === 'settle') {
        await finalize.mutateAsync({
          contract_id: text(record(room.contract).id),
          work_package_id: text(work.id),
        });
      } else {
        await reverse.mutateAsync({ work_package_id: text(work.id), reason: reason.trim() });
      }
      pushToast(t(`${copy}.done`), 'good');
      onClose();
    } catch (failure) {
      setError(refusalText(failure));
    }
  }

  return (
    <form onSubmit={(event) => void submit(event)}>
      <p>
        {fill(t(price ? `${copy}.text` : `${copy}.textNoAmount`), {
          amount: price ? isolate(fmtCurrency(price.amount, price.currency)) : '',
          customer: isolate(names.customer),
          partner: isolate(names.partner),
        })}
      </p>
      {mode === 'reverse' ? (
        <label className="field">
          <span>{t(`${copy}.reason`)}</span>
          <textarea rows={3} required value={reason} onChange={(event) => setReason(event.target.value)} />
        </label>
      ) : null}
      {error ? (
        <p role="alert" style={{ color: 'var(--danger-ink)' }}>
          {error}
        </p>
      ) : null}
      <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'flex-end', gap: 8, marginTop: 12 }}>
        <Button label={t('common.cancel')} kind="ghost" onClick={onClose} />
        <Button
          type="submit"
          label={t(`${copy}.submit`)}
          kind={mode === 'settle' ? 'primary' : 'danger'}
          capability={CAP.MARKETPLACE_CONTRACTS_WRITE}
          disabled={pending || (mode === 'reverse' && !reason.trim())}
        />
      </div>
    </form>
  );
}

export function SettleAction({ room, work }: { room: Json; work: Json }) {
  const { t } = useI18n();
  const names = useContractNames(room);
  const modal = useModal();
  const state = paymentState(work, record(room.contract), records(room.disputes));
  const mode: Mode | null =
    state === 'ready' ? 'settle' : state === 'paid' && names.mayReverse ? 'reverse' : null;
  const allowed = mode === 'reverse' || names.isParty;

  function open(next: Mode) {
    modal.open({
      title: fill(t(`marketplaceContracts.${next}.title`), { work: isolate(names.workName(work)) }),
      body: <ConfirmForm mode={next} room={room} work={work} onClose={modal.close} />,
    });
  }

  return (
    <>
      {mode ? (
        <Button
          label={t(
            mode === 'settle' ? 'marketplaceContracts.settle.submit' : 'marketplaceContracts.reverse.open',
          )}
          kind={mode === 'settle' ? 'primary' : 'ghost'}
          capability={CAP.MARKETPLACE_CONTRACTS_WRITE}
          disabled={!allowed}
          title={allowed ? undefined : t('marketplaceContracts.paymentHint.otherCompany')}
          onClick={() => open(mode)}
        />
      ) : null}
      {modal.node}
    </>
  );
}
