// return-to-queue.tsx: the button that puts an assigned task back in its queue.
import { useState } from 'react';
import { DeferredDialog } from '@/components/DeferredDialog';
import { useI18n } from '@/lib/i18n';
import type { ReturnDialogProps } from './return-dialog';

const loadReturnDialog = () => import('./return-dialog');

export function ReturnToQueue({
  disabled,
  title,
  ...task
}: ReturnDialogProps & { disabled: boolean; title?: string }) {
  const { t } = useI18n();
  const [asking, setAsking] = useState(false);
  const close = () => setAsking(false);

  return (
    <>
      <button
        type="button"
        className="btn btn--sm btn--ghost"
        disabled={disabled}
        title={title}
        onClick={() => setAsking(true)}
      >
        {t('manualTasks.returnToQueue')}
      </button>
      {asking ? (
        <DeferredDialog load={loadReturnDialog} onClose={close}>
          {({ ReturnDialog }) => <ReturnDialog {...task} onClose={close} />}
        </DeferredDialog>
      ) : null}
    </>
  );
}
