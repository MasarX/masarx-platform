// Page tabs with the keyboard behaviour screen-reader users expect: one tab stop, arrows move.
import type { KeyboardEvent, ReactNode } from 'react';
import { useI18n } from '@/lib/i18n';

export interface ModuleTab<K extends string> {
  key: K;
  label: string;
  /** Leave out while the number is not known. */
  count?: number;
}

export function ModuleTabs<K extends string>({
  idPrefix,
  label,
  tabs,
  active,
  onChange,
  testId,
}: {
  idPrefix: string;
  label: string;
  tabs: ReadonlyArray<ModuleTab<K>>;
  active: K;
  onChange: (key: K) => void;
  testId?: string;
}) {
  const { dir, fmtNumber } = useI18n();
  const move = (event: KeyboardEvent<HTMLDivElement>) => {
    const index = tabs.findIndex((tab) => tab.key === active);
    const forward = dir === 'rtl' ? 'ArrowLeft' : 'ArrowRight';
    const back = dir === 'rtl' ? 'ArrowRight' : 'ArrowLeft';
    const target =
      event.key === forward
        ? (index + 1) % tabs.length
        : event.key === back
          ? (index - 1 + tabs.length) % tabs.length
          : event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? tabs.length - 1
              : null;
    const next = target === null ? undefined : tabs[target];
    if (!next) return;
    event.preventDefault();
    onChange(next.key);
    document.getElementById(`${idPrefix}-tab-${next.key}`)?.focus();
  };
  return (
    <div className="tabs" role="tablist" aria-label={label} onKeyDown={move} data-testid={testId}>
      {tabs.map((tab) => (
        <button
          key={tab.key}
          type="button"
          role="tab"
          id={`${idPrefix}-tab-${tab.key}`}
          aria-selected={active === tab.key}
          aria-controls={active === tab.key ? `${idPrefix}-panel` : undefined}
          tabIndex={active === tab.key ? 0 : -1}
          className={`tabs__tab ${active === tab.key ? 'is-active' : ''}`}
          onClick={() => onChange(tab.key)}
          data-testid={`${idPrefix}-tab-${tab.key}`}
        >
          {tab.label}
          {tab.count === undefined ? null : (
            <>
              {' '}
              <bdi className="mono">{fmtNumber(tab.count)}</bdi>
            </>
          )}
        </button>
      ))}
    </div>
  );
}

export function ModuleTabPanel({
  idPrefix,
  active,
  children,
  testId,
}: {
  idPrefix: string;
  active: string;
  children: ReactNode;
  testId?: string;
}) {
  return (
    <div
      role="tabpanel"
      id={`${idPrefix}-panel`}
      aria-labelledby={`${idPrefix}-tab-${active}`}
      data-testid={testId}
    >
      {children}
    </div>
  );
}
