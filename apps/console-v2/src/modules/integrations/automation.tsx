// integrations/automation.tsx: the automation marketplace.
// One list per view and a side panel per row. The address holds the view and the open record, so links from the older
// Console and the provider sign-in return land on the right one:
//   ?view=browse|installed|connections|reviews  &focus=<record>  &version=<listing version to install>  &action=new
import { useMemo, type ReactNode } from 'react';
import type { UseQueryResult } from '@tanstack/react-query';
import { Button } from '@/components/Button';
import { DataTable, type DataTableColumn } from '@/components/DataTable';
import { Drawer } from '@/components/Drawer';
import { PageHeader } from '@/components/PageHeader';
import { StateView } from '@/components/StateView';
import { Chip } from '@/components/Chip';
import { CAP } from '@/lib/capabilities';
import { fill, useI18n } from '@/lib/i18n';
import { useCapability } from '@/lib/identity';
import { useCompleteResourceList, useResource } from '@/lib/queries';
import { readUrlParam, useUrlSource } from '@/lib/url-params';
import type { ListResult } from '@/types/domain';
import { IntakeTabs } from './IntakeTabs';
import { ConnectionForm, ConnectionPanel } from './_automation/ConnectionPanel';
import { InstallPanel } from './_automation/InstallPanel';
import { ListingPanel } from './_automation/ListingPanel';
import { PublishForm } from './_automation/PublishForm';
import { ReviewPanel } from './_automation/ReviewPanel';
import {
  StatusChip,
  useScopes,
  useWord,
  type ConnectionRow,
  type InstallRow,
  type ListingRow,
  type ReviewRow,
  type VersionRow,
  type View,
} from './_automation/shared';

const VIEWS: View[] = ['browse', 'installed', 'connections', 'reviews'];

interface Place {
  view?: View;
  focus?: string;
  action?: 'new';
}

function go(place: Place): void {
  const params = new URLSearchParams(window.location.search);
  for (const key of ['view', 'focus', 'version', 'action']) params.delete(key);
  for (const [key, value] of Object.entries(place)) if (value) params.set(key, value);
  window.history.pushState(null, '', `${window.location.pathname}?${params}`);
  window.dispatchEvent(new PopStateEvent('popstate'));
}

export function AutomationModule() {
  const { t } = useI18n();
  const source = useUrlSource();
  const canRead = useCapability(CAP.AUTOMATION_MARKETPLACE_READ);
  const requested = readUrlParam('view', source);
  const view = VIEWS.find((candidate) => candidate === requested) ?? 'browse';
  const focus = readUrlParam('focus', source);
  const version = readUrlParam('version', source);
  const adding = readUrlParam('action', source) === 'new';
  const newButton = {
    browse: { label: 'automationMarketplace.publish.open', capability: CAP.AUTOMATION_MARKETPLACE_PUBLISH },
    connections: {
      label: 'automationMarketplace.connection.new',
      capability: CAP.AUTOMATION_MARKETPLACE_MANAGE_CONNECTIONS,
    },
  }[view as 'browse' | 'connections'];
  const ViewBody = {
    browse: BrowseView,
    installed: InstalledView,
    connections: ConnectionsView,
    reviews: ReviewsView,
  }[view];

  return (
    <div className="page">
      <PageHeader
        eyebrow={t('routes.domains.integrations')}
        titlePlain={t('routes.titles./integrations/automation')}
        actions={
          canRead && newButton
            ? [
                <Button
                  key="new"
                  label={t(newButton.label)}
                  iconName="plus"
                  kind="primary"
                  capability={newButton.capability}
                  onClick={() => go({ view, action: 'new' })}
                />,
              ]
            : []
        }
      />
      {canRead ? (
        <>
          <IntakeTabs
            idPrefix="automation"
            label={t('automationMarketplace.views.label')}
            active={view}
            onSelect={(next) => go({ view: next })}
            tabs={VIEWS.map((id) => ({ id, label: t(`automationMarketplace.views.${id}`) }))}
          />
          <div id="automation-panel" role="tabpanel" aria-labelledby={`automation-tab-${view}`}>
            <ViewBody focus={focus} version={version} adding={adding} />
          </div>
        </>
      ) : (
        <StateView kind="denied" capability={CAP.AUTOMATION_MARKETPLACE_READ} />
      )}
    </div>
  );
}

interface ViewProps {
  focus: string | null;
  version: string | null;
  adding: boolean;
}

