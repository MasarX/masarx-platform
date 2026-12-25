import { useState } from 'react';
import { Button } from '@/components/Button';
import { StateView } from '@/components/StateView';
import { useI18n } from '@/lib/i18n';

interface ImportCancelReasonFormProps {
  jobId: string;
  jobStatus?: string | null;
  entityLabel?: string;
  bodyText?: string;
  onClose: () => void;
  onSubmit: (reason: string) => Promise<void>;
}

export function ImportCancelReasonForm({
  jobId,
  jobStatus,
  entityLabel,
  bodyText,
  onClose,
  onSubmit,
}: ImportCancelReasonFormProps) {
  const { t } = useI18n();
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const trimmedReason = reason.trim();

  async function submit() {
    if (!trimmedReason) {
      setError(t('platformImportsCancel.importCancelReasonForm.enterTheOperatorReason'));
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      await onSubmit(trimmedReason);
    } catch (err) {
      setError((err as Error).message);
      setSubmitting(false);
    }
  }

  return (
    <div data-testid="imports-cancel-modal">
      <p className="state__hint">
        {bodyText ?? t('platformImportsCancel.importCancelReasonForm.whatHappens')}
      </p>
      {error ? (
        <StateView
          kind="error"
          title={t('platformImportsCancel.importCancelReasonForm.importCancellationFailed')}
          hint={error}
        />
      ) : null}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'minmax(80px, 128px) minmax(0, 1fr)',
          gap: 10,
          alignItems: 'center',
          padding: '0 4px',
          marginTop: 8,
        }}
      >
        <span className="mono">{entityLabel ?? t('platformImportsCancel.importCancelReasonForm.job')}</span>
        <bdi className="mono" style={{ overflowWrap: 'anywhere', minWidth: 0 }}>{jobId}</bdi>
        <span className="mono">{t('platformImportsCancel.importCancelReasonForm.currentStatus')}</span>
        <span>{jobStatus || '-'}</span>
        <label className="mono" htmlFor="import-cancel-reason">{t('platformImportsCancel.importCancelReasonForm.reason')}</label>
        <input
          id="import-cancel-reason"
          className="dt-inline-input"
          aria-label={t('platformImportsCancel.importCancelReasonForm.cancellationReason')}
          value={reason}
          disabled={submitting}
          placeholder={t('platformImportsCancel.importCancelReasonForm.whyIsThisImport')}
          onChange={(event) => {
            setReason(event.target.value);
            if (error) setError(null);
          }}
        />
      </div>
      <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 14 }}>
        <Button label={t('platformImportsCancel.importCancelReasonForm.close')} kind="ghost" disabled={submitting} onClick={onClose} />
        <Button
          label={t('platformImportsCancel.importCancelReasonForm.confirmCancellation')}
          iconName="close"
          kind="danger"
          disabled={!trimmedReason || submitting}
          onClick={submit}
        />
      </div>
    </div>
  );
}
