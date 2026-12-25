// new-task.tsx: the form that adds a task by hand, and the button that puts an assigned task back in its queue.
import { useId, useState, type FormEvent } from 'react';
import { Button } from '@/components/Button';
import { Drawer } from '@/components/Drawer';
import { Modal } from '@/components/Modal';
import { StateView } from '@/components/StateView';
import { pushToast } from '@/components/toastStore';
import { CAP } from '@/lib/capabilities';
import { zonedDateTimeInputToUtc } from '@/lib/date-input';
import { fill, useI18n } from '@/lib/i18n';
import { useCreateManualTask, useManualTaskOptions, useReturnTaskToQueue } from '@/lib/manual-tasks-queries';
import { refusalKey } from '@/lib/refusal';
import { useReviewWords } from './words';

const PRIORITIES = [
  { key: 'low', value: 10 },
  { key: 'normal', value: 20 },
  { key: 'high', value: 50 },
  { key: 'urgent', value: 60 },
] as const;
const REFUSALS = [
  'manual_task_type_not_allowed',
  'manual_task_subject_invalid',
  'manual_task_text_too_long',
  'manual_task_queue_not_allowed',
  'manual_task_assignee_forbidden',
  'manual_task_due_in_past',
  'manual_task_idempotency_conflict',
];

