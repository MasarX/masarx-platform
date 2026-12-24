// _tabs.tsx: the tab row above a finance list, with a count on each tab.
import { useId, type KeyboardEvent, type ReactNode } from 'react';
import { useFmtNumber } from '@/lib/i18n';

export interface FinanceTab<K extends string> {
  key: K;
  label: string;
  count: number;
}

export function FinanceTabs<K extends string>({
  label,
  tabs,
  active,
  onChange,
  children,
}: {
  label: string;
  tabs: ReadonlyArray<FinanceTab<K>>;
  active: K;
  onChange: (key: K) => void;
  children: ReactNode;
}) {
  const id = useId();
  const fmtNumber = useFmtNumber();

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const rtl = document.documentElement.dir === 'rtl';
    const index = tabs.findIndex((tab) => tab.key === active);
    const next =
      event.key === (rtl ? 'ArrowLeft' : 'ArrowRight')
        ? (index + 1) % tabs.length
        : event.key === (rtl ? 'ArrowRight' : 'ArrowLeft')
          ? (index - 1 + tabs.length) % tabs.length
          : event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? tabs.length - 1
              : -1;
    if (next < 0) return;
    event.preventDefault();
    onChange(tabs[next]!.key);
    event.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]')[next]?.focus();
  }

  return (
    <>
      <div className="tabs" role="tablist" aria-label={label} onKeyDown={onKeyDown}>
        {tabs.map((tab) => (
          <button
            key={tab.key}
            type="button"
            role="tab"
            id={`${id}-${tab.key}`}
            aria-selected={tab.key === active}
            aria-controls={`${id}-panel`}
            tabIndex={tab.key === active ? 0 : -1}
            className={`tabs__tab ${tab.key === active ? 'is-active' : ''}`}
            onClick={() => onChange(tab.key)}
          >
            {`${tab.label} `}
            <bdi className="mono">{fmtNumber(tab.count)}</bdi>
          </button>
        ))}
      </div>
      <div
        role="tabpanel"
        id={`${id}-panel`}
        aria-labelledby={`${id}-${active}`}
        style={{ flex: 1, display: 'flex', flexDirection: 'column', minHeight: 0 }}
      >
        {children}
      </div>
    </>
  );
}
