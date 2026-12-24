// CountTabs.tsx: view buttons with a row count, shown above one table.
import { useI18n } from '@/lib/i18n';

export interface CountTab<Id extends string> {
  id: Id;
  label: string;
  /** Left out for a view that is not a list. */
  count?: number;
}

export function CountTabs<Id extends string>({
  label,
  tabs,
  value,
  onChange,
}: {
  label: string;
  tabs: Array<CountTab<Id>>;
  value: Id;
  onChange: (id: Id) => void;
}) {
  const { fmtNumber } = useI18n();
  return (
    <div className="tabs" role="group" aria-label={label}>
      {tabs.map((tab) => (
        <button
          key={tab.id}
          type="button"
          className={`tabs__tab ${value === tab.id ? 'is-active' : ''}`}
          aria-pressed={value === tab.id}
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
