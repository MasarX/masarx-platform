// settlements-approve.tsx: confirms a list approval, then approves each batch on its own and reports each result.
import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/Button';
import { pushToast } from '@/components/toastStore';
import { CAP } from '@/lib/capabilities';
import { fill, useI18n } from '@/lib/i18n';
import { DetailRow } from './_shared';
import type { BatchView } from './settlements-overview';

export function ApproveBatchesForm({
  batches,
  blockedReason,
  approve,
  onClose,
}: {
  batches: BatchView[];
  /** Checks the batch as it is now, not as it was when the dialog opened. */
  blockedReason: (id: string) => string | undefined;
  approve: (id: string) => Promise<unknown>;
  onClose: () => void;
}) {
  const { t, tCount, fmtCurrency, fmtNumber } = useI18n();
  const [running, setRunning] = useState(false);
  /** Per batch: null when approved, otherwise why it was not. */
  const [results, setResults] = useState<Record<string, string | null>>({});
  const [finished, setFinished] = useState(false);
  const started = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  async function run() {
    if (started.current) return;
    started.current = true;
    setRunning(true);
    let failed = 0;
    for (const { id } of batches) {
      // Lets the list reloaded by the previous approval reach the page before this check.
      await new Promise((resolve) => setTimeout(resolve, 0));
      let problem = blockedReason(id) ?? null;
      if (!problem) {
        try {
          await approve(id);
        } catch (err) {
          problem = (err as Error).message;
        }
      }
      if (problem) {
        failed += 1;
        pushToast(`${id}: ${problem}`, 'danger');
      }
      setResults((current) => ({ ...current, [id]: problem }));
    }
    pushToast(
      fill(t('financeUi.settlements.bulk.done'), { n: fmtNumber(batches.length - failed) }) +
        (failed ? fill(t('financeUi.settlements.bulk.failed'), { n: fmtNumber(failed) }) : ''),
      failed ? 'warn' : 'good',
    );
    setRunning(false);
    setFinished(true);
    // With a failure the dialog stays open, so each reason can be read.
    if (!failed && mounted.current) onClose();
  }

  return (
    <div>
      <p className="state__hint">{tCount('financeUi.settlements.bulk.confirm', batches.length)}</p>
      <div className="card" style={{ marginTop: '12px' }} aria-live="polite">
        {batches.map((batch) => {
          const result = results[batch.id];
          return (
            <DetailRow
              key={batch.id}
              k={batch.id}
              v={
                <>
                  <bdi>{fmtCurrency(batch.expected_amount, batch.currency)}</bdi>
                  {batch.difference !== 0 ? (
                    <>
                      {' · '}
                      {fill(t('settlements.card.variance'), {
                        amount: fmtCurrency(batch.difference, batch.currency),
                      })}
                    </>
                  ) : null}
                  {result === undefined ? null : (
                    <div style={{ color: result ? 'var(--danger-ink)' : undefined }}>
                      <bdi>{result ?? t('financeUi.settlementStatus.approved')}</bdi>
                    </div>
                  )}
                </>
              }
            />
          );
        })}
      </div>
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px', marginTop: '14px' }}>
        <Button
          label={t(finished ? 'cod.form.close' : 'common.cancel')}
          kind="ghost"
          disabled={running}
          onClick={onClose}
        />
        {finished ? null : (
          <Button
            label={t('financeUi.settlements.bulk.title')}
            kind="primary"
            capability={CAP.SETTLEMENTS_WRITE}
            disabled={running}
            onClick={() => void run()}
          />
        )}
      </div>
    </div>
  );
}