export function NewTaskDrawer({
  people,
  onClose,
  onCreated,
}: {
  people: ReadonlyArray<{ id: string; name: string }>;
  onClose: () => void;
  onCreated: (taskId: string) => void;
}) {
  const { t, timeZone } = useI18n();
  const words = useReviewWords();
  const id = useId();
  const options = useManualTaskOptions();
  const create = useCreateManualTask();
  // One key for each open form, so a second press or a retry cannot add the task twice.
  const [attempt] = useState(() => crypto.randomUUID());
  const [form, setForm] = useState({
    type: '',
    subject: '',
    description: '',
    reference: '',
    queue: '',
    priority: '20',
    due: '',
    assignee: '',
  });
  const [error, setError] = useState<string | null>(null);
  const types = options.data?.task_types ?? [];
  const type = form.type || types[0]?.key || '';
  const optional = (key: string) => fill(t('manualTasks.optional'), { label: t(`manualTasks.${key}`) });
  const field = (key: keyof typeof form) => ({
    id: `${id}-${key}`,
    value: form[key],
    onChange: (event: { target: { value: string } }) =>
      setForm((current) => ({ ...current, [key]: event.target.value })),
  });

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!form.subject.trim() || create.isPending) return;
    setError(null);
    const dueAt = form.due ? zonedDateTimeInputToUtc(form.due, timeZone) : null;
    if (form.due && (!dueAt || Date.parse(dueAt) <= Date.now())) {
      setError(t('manualTasks.errors.manual_task_due_in_past'));
      return;
    }
    try {
      const taskId = await create.mutateAsync({
        taskType: type,
        subject: form.subject.trim(),
        description: form.description.trim() || undefined,
        reference: form.reference.trim() || undefined,
        queue: form.queue || undefined,
        priority: Number(form.priority),
        dueAt: dueAt ?? undefined,
        assignedTo: form.assignee || undefined,
        idempotencyKey: attempt,
      });
      pushToast(t('manualTasks.created'), 'good');
      onCreated(taskId);
    } catch (failure) {
      setError(t(refusalKey(failure, 'manualTasks.errors', REFUSALS, 'failed')));
    }
  }

  let body;
  if (options.isLoading) body = <StateView kind="loading" />;
  else if (options.error) {
    const key = refusalKey(options.error, 'manualTasks.errors', [], 'failed');
    body = key.endsWith('forbidden') ? (
      <StateView kind="denied" capability={CAP.TASKS_WRITE} hint={t(key)} />
    ) : (
      <StateView kind="error" onRetry={() => void options.refetch()} />
    );
  } else if (!types.length) {
    body = <StateView kind="empty" title={t('manualTasks.noTypes')} hint={t('manualTasks.noTypesHint')} />;
  } else {
    body = (
      <form id={`${id}-form`} onSubmit={(event) => void save(event)}>
        <p className="state__hint">{t('manualTasks.intro')}</p>
        <div className="field">
          <label htmlFor={`${id}-subject`} className="field__label">
            {t('manualTasks.title')}
          </label>
          <input {...field('subject')} required maxLength={200} dir="auto" />
        </div>
        <div className="field">
          <label htmlFor={`${id}-description`} className="field__label">
            {optional('note')}
          </label>
          <textarea {...field('description')} rows={4} maxLength={2000} dir="auto" />
        </div>
        <div className="field">
          <label htmlFor={`${id}-type`} className="field__label">
            {t('manualTasks.type')}
          </label>
          <select {...field('type')} value={type}>
            {types.map((row) => (
              <option key={row.key} value={row.key}>
                {words.label('task_type', row.key)}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor={`${id}-queue`} className="field__label">
            {t('manualTasks.queue')}
          </label>
          <select {...field('queue')}>
            <option value="">{t('manualTasks.usualQueue')}</option>
            {(options.data?.queues ?? []).map((queue) => (
              <option key={queue} value={queue}>
                {words.label('queue', queue)}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor={`${id}-priority`} className="field__label">
            {t('manualTasks.priority')}
          </label>
          <select {...field('priority')}>
            {PRIORITIES.map((row) => (
              <option key={row.key} value={row.value}>
                {t(`manualTasks.priorities.${row.key}`)}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor={`${id}-due`} className="field__label">
            {optional('due')}
          </label>
          <input {...field('due')} type="datetime-local" aria-describedby={`${id}-due-hint`} />
          <span id={`${id}-due-hint`} className="field__hint">
            {t('manualTasks.dueHint')}
          </span>
        </div>
        <div className="field">
          <label htmlFor={`${id}-assignee`} className="field__label">
            {t('manualTasks.assignee')}
          </label>
          <select {...field('assignee')}>
            <option value="">{t('manualTasks.nobody')}</option>
            {people.map((person) => (
              <option key={person.id} value={person.id}>
                {person.name}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor={`${id}-reference`} className="field__label">
            {optional('reference')}
          </label>
          <input
            {...field('reference')}
            maxLength={80}
            dir="auto"
            aria-describedby={`${id}-reference-hint`}
          />
          <span id={`${id}-reference-hint`} className="field__hint">
            {t('manualTasks.referenceHint')}
          </span>
        </div>
        {error ? (
          <p role="alert" style={{ color: 'var(--danger-ink)' }}>
            {error}
          </p>
        ) : null}
      </form>
    );
  }

  return (
    <Drawer
      open
      title={t('manualTasks.newTask')}
      onClose={onClose}
      footer={
        <>
          <Button label={t('manualTasks.cancel')} kind="ghost" onClick={onClose} />
          <button
            type="submit"
            form={`${id}-form`}
            className="btn btn--primary"
            disabled={!types.length || !form.subject.trim() || create.isPending}
          >
            {t('manualTasks.create')}
          </button>
        </>
      }
    >
      {body}
    </Drawer>
  );
}

export function ReturnToQueue({
  taskId,
  revision,
  person,
  disabled,
  title,
  onReturned,
}: {
  taskId: string;
  /** Changes with every change to the task, so a later return is a new one and a retry is not. */
  revision: string;
  person: string;
  disabled: boolean;
  title?: string;
  onReturned: (taskEventId: string | null) => Promise<unknown> | void;
}) {
  const { t } = useI18n();
  const [asking, setAsking] = useState(false);
  const back = useReturnTaskToQueue();

  async function send() {
    try {
      const eventId = await back.mutateAsync({
        taskId,
        idempotencyKey: `console-review-queue:unassign:${taskId}:${revision}`,
      });
      await onReturned(eventId);
      setAsking(false);
      pushToast(t('manualTasks.returned'), 'good');
    } catch (failure) {
      pushToast(t(refusalKey(failure, 'manualTasks.errors', [], 'returnFailed')), 'danger');
    }
  }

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
        <Modal
          open
          title={t('manualTasks.returnTitle')}
          onClose={() => setAsking(false)}
          footer={
            <>
              <Button label={t('manualTasks.cancel')} kind="ghost" onClick={() => setAsking(false)} />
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
      ) : null}
    </>
  );
}
