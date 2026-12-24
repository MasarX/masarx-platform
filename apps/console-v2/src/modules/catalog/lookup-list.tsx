// lookup-list.tsx: the searchable list of reference lists, with the plain name first and the code below.
import { useState } from 'react';
import { Icon } from '@/components/Icon';
import { StateView } from '@/components/StateView';
import { humanizeToken } from '@/lib/display-text';
import { useI18n } from '@/lib/i18n';
import { ViewTabs } from '@/modules/customers/view-tabs';

type ListView = 'all' | 'editable' | 'locked';

interface LookupListItem {
  category: string;
  is_mutable?: boolean;
  values: ReadonlyArray<unknown>;
}

interface LookupListProps {
  items: LookupListItem[];
  activeCategory: string | null;
  onSelect: (category: string) => void;
}

function inView(item: LookupListItem, view: ListView): boolean {
  if (view === 'all') return true;
  return (item.is_mutable === false) === (view === 'locked');
}

export function LookupList({ items, activeCategory, onSelect }: LookupListProps) {
  const { t, fmtNumber } = useI18n();
  const [view, setView] = useState<ListView>('all');
  const [query, setQuery] = useState('');
  const needle = query.trim().toLowerCase();
  const matches = items.filter((item) =>
    [item.category, humanizeToken(item.category)].some((text) => text.toLowerCase().includes(needle)),
  );
  const shown = matches.filter((item) => inView(item, view));
  const tabs = (['all', 'editable', 'locked'] as const).map((id) => ({
    id,
    label: t(`catalogViews.lists.${id}`),
    count: matches.filter((item) => inView(item, id)).length,
  }));

  return (
    <div
      className="card"
      style={{ padding: 0, overflow: 'hidden', maxHeight: '70vh', display: 'flex', flexDirection: 'column' }}
    >
      <div style={{ padding: '10px 12px 4px' }}>
        <input
          type="search"
          className="dt-inline-input"
          style={{ width: '100%' }}
          aria-label={t('catalogViews.lists.search')}
          placeholder={t('catalogViews.lists.search')}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      </div>
      <ViewTabs label={t('catalogViews.lists.label')} tabs={tabs} value={view} onChange={setView} />
      <div style={{ overflowY: 'auto', minHeight: 0 }}>
        {shown.length === 0 ? (
          <StateView
            kind="empty"
            title={t('catalogViews.lists.none')}
            hint={t('catalogViews.lists.noneHint')}
          />
        ) : null}
        {shown.map((item) => {
          const isActive = activeCategory === item.category;
          const name = humanizeToken(item.category);
          const locked = item.is_mutable === false;
          return (
            <button
              key={item.category}
              type="button"
              onClick={() => onSelect(item.category)}
              aria-current={isActive ? 'true' : undefined}
              aria-label={[name, item.category, locked ? t('catalogLookups.lookupsModule.locked') : '']
                .filter(Boolean)
                .join(' ')}
              className={isActive ? 'is-selected' : undefined}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                width: '100%',
                padding: '8px 12px',
                background: isActive ? 'var(--accent-soft)' : 'transparent',
                border: 'none',
                borderBottom: '1px solid var(--line)',
                textAlign: 'start',
                cursor: 'pointer',
                fontFamily: 'inherit',
                color: 'inherit',
              }}
            >
              <span style={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}>
                <bdi style={{ display: 'block', fontSize: 12.5 }}>{name}</bdi>
                <bdi className="mono" style={{ display: 'block', fontSize: 10.5, color: 'var(--ink-3)' }}>
                  {item.category}
                </bdi>
              </span>
              {locked ? <Icon name="lock" size={12} /> : null}
              <bdi className="mono" style={{ fontSize: 10.5, color: 'var(--ink-3)' }}>
                {fmtNumber(item.values.length)}
              </bdi>
            </button>
          );
        })}
      </div>
    </div>
  );
}
