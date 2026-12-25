// return-dialog.tsx: asks before an assigned task goes back in its queue.
import { Button } from '@/components/Button';
import { Modal } from '@/components/Modal';
import { pushToast } from '@/components/toastStore';
import { fill, useI18n } from '@/lib/i18n';
import { useReturnTaskToQueue } from '@/lib/manual-tasks-queries';
import { refusalKey } from '@/lib/refusal';

export interface ReturnDialogProps {
  taskId: string;
  /** Changes with every change to the task, so a later return is a new one and a retry is not. */
  revision: string;
  person: string;
  onReturned: (taskEventId: string | null) => Promise<unknown> | void;
}

export function ReturnDialog({
  taskId,
  revision,
  person,
  onReturned,
  onClose,
}: ReturnDialogProps & { onClose: () => void }) {
  const { t } = useI18n();
  const back = useReturnTaskToQueue();

  async function send() {
    try {
      const eventId = await back.mutateAsync({
        taskId,
        idempotencyKey: `console-review-queue:unassign:${taskId}:${revision}`,
      });
      await onReturned(eventId);
      onClose();
      pushToast(t('manualTasks.returned'), 'good');
    } catch (failure) {
      pushToast(t(refusalKey(failure, 'manualTasks.errors', [], 'returnFailed')), 'danger');
    }
  }

  return (
    <Modal
      open
      title={t('manualTasks.returnTitle')}
      onClose={onClose}
      footer={
        <>
          <Button label={t('manualTasks.cancel')} kind="ghost" onClick={onClose} />
          <Button
            label={t('manualTasks.returnToQueue')}
            kind="primary"
            disabled={back.isPending}
            onClick={() => void send()}
          />
        </>
      }
    >
      <p>{fill(t('manualTasks.returnBody'), { person })}</p>
    </Modal>
  );
}
