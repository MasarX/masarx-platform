// tenant-parts.tsx: pieces the Tenants and Account pages share.
import { useId, useState, type FormEvent, type ReactNode } from 'react';
import { Button } from '@/components/Button';
import { Chip, type ChipKind } from '@/components/Chip';
import { pushToast } from '@/components/toastStore';
import type { SupportSession, TenantAction, TenantStatus } from '@/lib/data-source/tenants';
import { fill, fillNodes, useI18n } from '@/lib/i18n';
import { useIdentity } from '@/lib/identity';
import { useSupportAccessEnd } from '@/lib/tenant-queries';
import { useScopeRefresh } from '@/lib/useScopeRefresh';

const STATUS_KIND: Record<TenantStatus, ChipKind> = {
  active: 'good',
  suspended: 'danger',
  closing: 'warn',
  closed: 'neutral',
  erased: 'neutral',
};

export function TenantStatusChip({ status }: { status: TenantStatus }) {
  const { t } = useI18n();
  return (
    <Chip
      size="xs"
      kind={STATUS_KIND[status] ?? 'neutral'}
      label={t(`platformTenants.status.${status}`, status)}
    />
  );
}

export function SessionStatusChip({ status }: { status: SupportSession['status'] }) {
  const { t } = useI18n();
  return (
    <Chip
      size="xs"
      kind={status === 'active' ? 'warn' : 'neutral'}
      label={t(`platformTenants.session.${status}`, status)}
    />
  );
}

export function PanelSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section>
      <h3 style={{ margin: '16px 0 6px', fontSize: 'var(--text-sm)' }}>{title}</h3>
      {children}
    </section>
  );
}

export function EndSessionButton({ session }: { session: SupportSession }) {
  const { t } = useI18n();
  const { supportSession } = useIdentity();
  const end = useSupportAccessEnd();
  const refreshScope = useScopeRefresh();
  if (!session.can_end) return null;
  const onEnd = async () => {
    try {
      await end.mutateAsync(session.id);
    } catch {
      pushToast(t('platformTenants.endFailed'), 'danger');
      return;
    }
    pushToast(t('platformTenants.ended'), 'good');
    if (supportSession?.id === session.id) await refreshScope();
  };
  return (
    <Button
      label={t('platformTenants.end')}
      ariaLabel={fill(t('platformTenants.endFor'), { name: session.organization_name })}
      size="sm"
      disabled={end.isPending}
      onClick={(event) => {
        event.stopPropagation();
        void onEnd();
      }}
    />
  );
}

/** Support visits as a short list, for a side panel or a page section. */
export function SessionList({ sessions, emptyText }: { sessions: SupportSession[]; emptyText: string }) {
  const { t, fmtDateTime } = useI18n();
  if (sessions.length === 0) return <p className="tenant-note">{emptyText}</p>;
  return (
    <ul className="tenant-list">
      {sessions.map((session) => (
        <li key={session.id}>
          <div className="tenant-list__text">
            <bdi>{session.reason}</bdi>
            <span className="tenant-note">
              <bdi>{session.staff_name ?? '—'}</bdi>
              {' · '}
              <bdi>{fmtDateTime(session.started_at)}</bdi>
              {' · '}
              {t(`platformTenants.access.${session.allow_changes ? 'changes' : 'view'}`)}
            </span>
          </div>
          <SessionStatusChip status={session.status} />
          <EndSessionButton session={session} />
        </li>
      ))}
    </ul>
  );
}

const DANGER: ReadonlySet<string> = new Set(['suspend', 'schedule_closure', 'close', 'erase']);

export interface ReasonFormProps {
  action: TenantAction | 'support_access';
  explain: string;
  submitLabel?: string;
  /** The exact name the person must type before the button works. */
  confirmName?: string;
  extra?: ReactNode;
  /** Shown while the work runs, when it takes long. */
  pendingText?: string;
  failedText?: string;
  onCancel: () => void;
  onSubmit: (reason: string, typedName: string | undefined) => Promise<void>;
}

/** Asks why, and for the riskiest actions also for the tenant's name. */
export function ReasonForm({
  action,
  explain,
  submitLabel,
  confirmName,
  extra,
  pendingText,
  failedText,
  onCancel,
  onSubmit,
}: ReasonFormProps) {
  const { t } = useI18n();
  const id = useId();
  const [reason, setReason] = useState('');
  const [typed, setTyped] = useState('');
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const ready = reason.trim() !== '' && (confirmName === undefined || typed.trim() === confirmName.trim());

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!ready || pending) return;
    setPending(true);
    setFailed(false);
    try {
      await onSubmit(reason.trim(), confirmName === undefined ? undefined : typed.trim());
    } catch {
      setFailed(true);
      setPending(false);
    }
  };

  return (
    <form onSubmit={(event) => void submit(event)} data-testid={`tenant-form-${action}`}>
      <p style={{ marginBlock: '0 12px' }}>{explain}</p>
      {extra}
      <div className="field">
        <label className="field__label" htmlFor={`${id}-reason`}>
          {t('platformTenants.form.reason')}
        </label>
        <textarea
          id={`${id}-reason`}
          rows={3}
          maxLength={500}
          required
          value={reason}
          onChange={(event) => setReason(event.target.value)}
        />
      </div>
      {confirmName === undefined ? null : (
        <div className="field">
          <label className="field__label" style={{ textTransform: 'none' }} htmlFor={`${id}-name`}>
            {fillNodes(t('platformTenants.form.confirmName'), { name: <bdi key="name">{confirmName}</bdi> })}
          </label>
          <input
            id={`${id}-name`}
            autoComplete="off"
            required
            value={typed}
            onChange={(event) => setTyped(event.target.value)}
          />
        </div>
      )}
      {failed ? (
        <p role="alert" className="tenant-error">
          {failedText ?? t('platformTenants.form.failed')}
        </p>
      ) : null}
      {pending && pendingText ? <p role="status">{pendingText}</p> : null}
      <div className="tenant-actions tenant-actions--end">
        <Button label={t('platformTenants.form.cancel')} kind="ghost" disabled={pending} onClick={onCancel} />
        <Button
          label={submitLabel ?? t(`platformTenants.action.${action}`)}
          type="submit"
          kind={DANGER.has(action) ? 'danger' : 'primary'}
          disabled={!ready || pending}
        />
      </div>
    </form>
  );
}
