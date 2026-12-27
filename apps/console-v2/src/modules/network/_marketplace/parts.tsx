// Shared by the marketplace request, pool, partner and partner-work screens: words, chips, fields and the action dialog.
import {
  cloneElement,
  useCallback,
  useId,
  useMemo,
  type CSSProperties,
  type ReactElement,
  type ReactNode,
} from 'react';
import { Button, type ButtonKind } from '@/components/Button';
import { Chip } from '@/components/Chip';
import { Modal } from '@/components/Modal';
import { StateView } from '@/components/StateView';
import { fill, useI18n } from '@/lib/i18n';
import { MarketplaceError } from '@/lib/marketplace-queries';
import { useNetworkLabel } from '../_network-labels';
import { amountOf, rec, str, toneOf } from './records';

export const stack: CSSProperties = { display: 'grid', gap: 'var(--s-3)', minWidth: 0 };
export const bar: CSSProperties = {
  display: 'flex',
  flexWrap: 'wrap',
  gap: 'var(--s-2)',
  alignItems: 'center',
};
export const quiet: CSSProperties = { margin: 0, color: 'var(--ink-2)', fontSize: 'var(--text-sm)' };

const plain = (code: string) => {
  const words = code.replace(/[_-]+/g, ' ').trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
};

/** Stored codes and records as words in the app language. */
export function useMarketWords() {
  const { t, fmtCurrency, fmtNumber } = useI18n();
  const label = useNetworkLabel();
  const named = useCallback(
    (group: string, code: unknown, fallback?: string) =>
      str(code) ? t(`marketplaceRequests.${group}.${str(code)}`, fallback || plain(str(code))) : '—',
    [t],
  );
  return useMemo(() => {
    const per = (pricing: unknown) => {
      const basis = str(rec(pricing).rate_basis);
      return basis ? named('rates', basis) : '';
    };
    const price = (pricing: unknown) => {
      const amount = amountOf(pricing);
      const currency = str(rec(pricing).currency);
      if (amount === null) return '';
      const figure = /^[A-Za-z]{3}$/.test(currency)
        ? fmtCurrency(amount, currency.toUpperCase())
        : fmtNumber(amount);
      return [figure, per(pricing)].filter(Boolean).join(' ');
    };
    return {
      price,
      status: (group: string, code: unknown) => named(`status.${group}`, code),
      field: (key: string, title?: string) => named('fields', key, title),
      value: (code: string) => named('values', code),
      rate: (code: string) => named('rates', code),
      audience: (code: unknown) => named('audience', code),
      kind: (code: unknown) => (str(code) ? label('marketplace_request_kind', str(code)) : '—'),
      partnerType: (code: unknown) => label('participant_type', str(code)),
      /** Why the server refused, in words. Unknown reasons read as the plain failure of the action. */
      error: (error: unknown, failed: string) =>
        error instanceof MarketplaceError ? t(`marketplaceRequests.errors.${error.code}`, failed) : failed,
    };
  }, [fmtCurrency, fmtNumber, label, named, t]);
}

export function StatusChip({ group, status }: { group: string; status: unknown }) {
  const words = useMarketWords();
  if (!str(status)) return <span>—</span>;
  return <Chip label={words.status(group, status)} kind={toneOf(status)} size="xs" />;
}

type Control = ReactElement<{ id?: string; 'aria-invalid'?: boolean; 'aria-describedby'?: string }>;

/** A labelled control. The hint and the error are read out with it. */
export function Field({
  label,
  hint,
  error,
  optional,
  children,
}: {
  label: string;
  hint?: string;
  error?: string;
  optional?: boolean;
  children: Control;
}) {
  const { t } = useI18n();
  const id = useId();
  const note = error || hint;
  return (
    <div className="field" style={{ marginBottom: 0 }}>
      <label className="field__label" htmlFor={id}>
        {optional ? fill(t('marketplaceRequests.form.optional'), { label }) : label}
      </label>
      {cloneElement(children, {
        id,
        'aria-invalid': error ? true : undefined,
        'aria-describedby': note ? `${id}-note` : undefined,
      })}
      {note ? (
        <span
          id={`${id}-note`}
          className="field__hint"
          role={error ? 'alert' : undefined}
          style={error ? { color: 'var(--danger-ink)' } : undefined}
        >
          {note}
        </span>
      ) : null}
    </div>
  );
}

export function FormError({ children }: { children: ReactNode }) {
  return children ? (
    <p role="alert" style={{ ...quiet, color: 'var(--danger-ink)' }}>
      {children}
    </p>
  ) : null;
}

/** One question, its fields and one confirm button. It stays open and says why when the server refuses. */
export function ActionDialog({
  title,
  note,
  confirm,
  kind = 'primary',
  capability,
  anyCapabilities,
  busy,
  blocked,
  error,
  secondary,
  onConfirm,
  onClose,
  children,
}: {
  title: string;
  note?: string;
  confirm: string;
  kind?: ButtonKind;
  capability?: string;
  anyCapabilities?: string[];
  busy: boolean;
  /** Nothing to confirm until the person looks again, such as an offer that changed. */
  blocked?: boolean;
  error?: string | null;
  secondary?: ReactNode;
  onConfirm: () => void;
  onClose: () => void;
  children?: ReactNode;
}) {
  const { t } = useI18n();
  return (
    <Modal
      open
      title={title}
      onClose={() => {
        if (!busy) onClose();
      }}
      footer={
        <>
          <Button label={t('common.cancel')} kind="ghost" disabled={busy} onClick={onClose} />
          {secondary}
          <Button
            label={confirm}
            kind={kind}
            capability={capability}
            anyCapabilities={anyCapabilities}
            disabled={busy || blocked}
            onClick={onConfirm}
          />
        </>
      }
    >
      <div style={stack}>
        {note ? <p style={quiet}>{note}</p> : null}
        {children}
        <FormError>{error}</FormError>
      </div>
    </Modal>
  );
}

/** Loading, refused or failed; null when the data is there to show. */
export function QueryState({
  query,
  capability,
  failed,
}: {
  query: { isLoading: boolean; isError: boolean; error: unknown; refetch: () => unknown };
  capability: string;
  failed: string;
}) {
  const words = useMarketWords();
  if (query.isLoading) return <StateView kind="loading" />;
  if (!query.isError) return null;
  if (query.error instanceof MarketplaceError && query.error.code === 'not_allowed') {
    return <StateView kind="denied" capability={capability} />;
  }
  return (
    <StateView kind="error" hint={words.error(query.error, failed)} onRetry={() => void query.refetch()} />
  );
}