/** The list, its states, and the side panel for the record in the address. */
function RecordList<T extends { id: string } & Record<string, unknown>>({
  view,
  query,
  rows,
  columns,
  searchKeys,
  focus,
  title,
  panel,
  empty,
}: {
  view: View;
  query: UseQueryResult<ListResult<T>>;
  rows?: T[];
  columns: Array<DataTableColumn<T>>;
  searchKeys: string[];
  focus: string | null;
  title: (row: T) => string;
  panel: (row: T) => ReactNode;
  empty: string;
}) {
  const { t } = useI18n();
  const shown = rows ?? query.data?.rows ?? [];
  const open = focus ? shown.find((row) => row.id === focus) : undefined;
  if (query.isLoading) return <StateView kind="loading" />;
  if (query.isError) return <StateView kind="error" onRetry={() => void query.refetch()} />;
  return (
    <>
      {shown.length ? (
        <DataTable<T>
          columns={columns}
          rows={shown}
          searchKeys={searchKeys}
          viewKey={`automation_${view}`}
          entityKind={`automation_${view}`}
          onRowClick={(row) => go({ view, focus: row.id })}
        />
      ) : (
        <StateView kind="empty" title={empty} hint={t(`automationMarketplace.empty.${view}Hint`)} />
      )}
      <Drawer
        open={Boolean(focus)}
        title={open ? title(open) : t('automationMarketplace.missing.title')}
        onClose={() => go({ view })}
      >
        {open ? (
          <div key={open.id}>{panel(open)}</div>
        ) : (
          <StateView
            kind="empty"
            title={t('automationMarketplace.missing.title')}
            hint={t('automationMarketplace.missing.hint')}
          />
        )}
      </Drawer>
    </>
  );
}

const byId = <T extends { id: string }>(rows: T[] | undefined) =>
  new Map((rows ?? []).map((row) => [row.id, row]));

function BrowseView({ focus, version, adding }: ViewProps) {
  const { t, fmtDateTime } = useI18n();
  const word = useWord();
  const query = useCompleteResourceList<ListingRow>('automation_asset_listings');
  // An install link names a version; the listing it belongs to opens on the install form.
  const requested = useResource<VersionRow>('automation_asset_listing_versions', version ?? undefined);
  const columns: Array<DataTableColumn<ListingRow>> = [
    { key: 'title', label: t('automationMarketplace.columns.name') },
    {
      key: 'asset_kind',
      label: t('automationMarketplace.columns.kind'),
      render: (raw) => word('kind', raw),
      searchText: (row) => word('kind', row.asset_kind),
    },
    {
      key: 'visibility',
      label: t('automationMarketplace.columns.audience'),
      render: (raw) => word('visibility', raw),
      searchText: (row) => word('visibility', row.visibility),
    },
    {
      key: 'publication_status',
      label: t('automationMarketplace.columns.status'),
      render: (raw) => <StatusChip value={String(raw)} />,
      searchText: (row) => word('status', row.publication_status),
    },
    {
      key: 'updated_at',
      label: t('automationMarketplace.columns.updated'),
      render: (raw) => (raw ? fmtDateTime(String(raw)) : null),
    },
  ];
  return (
    <>
      <RecordList
        view="browse"
        query={query}
        columns={columns}
        searchKeys={['title', 'summary']}
        empty={t('automationMarketplace.empty.browse')}
        focus={focus ?? (version && !requested.isLoading ? (requested.data?.listing_id ?? version) : null)}
        title={(row) => row.title}
        panel={(row) => (
          <ListingPanel
            listing={row}
            startInstall={version}
            onInstalled={(id) => go({ view: 'installed', focus: id })}
          />
        )}
      />
      <Drawer
        open={adding}
        title={t('automationMarketplace.publish.open')}
        onClose={() => go({ view: 'browse' })}
      >
        <PublishForm
          onDone={(id) => go({ view: 'browse', focus: id })}
          onCancel={() => go({ view: 'browse' })}
        />
      </Drawer>
    </>
  );
}

function InstalledView({ focus }: ViewProps) {
  const { t, fmtDateTime } = useI18n();
  const word = useWord();
  const query = useCompleteResourceList<InstallRow>('automation_asset_installs');
  const listings = useCompleteResourceList<ListingRow>('automation_asset_listings');
  const scopes = useScopes([...new Set((query.data?.rows ?? []).map((row) => row.target_scope_type))]);
  const titles = useMemo(() => byId(listings.data?.rows), [listings.data]);
  const rows = (query.data?.rows ?? []).map((row) => ({
    ...row,
    name: titles.get(row.listing_id)?.title ?? t('automationMarketplace.installed.listingHidden'),
    where: scopes.name({ type: row.target_scope_type, id: row.target_scope_id }),
  }));
  const columns: Array<DataTableColumn<(typeof rows)[number]>> = [
    { key: 'name', label: t('automationMarketplace.columns.name') },
    { key: 'where', label: t('automationMarketplace.columns.where') },
    {
      key: 'install_status',
      label: t('automationMarketplace.columns.status'),
      render: (raw) => <StatusChip value={String(raw)} />,
      searchText: (row) => word('status', row.install_status),
    },
    {
      key: 'upgrade_available',
      label: t('automationMarketplace.columns.update'),
      render: (raw) =>
        raw === true ? (
          <Chip label={t('automationMarketplace.installed.available')} kind="info" size="xs" />
        ) : (
          t('automationMarketplace.none')
        ),
    },
    {
      key: 'asset_kind',
      label: t('automationMarketplace.columns.kind'),
      render: (raw) => word('kind', raw),
      searchText: (row) => word('kind', row.asset_kind),
    },
    {
      key: 'installed_at',
      label: t('automationMarketplace.columns.installed'),
      render: (raw) => (raw ? fmtDateTime(String(raw)) : null),
    },
  ];
  return (
    <RecordList
      view="installed"
      query={query as UseQueryResult<ListResult<(typeof rows)[number]>>}
      rows={rows}
      columns={columns}
      searchKeys={['name', 'where']}
      focus={focus}
      title={(row) => row.name}
      empty={t('automationMarketplace.empty.installed')}
      panel={(row) => <InstallPanel install={row} />}
    />
  );
}

