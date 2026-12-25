// tool-tabs.tsx: the tab strip shared by the platform tool screens. One tab is in
// the tab order at a time; arrow keys, Home and End move between tabs.
import type { KeyboardEvent, ReactNode } from 'react';
import { useI18n } from '@/lib/i18n';

export interface ToolTab<Id extends string> {
  id: Id;
  label: string;
  count?: number;
}

export interface ToolTabsProps<Id extends string> {
  /** Prefix for tab ids, panel id and test ids. */
  name: string;
  ariaLabel: string;
  tabs: Array<ToolTab<Id>>;
  active: Id;
  onChange: (id: Id) => void;
}

export function ToolTabs<Id extends string>({ name, ariaLabel, tabs, active, onChange }: ToolTabsProps<Id>) {
  const { dir, fmtNumber } = useI18n();

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const index = tabs.findIndex((tab) => tab.id === active);
    const forward = dir === 'rtl' ? 'ArrowLeft' : 'ArrowRight';
    const back = dir === 'rtl' ? 'ArrowRight' : 'ArrowLeft';
    const next =
      event.key === forward
        ? (index + 1) % tabs.length
        : event.key === back
          ? (index - 1 + tabs.length) % tabs.length
          : event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? tabs.length - 1
              : -1;
    const target = tabs[next];
    if (!target) return;
    event.preventDefault();
    onChange(target.id);
    document.getElementById(`${name}-tab-${target.id}`)?.focus();
  }

  return (
    <div className="tabs" role="tablist" aria-label={ariaLabel} onKeyDown={onKeyDown}>
      {tabs.map((tab) => {
        const selected = tab.id === active;
        return (
          <button
            key={tab.id}
            id={`${name}-tab-${tab.id}`}
            type="button"
            role="tab"
            aria-selected={selected}
            aria-controls={selected ? `${name}-panel` : undefined}
            tabIndex={selected ? 0 : -1}
            className={`tabs__tab ${selected ? 'is-active' : ''}`}
            onClick={() => onChange(tab.id)}
            data-testid={`${name}-tab-${tab.id}`}
          >
            {tab.label}
            {tab.count == null ? null : <span className="muted"> {fmtNumber(tab.count)}</span>}
          </button>
        );
      })}
    </div>
  );
}

export function ToolTabPanel({
  name,
  active,
  children,
}: {
  name: string;
  active: string;
  children: ReactNode;
}) {
  return (
    <div
      id={`${name}-panel`}
      role="tabpanel"
      aria-labelledby={`${name}-tab-${active}`}
      style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0, minWidth: 0 }}
    >
      {children}
    </div>
  );
}

/** Label and value rows for a side panel. */
export function ToolFacts({ rows }: { rows: Array<[label: string, value: ReactNode]> }) {
  return (
    <div className="kvgrid">
      {rows.map(([label, value]) => (
        <div className="kvgrid__row" key={label}>
          <span className="kvgrid__key">{label}</span>
          <span className="kvgrid__val" style={{ overflowWrap: 'anywhere', minWidth: 0 }}>
            {value}
          </span>
        </div>
      ))}
    </div>
  );
}
