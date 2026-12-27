// Finishing a work package: the proof and the score the server keeps for the partner's reputation.
import { useState } from 'react';
import { pushToast } from '@/components/toastStore';
import { CAP } from '@/lib/capabilities';
import { completeWork } from '@/lib/data-source/marketplace-requests';
import { fill, useI18n } from '@/lib/i18n';
import { useMarketplaceAction } from '@/lib/marketplace-queries';
import { ActionDialog, Field, useMarketWords } from './parts';
import { rec, splitList, str, type Rec } from './records';

export const FINISH_CAPS = [CAP.MARKETPLACE_WORK_PACKAGES_WRITE, CAP.MARKETPLACE_CONTRACTS_WRITE];
const SCORES = ['5', '4', '3', '2', '1'];

export function FinishDialog({
  work,
  contract,
  title,
  onClose,
}: {
  work: Rec;
  contract: Rec;
  title: string;
  onClose: () => void;
}) {
  const { t, fmtNumber } = useI18n();
  const words = useMarketWords();
  const [quality, setQuality] = useState('');
  const [feedback, setFeedback] = useState('');
  const [proof, setProof] = useState('');
  const [notes, setNotes] = useState('');
  const action = useMarketplaceAction(() =>
    completeWork(str(work.id), {
      ...(quality ? { proof_quality: Number(quality) } : {}),
      ...(feedback ? { feedback_score: Number(feedback) } : {}),
      ...(splitList(proof).length ? { proof_requirements: splitList(proof) } : {}),
      ...(notes.trim() ? { notes: notes.trim() } : {}),
    }),
  );
  const paid = str(contract.settlement_mode_key) === 'auto_recorded_internal';
  const score = (label: string, best: string, value: string, set: (next: string) => void) => (
    <Field label={label} optional>
      <select value={value} onChange={(event) => set(event.target.value)}>
        <option value="">{t('marketplaceRequests.form.choose')}</option>
        {SCORES.map((entry) => (
          <option key={entry} value={entry}>
            {entry === '5' ? best : fmtNumber(Number(entry))}
          </option>
        ))}
      </select>
    </Field>
  );
  return (
    <ActionDialog
      title={fill(t('marketplaceRequests.finish.title'), { name: title })}
      note={t(paid ? 'marketplaceRequests.finish.notePaid' : 'marketplaceRequests.finish.note')}
      confirm={t('marketplaceRequests.finish.confirm')}
      anyCapabilities={FINISH_CAPS}
      busy={action.isPending}
      error={action.isError ? words.error(action.error, t('marketplaceRequests.finish.failed')) : null}
      onClose={onClose}
      onConfirm={() =>
        action.mutate(undefined, {
          onSuccess: (result) => {
            const settled = str(rec(result).status) === 'settled';
            pushToast(
              t(settled ? 'marketplaceRequests.finish.settled' : 'marketplaceRequests.finish.done'),
              'good',
            );
            onClose();
          },
        })
      }
    >
      {score(
        t('marketplaceRequests.finish.quality'),
        t('marketplaceRequests.finish.qualityBest'),
        quality,
        setQuality,
      )}
      {score(
        t('marketplaceRequests.finish.feedback'),
        t('marketplaceRequests.finish.feedbackBest'),
        feedback,
        setFeedback,
      )}
      <Field
        label={t('marketplaceRequests.finish.proof')}
        hint={t('marketplaceRequests.form.listHint')}
        optional
      >
        <input value={proof} onChange={(event) => setProof(event.target.value)} />
      </Field>
      <Field label={t('marketplaceRequests.finish.notes')} optional>
        <textarea rows={2} value={notes} onChange={(event) => setNotes(event.target.value)} />
      </Field>
    </ActionDialog>
  );
}
