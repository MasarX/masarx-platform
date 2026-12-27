// One request to change a webhook token: what was asked, who answered, and what this person can do next.
import { useId, useState, type ReactNode } from 'react';
import { Button } from './Button';
import { Chip, type ChipKind } from './Chip';
import { KvGrid, type KvRow } from './KvGrid';
import { StateView } from './StateView';
import { pushToast } from './toastStore';
import { CAP } from '@/lib/capabilities';
import { useI18n } from '@/lib/i18n';
import { useCapability } from '@/lib/identity';
import {
  tokenRequestFailure,
  useChangeTokenRequest,
  useTokenRequests,
  type TokenRequest,
  type TokenRequestChange,
  type TokenRequestStatus,
} from '@/lib/token-requests-queries';

const TONE: Record<TokenRequestStatus, ChipKind> = {
  pending: 'warn',
  approved: 'info',
  refused: 'danger',
  completed: 'good',
};

export function TokenRequestChip({ status }: { status: TokenRequestStatus }) {
  const { t } = useI18n();
  return <Chip label={t(`tokenRequests.status.${status}`)} kind={TONE[status]} size="xs" />;
}

function useSend() {
  const { t } = useI18n();
  const mutation = useChangeTokenRequest();
  const [error, setError] = useState<string | null>(null);
  async function send(change: TokenRequestChange): Promise<boolean> {
    setError(null);
    try {
      const { already_open: isOpen } = await mutation.mutateAsync(change);
      pushToast(t(isOpen ? 'tokenRequests.alreadyOpen' : `tokenRequests.done.${change.kind}`), 'good');
      return true;
    } catch (failure) {
      setError(t(tokenRequestFailure(failure)));
      return false;
    }
  }
  return { send, error, setError, isSending: mutation.isPending };
}

function Reason({
  label,
  value,
  onChange,
}: {
  label: string;
  value: string;
  onChange: (next: string) => void;
}) {
  const id = useId();
  return (
    <div className="field">
      <label className="field__label" htmlFor={id}>
        {label}
      </label>
      <textarea
        id={id}
        rows={2}
        maxLength={500}
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
    </div>
  );
}

const Refusal = ({ text }: { text: string | null }) =>
  text ? (
    <p role="alert" style={{ color: 'var(--danger)', fontSize: 12.5 }}>
      {text}
    </p>
  ) : null;

const Actions = ({ children }: { children: ReactNode }) => (
  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 8 }}>{children}</div>
);

export function AskForTokenChange({
  source,
  onDone,
  kind = 'primary',
}: {
  source: { id: string; name?: string | null } | null;
  onDone?: () => void;
  kind?: 'primary' | 'ghost';
}) {
  const { t } = useI18n();
  const [reason, setReason] = useState('');
  const { send, error, setError, isSending } = useSend();
  async function submit() {
    if (!source) return setError(t('tokenRequests.failed.sourceMissing'));
    if (!reason.trim()) return setError(t('tokenRequests.failed.reasonMissing'));
    if (await send({ kind: 'request', source, reason: reason.trim() })) onDone?.();
  }
  return (
    <>
      <Reason label={t('tokenRequests.reason')} value={reason} onChange={setReason} />
      <Refusal text={error} />
      <Actions>
        <Button
          label={t('tokenRequests.ask')}
          kind={kind}
          capability={CAP.TOKEN_ROTATION_REQUEST}
          disabled={isSending}
          onClick={() => void submit()}
        />
      </Actions>
    </>
  );
}

