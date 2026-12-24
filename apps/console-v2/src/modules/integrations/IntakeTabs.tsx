// IntakeTabs.tsx: the keyboard-accessible tab strip the intake screens share.
import { useRef, type KeyboardEvent } from 'react';
import { useI18n } from '@/lib/i18n';

export interface IntakeTab<Id extends string> {
  id: Id;
  label: string;
  count?: number;
}

interface IntakeTabsProps<Id extends string> {
  /** Prefix for the tab and panel ids. Give the panel `id={`${idPrefix}-panel`}`. */
  idPrefix: string;
  label: string;
  tabs: Array<IntakeTab<Id>>;
  active: Id;
  onSelect: (id: Id) => void;
}

export function IntakeTabs<Id extends string>({
  idPrefix,
  label,
  tabs,
  active,
  onSelect,
}: IntakeTabsProps<Id>) {
  const { dir, fmtNumber } = useI18n();
  const listRef = useRef<HTMLDivElement>(null);

  function onKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    const forward = dir === 'rtl' ? 'ArrowLeft' : 'ArrowRight';
    const back = dir === 'rtl' ? 'ArrowRight' : 'ArrowLeft';
    let next: number;
    if (event.key === forward) next = (index + 1) % tabs.length;
    else if (event.key === back) next = (index - 1 + tabs.length) % tabs.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = tabs.length - 1;
    else return;
    event.preventDefault();
    onSelect(tabs[next]!.id);
    listRef.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
  }

  return (
    <div className="tabs" role="tablist" aria-label={label} ref={listRef}>
      {tabs.map((tab, index) => (
        <button
          key={tab.id}
          id={`${idPrefix}-tab-${tab.id}`}
          type="button"
          role="tab"
          aria-selected={tab.id === active}
          aria-controls={`${idPrefix}-panel`}
          tabIndex={tab.id === active ? 0 : -1}
          className={`tabs__tab ${tab.id === active ? 'is-active' : ''}`}
          onClick={() => onSelect(tab.id)}
          onKeyDown={(event) => onKeyDown(event, index)}
        >
          {tab.label}
          {tab.count != null ? (
            <>
              {' '}
              <bdi>{fmtNumber(tab.count)}</bdi>
            </>
          ) : null}
        </button>
      ))}
    </div>
  );
}
