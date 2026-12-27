// index-page.tsx: `/platform/records`, every kind of record this person can read, by menu section.
import { useDeferredValue, useMemo, useState } from 'react';
import { Chip } from '@/components/Chip';
import { Icon } from '@/components/Icon';
import { PageHeader } from '@/components/PageHeader';
import { StateView } from '@/components/StateView';
import { getReadRegistry } from '@/lib/api';
import { objectRecord } from '@/lib/data-source';
import { useI18n } from '@/lib/i18n';
import { useIdentity } from '@/lib/identity';
import { canRead, GROUP_ORDER, readResource, type RecordResource } from './model';
import { recordsHref } from '@/lib/records-href';
import { RecordLink } from './record-link';

type View = 'all' | 'here' | 'own';

export function RecordsIndexModule() {
  const { t, locale, fmtNumber } = useI18n();
  const { user, hasCapability } = useIdentity();
  const registry = getReadRegistry();
  const [view, setView] = useState<View>('all');
  const [search, setSearch] = useState('');
  const query = useDeferredValue(search).trim().toLowerCase();

  const readable = useMemo(
    () =>
      Object.keys(objectRecord(registry))
        .flatMap((key) => readResource(registry, key, locale) ?? [])
        .filter((resource) => canRead(resource, { scopeType: user.access_scope_type, hasCapability }))
        .sort((a, b) => a.label.localeCompare(b.label, locale)),
    [registry, locale, user.access_scope_type, hasCapability],
  );
  const inView: Record<View, (resource: RecordResource) => boolean> = {
    all: () => true,
    here: (resource) => !resource.ownScreen,
    own: (resource) => Boolean(resource.ownScreen),
  };
  const shown = readable.filter(
    (resource) =>
      inView[view](resource) &&
      (!query ||
        resource.label.toLowerCase().includes(query) ||
        resource.key.replace(/_/g, ' ').includes(query.replace(/_/g, ' '))),
  );
  const groups = [
    ...GROUP_ORDER,
    ...new Set(shown.map((resource) => resource.group).filter((group) => !GROUP_ORDER.includes(group))),
  ]
    .map((group) => ({ group, resources: shown.filter((resource) => resource.group === group) }))
    .filter(({ resources }) => resources.length);

  return (
    <div className="page">
      <PageHeader eyebrow={t('routes.domains.platform')} titleAccent={t('platformRecords.title')} />
      <div className="dt-toolbar">
        {(['all', 'here', 'own'] as const).map((id) => (
          <button
            key={id}
            type="button"
            aria-pressed={view === id}
            className={`dt-tb-view-tab${view === id ? ' is-active' : ''}`}
            onClick={() => setView(id)}
            data-testid={`records-view-${id}`}
          >
            {t(`platformRecords.view.${id}`)}{' '}
            <span className="dt-tb-view__count">{fmtNumber(readable.filter(inView[id]).length)}</span>
          </button>
        ))}
        <div className="dt-tb-search">
          <Icon name="search" size={12} />
          <input
            type="search"
            value={search}
            placeholder={t('platformRecords.searchIndex')}
            aria-label={t('platformRecords.searchIndex')}
            onChange={(event) => setSearch(event.target.value)}
            data-testid="records-search"
          />
        </div>
        <span className="sr-only" role="status">
          {fmtNumber(shown.length)}
        </span>
      </div>
      {!shown.length ? (
        <StateView
          kind="empty"
          title={readable.length ? t('platformRecords.noMatch') : t('platformRecords.nothingReadable')}
          hint=""
        />
      ) : (
        <div style={{ overflow: 'auto', flex: 1, minHeight: 0 }}>
          {groups.map(({ group, resources }) => (
            <section key={group} aria-labelledby={`records-${group}`}>
              <h2
                id={`records-${group}`}
                style={{
                  margin: 0,
                  padding: '8px 16px',
                  position: 'sticky',
                  top: 0,
                  zIndex: 1,
                  background: 'var(--paper-2)',
                  fontSize: 'var(--text-sm)',
                  fontWeight: 600,
                }}
              >
                {t(`routes.domains.${group}`)} <span className="muted">{fmtNumber(resources.length)}</span>
              </h2>
              <ul
                style={{
                  margin: 0,
                  padding: 0,
                  listStyle: 'none',
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 280px), 1fr))',
                }}
              >
                {resources.map((resource) => (
                  <li
                    key={resource.key}
                    style={{
                      display: 'flex',
                      flexWrap: 'wrap',
                      alignItems: 'center',
                      gap: 8,
                      padding: '6px 16px',
                      borderBottom: '1px solid var(--line)',
                    }}
                    data-testid={`records-item-${resource.key}`}
                  >
                    <RecordLink
                      href={recordsHref(resource.key)}
                      style={{ flex: 1, minWidth: 0, padding: '4px 0', color: 'var(--ink)' }}
                    >
                      <bdi>{resource.label}</bdi>
                    </RecordLink>
                    {resource.ownScreen ? (
                      <RecordLink href={resource.ownScreen}>
                        <Chip size="xs" kind="info" label={t(`routes.titles.${resource.ownScreen}`)} />
                      </RecordLink>
                    ) : null}
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      )}
    </div>
  );
}
