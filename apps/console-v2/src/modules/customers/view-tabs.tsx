// view-tabs.tsx: named views with counts above a list. Each view is a filter toggle, not a separate panel.
import { useFmtNumber } from '@/lib/i18n';

export interface ViewTab<Id extends string = string> {
  id: Id;
  label: string;
  /** Rows in the view. Leave out while the number is unknown. */
  count?: number;
}

interface ViewTabsProps<Id extends string> {
  label: string;
  tabs: Array<ViewTab<Id>>;
  value: Id;
  onChange: (id: Id) => void;
}

export function ViewTabs<Id extends string>({ label, tabs, value, onChange }: ViewTabsProps<Id>) {
  const fmtNumber = useFmtNumber();
  return (
    <div className="tabs" role="group" aria-label={label}>
      {tabs.map((tab) => (
        <button
          key={tab.id}
          type="button"
          className={`tabs__tab ${tab.id === value ? 'is-active' : ''}`}
          aria-pressed={tab.id === value}
          onClick={() => onChange(tab.id)}
        >
          {tab.label}
          {tab.count == null ? null : (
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
