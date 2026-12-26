// case-files.tsx: the files of one support case. Staff open them, and add one with a note for the customer or for staff only.
import { useId, useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Button } from '@/components/Button';
import { Chip } from '@/components/Chip';
import { StateView } from '@/components/StateView';
import { pushToast } from '@/components/toastStore';
import { CAP } from '@/lib/capabilities';
import {
  listSupportCaseFiles,
  sendSupportCaseFile,
  supportCaseFileUrl,
} from '@/lib/data-source/support-files';
import { fill, useI18n } from '@/lib/i18n';
import { refusalKey } from '@/lib/refusal';

const TYPES = ['image/jpeg', 'image/png', 'application/pdf'];
const MAX_BYTES = 10 * 1024 * 1024;
const REFUSALS = [
  'support_file_type_not_allowed',
  'support_file_too_large',
  'support_file_name_invalid',
  'support_file_limit_reached',
  'support_file_case_closed',
  'idempotency_key_conflict',
];

export function CaseFiles({ caseId, canAdd = false }: { caseId: string; canAdd?: boolean }) {
  const { t, fmtDateTime } = useI18n();
  const [adding, setAdding] = useState(false);
  const [opening, setOpening] = useState<string | null>(null);
  const files = useQuery({
    queryKey: ['support_case_files', caseId],
    queryFn: () => listSupportCaseFiles(caseId),
  });

  // The tab opens on the click itself so browsers do not block it.
  const open = async (id: string) => {
    const tab = window.open('', '_blank');
    if (tab) tab.opener = null;
    setOpening(id);
    try {
      const url = await supportCaseFileUrl(id);
      if (tab) tab.location.replace(url);
      else window.location.assign(url);
    } catch {
      tab?.close();
      pushToast(t('supportFiles.openFailed'), 'danger');
    } finally {
      setOpening(null);
    }
  };

  return (
    <section aria-label={t('supportFiles.title')} data-testid="support-case-files" style={{ padding: 14 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBlockEnd: 6 }}>
        <h4 className="eyebrow" style={{ margin: 0, flex: 1 }}>
          {t('supportFiles.title')}
        </h4>
        {canAdd && !adding ? (
          <Button
            size="sm"
            kind="ghost"
            label={t('supportFiles.add')}
            capability={CAP.SUPPORT_WRITE}
            onClick={() => setAdding(true)}
          />
        ) : null}
      </div>
      {files.isPending ? (
        <StateView kind="loading" />
      ) : files.error ? (
        <StateView kind="error" title={t('supportFiles.loadFailed')} onRetry={() => void files.refetch()} />
      ) : files.data.length === 0 ? (
        <p className="state__hint" style={{ margin: 0 }}>
          {t('supportFiles.empty')}
        </p>
      ) : (
        <ul
          data-testid="support-detail-attachments"
          style={{ padding: 0, margin: 0, listStyle: 'none', display: 'grid', gap: 6 }}
        >
          {files.data.map((file) => (
            <li
              key={file.message_id}
              style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}
            >
              <Button
                size="sm"
                kind="ghost"
                ariaLabel={fill(t('supportFiles.open'), { name: file.file_name })}
                disabled={opening === file.message_id}
                onClick={() => void open(file.message_id)}
              >
                <bdi style={{ overflowWrap: 'anywhere' }}>{file.file_name}</bdi>
              </Button>
              <span className="state__hint">{fmtDateTime(file.created_at)}</span>
              {file.staff_only ? <Chip size="xs" kind="warn" label={t('supportFiles.staffOnly')} /> : null}
            </li>
          ))}
        </ul>
      )}
      {canAdd && adding ? <AddFile key={caseId} caseId={caseId} onClose={() => setAdding(false)} /> : null}
    </section>
  );
}

function AddFile({ caseId, onClose }: { caseId: string; onClose: () => void }) {
  const { t } = useI18n();
  const client = useQueryClient();
  const id = useId();
  const [file, setFile] = useState<File | null>(null);
  const [note, setNote] = useState('');
  const [staffOnly, setStaffOnly] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The same file, note and audience keep their key, so a second try after an unclear answer adds them once.
  const [key, setKey] = useState(() => crypto.randomUUID());
  const change = (apply: () => void) => {
    apply();
    setError(null);
    setKey(crypto.randomUUID());
  };
  const send = useMutation({
    mutationFn: sendSupportCaseFile,
    onSuccess: async () => {
      pushToast(t('supportFiles.sent'), 'good');
      for (const resource of [
        'support_cases',
        'support_case_directory',
        'support_messages',
        'support_message_directory',
        'support_case_events',
      ]) {
        void client.invalidateQueries({ queryKey: ['list', resource] });
      }
      await client.invalidateQueries({ queryKey: ['support_case_files', caseId] });
      onClose();
    },
    onError: (cause) => setError(t(refusalKey(cause, 'supportFiles.errors', REFUSALS, 'failed'))),
  });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (send.isPending) return;
    if (!file) return setError(t('supportFiles.errors.missing'));
    if (!TYPES.includes(file.type)) return setError(t('supportFiles.errors.support_file_type_not_allowed'));
    if (!file.size || file.size > MAX_BYTES) return setError(t('supportFiles.errors.support_file_too_large'));
    send.mutate({ caseId, file, note: note.trim(), staffOnly, idempotencyKey: key });
  };
  return (
    <form onSubmit={submit} noValidate style={{ display: 'grid', gap: 10, marginBlockStart: 12 }}>
      <div className="field">
        <label className="field__label" htmlFor={`${id}-file`}>
          {t('supportFiles.file')}
        </label>
        <input
          id={`${id}-file`}
          type="file"
          accept={TYPES.join(',')}
          disabled={send.isPending}
          aria-describedby={`${id}-hint`}
          onChange={(event) => {
            const next = event.target.files?.[0] ?? null;
            change(() => setFile(next));
          }}
        />
        <span id={`${id}-hint`} className="field__hint">
          {t('supportFiles.hint')}
        </span>
      </div>
      <div className="field">
        <label className="field__label" htmlFor={`${id}-note`}>
          {t('supportFiles.note')}
        </label>
        <textarea
          id={`${id}-note`}
          dir="auto"
          rows={2}
          value={note}
          disabled={send.isPending}
          onChange={(event) => {
            const next = event.target.value;
            change(() => setNote(next));
          }}
        />
      </div>
      <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <input
          type="checkbox"
          checked={staffOnly}
          disabled={send.isPending}
          onChange={(event) => {
            const next = event.target.checked;
            change(() => setStaffOnly(next));
          }}
        />
        {t('supportFiles.staffOnlyChoice')}
      </label>
      {error ? (
        <p role="alert" style={{ margin: 0, color: 'var(--danger-ink)' }}>
          {error}
        </p>
      ) : null}
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
        <Button
          size="sm"
          kind="ghost"
          label={t('supportFiles.cancel')}
          disabled={send.isPending}
          onClick={onClose}
        />
        <Button
          size="sm"
          type="submit"
          label={t(
            send.isPending ? 'supportFiles.sending' : staffOnly ? 'supportFiles.save' : 'supportFiles.send',
          )}
          disabled={send.isPending}
          capability={CAP.SUPPORT_WRITE}
        />
      </div>
    </form>
  );
}
