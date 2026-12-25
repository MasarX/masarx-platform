// _cells.tsx: small display parts the Insights log screens share.
import type { CSSProperties, ReactNode } from 'react';
import { decisionScopeName } from '@/lib/decision-labels';
import { useT } from '@/lib/i18n';

const CODE_STYLE: CSSProperties = {
  display: 'block',
  fontSize: '10.5px',
  color: 'var(--ink-3)',
  overflowWrap: 'anywhere',
};

/** Plain words first, with the stored code under them. */
export function NamedCode({ name, code }: { name: string; code: string }) {
  return (
    <>
      <span>{name}</span>
      {name === code ? null : (
        <span style={CODE_STYLE}>
          <bdi className="mono">{code}</bdi>
        </span>
      )}
    </>
  );
}

/** The level that decided, such as "client"; a dash when it was not recorded. */
export function ScopeName({ value }: { value: unknown }): ReactNode {
  const t = useT();
  if (!value) return '—';
  return decisionScopeName(value, t) ?? <bdi>{String(value)}</bdi>;
}

/** An id or another stored value, kept in its own reading direction. */
export function CodeValue({ value }: { value: unknown }): ReactNode {
  return value == null || value === '' ? '—' : <bdi>{String(value)}</bdi>;
}