function ConnectionsView({ focus, adding }: ViewProps) {
  const { t, fmtDateTime } = useI18n();
  const word = useWord();
  const canManage = useCapability(CAP.AUTOMATION_MARKETPLACE_MANAGE_CONNECTIONS);
  const query = useCompleteResourceList<ConnectionRow>('integration_connections', undefined, {
    enabled: canManage,
  });
  if (!canManage)
    return <StateView kind="denied" capability={CAP.AUTOMATION_MARKETPLACE_MANAGE_CONNECTIONS} />;
  const columns: Array<DataTableColumn<ConnectionRow>> = [
    { key: 'name', label: t('automationMarketplace.columns.name') },
    {
      key: 'status',
      label: t('automationMarketplace.columns.status'),
      render: (raw) => <StatusChip value={String(raw)} />,
      searchText: (row) => word('status', row.status),
    },
    {
      key: 'auth_type',
      label: t('automationMarketplace.connection.auth'),
      render: (raw) => word('auth', raw),
      searchText: (row) => word('auth', row.auth_type),
    },
    {
      key: 'provider_key',
      label: t('automationMarketplace.connection.service'),
      render: (raw) => <bdi dir="ltr">{String(raw)}</bdi>,
    },
    {
      key: 'last_tested_at',
      label: t('automationMarketplace.connection.lastCheck'),
      render: (raw) => (raw ? fmtDateTime(String(raw)) : t('automationMarketplace.connection.notChecked')),
    },
    {
      key: 'expires_at',
      label: t('automationMarketplace.connection.expires'),
      render: (raw) => (raw ? fmtDateTime(String(raw)) : null),
    },
  ];
  return (
    <>
      <RecordList
        view="connections"
        query={query}
        columns={columns}
        searchKeys={['name', 'provider_key']}
        focus={focus}
        title={(row) => row.name}
        empty={t('automationMarketplace.empty.connections')}
        panel={(row) => <ConnectionPanel connection={row} />}
      />
      <Drawer
        open={adding}
        title={t('automationMarketplace.connection.new')}
        onClose={() => go({ view: 'connections' })}
      >
        <ConnectionForm
          onDone={(id) => go({ view: 'connections', focus: id })}
          onCancel={() => go({ view: 'connections' })}
        />
      </Drawer>
    </>
  );
}

function ReviewsView({ focus }: ViewProps) {
  const { t, fmtDateTime, fmtNumber } = useI18n();
  const word = useWord();
  const query = useCompleteResourceList<ReviewRow>('automation_asset_reviews');
  const versions = useCompleteResourceList<VersionRow>('automation_asset_listing_versions');
  const listings = useCompleteResourceList<ListingRow>('automation_asset_listings');
  const versionById = useMemo(() => byId(versions.data?.rows), [versions.data]);
  const listingById = useMemo(() => byId(listings.data?.rows), [listings.data]);
  const rows = (query.data?.rows ?? []).map((row) => {
    const version = versionById.get(row.listing_version_id);
    return {
      ...row,
      name:
        listingById.get(version?.listing_id ?? '')?.title ??
        t('automationMarketplace.installed.listingHidden'),
      version_name: version
        ? fill(t('automationMarketplace.version'), { number: fmtNumber(version.listing_version_no) })
        : t('automationMarketplace.unknown'),
    };
  });
  const columns: Array<DataTableColumn<(typeof rows)[number]>> = [
    { key: 'name', label: t('automationMarketplace.columns.name') },
    { key: 'version_name', label: t('automationMarketplace.installed.version') },
    {
      key: 'review_status',
      label: t('automationMarketplace.columns.status'),
      render: (raw) => <StatusChip value={String(raw)} />,
      searchText: (row) => word('status', row.review_status),
    },
    { key: 'submission_notes', label: t('automationMarketplace.publish.notes') },
    {
      key: 'created_at',
      label: t('automationMarketplace.columns.sent'),
      render: (raw) => (raw ? fmtDateTime(String(raw)) : null),
    },
  ];
  return (
    <RecordList
      view="reviews"
      query={query as UseQueryResult<ListResult<(typeof rows)[number]>>}
      rows={rows}
      columns={columns}
      searchKeys={['name', 'submission_notes']}
      focus={focus}
      title={(row) => row.name}
      empty={t('automationMarketplace.empty.reviews')}
      panel={(row) => <ReviewPanel review={row} version={versionById.get(row.listing_version_id)} />}
    />
  );
}