/** Approve and refuse for a colleague, or the last step once the token changed. */
export function TokenRequestActions({
  request,
  changeToken,
}: {
  request: TokenRequest;
  /** Shown while an approved token still has to be changed. */
  changeToken: ReactNode;
}) {
  const { t } = useI18n();
  const [note, setNote] = useState('');
  const { send, error, setError, isSending } = useSend();
  function answer(kind: 'approve' | 'refuse') {
    if (kind === 'refuse' && !note.trim()) return setError(t('tokenRequests.failed.noteMissing'));
    void send({ kind, id: request.id, note: note.trim() });
  }
  if (request.status === 'pending') {
    if (request.is_own) return <p className="state__hint">{t('tokenRequests.waitForColleague')}</p>;
    return (
      <>
        <Reason label={t('tokenRequests.note')} value={note} onChange={setNote} />
        <Refusal text={error} />
        <Actions>
          <Button
            label={t('tokenRequests.approve')}
            kind="primary"
            capability={CAP.TOKEN_ROTATION_APPROVE}
            disabled={isSending}
            onClick={() => answer('approve')}
          />
          <Button
            label={t('tokenRequests.refuse')}
            kind="danger"
            capability={CAP.TOKEN_ROTATION_APPROVE}
            disabled={isSending}
            onClick={() => answer('refuse')}
          />
        </Actions>
      </>
    );
  }
  if (request.status !== 'approved') return null;
  return (
    <>
      <p className="state__hint">
        {t(request.token_changed ? 'tokenRequests.tokenChanged' : 'tokenRequests.nowChange')}
      </p>
      <Refusal text={error} />
      <Actions>
        {request.token_changed ? (
          <Button
            label={t('tokenRequests.complete')}
            kind="primary"
            capability={CAP.WEBHOOKS_WRITE}
            disabled={isSending}
            onClick={() => void send({ kind: 'complete', id: request.id })}
          />
        ) : (
          changeToken
        )}
      </Actions>
    </>
  );
}

export function TokenRequestFacts({ request }: { request: TokenRequest }) {
  const { t, fmtDateTime } = useI18n();
  const step = (key: string, at?: string | null, by?: string | null): KvRow[] =>
    at
      ? [
          {
            key,
            label: t(`tokenRequests.${key}`),
            value: (
              <>
                <bdi>{by || t('tokenRequests.somebody')}</bdi>, <bdi>{fmtDateTime(at)}</bdi>
              </>
            ),
          },
        ]
      : [];
  return (
    <KvGrid
      rows={[
        {
          key: 'status',
          label: t('tokenRequests.statusLabel'),
          value: <TokenRequestChip status={request.status} />,
        },
        { key: 'reason', label: t('tokenRequests.reasonGiven'), value: <bdi>{request.reason}</bdi> },
        ...step('asked', request.requested_at, request.requested_by_name),
        ...step(
          request.status === 'refused' ? 'refusedBy' : 'approvedBy',
          request.reviewed_at,
          request.reviewed_by_name,
        ),
        ...(request.review_note
          ? [{ key: 'note', label: t('tokenRequests.noteGiven'), value: <bdi>{request.review_note}</bdi> }]
          : []),
        ...step('completedBy', request.completed_at, request.completed_by_name),
      ]}
    />
  );
}

/** The part of a source panel about token requests: the open one, or a form to ask. */
export function SourceTokenRequest({
  source,
  isArchived,
  changeToken,
}: {
  source: { id: string; name?: string | null };
  isArchived: boolean;
  changeToken: ReactNode;
}) {
  const { t } = useI18n();
  const canRead = useCapability(CAP.TOKEN_ROTATION_READ);
  const canAsk = useCapability(CAP.TOKEN_ROTATION_REQUEST);
  const [isAsking, setIsAsking] = useState(false);
  const requests = useTokenRequests(source.id, canRead);
  if (!canRead) return null;
  if (requests.isPending) return <StateView kind="loading" />;
  if (requests.isError) return <StateView kind="error" onRetry={() => void requests.refetch()} />;
  const open = requests.data.find((request) => request.status === 'pending' || request.status === 'approved');
  if (!open && (isArchived || !canAsk)) return null;
  return (
    <div data-testid="source-token-request" style={{ padding: '8px 14px 0', textAlign: 'start' }}>
      {open ? (
        <>
          <TokenRequestFacts request={open} />
          <TokenRequestActions request={open} changeToken={changeToken} />
        </>
      ) : isAsking ? (
        <AskForTokenChange source={source} kind="ghost" onDone={() => setIsAsking(false)} />
      ) : (
        <Button
          label={t('tokenRequests.ask')}
          iconName="rotate"
          kind="ghost"
          onClick={() => setIsAsking(true)}
        />
      )}
    </div>
  );
}
