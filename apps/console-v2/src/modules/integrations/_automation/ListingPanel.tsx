// ListingPanel.tsx: one listing, its versions, and the install and publish actions.
import { useState } from 'react';
import { Button } from '@/components/Button';
import { KvGrid } from '@/components/KvGrid';
import { StateView } from '@/components/StateView';
import { CAP } from '@/lib/capabilities';
import { fill, useI18n } from '@/lib/i18n';
import { useCompleteResourceList } from '@/lib/queries';
import { InstallForm } from './InstallForm';
import { readRequirements } from './manifest';
import { PublishForm, ReleaseForm } from './PublishForm';
import { Actions, StatusChip, useWord, type ListingRow, type VersionRow } from './shared';

type Mode = { kind: 'details' | 'install' | 'newVersion' } | { kind: 'release'; version: VersionRow };

export function ListingPanel({
  listing,
  startInstall,
  onInstalled,
}: {
  listing: ListingRow;
  /** Open on this version's install form. */
  startInstall?: string | null;
  onInstalled: (installId: string) => void;
}) {
  const { t, fmtDateTime, fmtNumber, fmtList } = useI18n();
  const word = useWord();
  const [mode, setMode] = useState<Mode>({ kind: startInstall ? 'install' : 'details' });
  const query = useCompleteResourceList<VersionRow>('automation_asset_listing_versions', {
    filter: { listing_id: listing.id },
  });
  const versions = [...(query.data?.rows ?? [])].sort((a, b) => b.listing_version_no - a.listing_version_no);
  const approved = versions.filter((row) => row.publication_status === 'approved');
  const current =
    approved.find((row) => row.id === startInstall) ??
    approved.find((row) => row.id === listing.latest_listing_version_id) ??
    approved[0];
  const shown = current ?? versions[0];
  const needs = readRequirements(shown?.manifest);
  const back = () => setMode({ kind: 'details' });

  if (query.isLoading) return <StateView kind="loading" />;
  if (query.isError) return <StateView kind="error" onRetry={() => void query.refetch()} />;
  if (mode.kind === 'install' && current)
    return <InstallForm version={current} onDone={onInstalled} onCancel={back} />;
  if (mode.kind === 'newVersion')
    return <PublishForm listing={listing} latest={versions[0]} onDone={back} onCancel={back} />;
  if (mode.kind === 'release') return <ReleaseForm version={mode.version} onDone={back} onCancel={back} />;

  const guide = String(shown?.docs?.summary ?? '').trim();
  return (
    <>
      {listing.summary ? <p>{listing.summary}</p> : null}
      <KvGrid
        rows={[
          {
            key: 'status',
            label: t('automationMarketplace.columns.status'),
            value: <StatusChip value={listing.publication_status} />,
          },
          {
            key: 'kind',
            label: t('automationMarketplace.columns.kind'),
            value: word('kind', listing.asset_kind),
          },
          {
            key: 'audience',
            label: t('automationMarketplace.columns.audience'),
            value: word('visibility', listing.visibility),
          },
          {
            key: 'values',
            label: t('automationMarketplace.listing.values'),
            value: needs.values.length ? (
              <bdi dir="ltr">{fmtList(needs.values.map(({ key }) => key))}</bdi>
            ) : (
              t('automationMarketplace.none')
            ),
          },
          {
            key: 'connections',
            label: t('automationMarketplace.listing.connections'),
            value: needs.connections.length ? (
              <bdi dir="ltr">{fmtList(needs.connections.map(({ key }) => key))}</bdi>
            ) : (
              t('automationMarketplace.none')
            ),
          },
          ...(guide ? [{ key: 'guide', label: t('automationMarketplace.publish.guide'), value: guide }] : []),
        ]}
      />
      <Actions>
        <Button
          label={t('automationMarketplace.install.open')}
          iconName="download"
          kind="primary"
          capability={CAP.AUTOMATION_MARKETPLACE_INSTALL}
          disabled={!current}
          title={current ? undefined : t('automationMarketplace.listing.nothingApproved')}
          onClick={() => setMode({ kind: 'install' })}
        />
        <Button
          label={t('automationMarketplace.listing.newVersion')}
          iconName="plus"
          capability={CAP.AUTOMATION_MARKETPLACE_PUBLISH}
          onClick={() => setMode({ kind: 'newVersion' })}
        />
      </Actions>
      <h3>{t('automationMarketplace.listing.versions')}</h3>
      <ul style={{ listStyle: 'none', padding: 0, margin: 0 }}>
        {versions.map((version) => {
          const number = fill(t('automationMarketplace.version'), {
            number: fmtNumber(version.listing_version_no),
          });
          return (
            <li
              key={version.id}
              style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', paddingBlock: 6 }}
            >
              <strong>{number}</strong>
              <StatusChip value={version.publication_status} />
              {version.created_at ? (
                <span className="field__hint">{fmtDateTime(version.created_at)}</span>
              ) : null}
              {['draft', 'rejected'].includes(version.publication_status) ? (
                <Button
                  label={t('automationMarketplace.publish.submit')}
                  size="sm"
                  ariaLabel={fill(t('automationMarketplace.listing.publishVersion'), { version: number })}
                  capability={CAP.AUTOMATION_MARKETPLACE_PUBLISH}
                  onClick={() => setMode({ kind: 'release', version })}
                />
              ) : null}
            </li>
          );
        })}
      </ul>
    </>
  );
}
