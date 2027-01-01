// organization-settings.tsx: one place for everything an organization sets for itself.
// Values live in the shared settings store; an organization either follows the platform
// default or has its own value. People, roles and integrations keep their full screens;
// this page sums them up and links there.
import { useState, type ReactNode } from 'react';
import { Chip, type ChipKind } from '@/components/Chip';
import { Icon } from '@/components/Icon';
import { PageHeader } from '@/components/PageHeader';
import { StateView } from '@/components/StateView';
import { lookupRow } from '@/lib/api';
import { CAP } from '@/lib/capabilities';
import { catalogLabel } from '@/lib/decision-labels';
import { useI18n } from '@/lib/i18n';
import { scopeT } from '@/lib/i18n-catalog';
import { useCapability, useIdentity } from '@/lib/identity';
import { useResourceList } from '@/lib/queries';
import { useOrganizationSettings } from './_organization-settings-queries';
import { readUrlParam, useUrlSource } from '@/lib/url-params';
import { useConsoleNavigator } from '@/lib/useConsoleNavigator';
import { OrganizationProfileForm } from './organization-profile-form';
import { OrganizationSettingCard } from './organization-setting-card';
import { roleLabel } from './role-labels';
import { ToolTabPanel, ToolTabs } from './tool-tabs';

const PATH = '/platform/organization-settings';
const SECTIONS = [
  'profile',
  'regional',
  'members',
  'roles',
  'sign_in',
  'integrations',
  'notifications',
] as const;
type Section = (typeof SECTIONS)[number];

const SETTINGS: Partial<Record<Section, string[]>> = {
  profile: ['organization_business_profile'],
  regional: ['tenant_currency', 'tenant_default_timezone', 'tenant_phone_country_code'],
  sign_in: ['organization_sign_in_policy'],
  notifications: [
    'shipment_created_notification_policy',
    'communication_policy',
    'comms_scheduling_policy',
    'alert_dispatch_policy',
  ],
};
const PREVIEW_ROWS = 10;

function SettingCards({ categories, organizationId }: { categories: string[]; organizationId: string }) {
  const { t } = useI18n();
  const query = useOrganizationSettings(categories);
  const [editing, setEditing] = useState<string | null>(null);
  if (query.isPending) return <StateView kind="loading" />;
  if (query.isError) return <StateView kind="error" onRetry={() => void query.refetch()} />;
  const rows = categories.flatMap((category) => query.data.find((row) => row.category === category) ?? []);
  if (rows.length === 0)
    return <StateView kind="empty" hint={t('platformOrganizationSettings.noSettings')} />;
  return rows.map((row) => (
    <OrganizationSettingCard
      key={row.category}
      row={row}
      organizationId={organizationId}
      editing={editing === row.category}
      onEdit={setEditing}
    />
  ));
}

function OpenLink({ href, label }: { href: string; label: string }) {
  return (
    <a className="btn btn--sm" href={href}>
      <span>{label}</span>
    </a>
  );
}

/** A count and the first rows of a list that has its own screen. */
function ListSummary<Row extends Record<string, unknown>>({
  title,
  resource,
  filter,
  capability,
  href,
  open,
  empty,
  renderRow,
}: {
  title: string;
  resource: string;
  filter?: Record<string, unknown>;
  capability: string;
  href: string;
  open: string;
  empty: string;
  renderRow: (row: Row) => { name: ReactNode; note?: ReactNode; status?: ReactNode };
}) {
  const { t, fmtNumber } = useI18n();
  const allowed = useCapability(capability);
  const query = useResourceList<Row>(resource, { filter, page_size: PREVIEW_ROWS }, { enabled: allowed });
  if (!allowed) return <StateView kind="denied" title={title} capability={capability} />;
  const rows = query.data?.rows.slice(0, PREVIEW_ROWS) ?? [];
  const total = Math.max(query.data?.total ?? 0, rows.length);
  return (
    <section className="card" aria-label={title}>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, marginBlockEnd: 10 }}>
        <h2 style={{ margin: 0, fontSize: 14 }}>{title}</h2>
        {query.data ? <Chip size="xs" label={fmtNumber(total)} /> : null}
        <span style={{ flex: 1 }} />
        <OpenLink href={href} label={open} />
      </div>
      {query.isPending ? (
        <StateView kind="loading" />
      ) : query.isError ? (
        <StateView kind="error" onRetry={() => void query.refetch()} />
      ) : rows.length === 0 ? (
        <p className="field__hint" style={{ margin: 0 }}>
          {empty}
        </p>
      ) : (
        <ul style={{ listStyle: 'none', margin: 0, padding: 0 }}>
          {rows.map((row, index) => {
            const { name, note, status } = renderRow(row);
            return (
              <li
                key={String(row.id ?? index)}
                style={{
                  display: 'flex',
                  flexWrap: 'wrap',
                  alignItems: 'center',
                  gap: 8,
                  paddingBlock: 6,
                  borderBlockStart: index ? '1px solid var(--line)' : undefined,
                }}
              >
                <span style={{ flex: 1, minInlineSize: 0, overflowWrap: 'anywhere' }}>
                  <bdi>{name}</bdi>
                  {note ? (
                    <span className="field__hint" style={{ display: 'block' }}>
                      {note}
                    </span>
                  ) : null}
                </span>
                {status}
              </li>
            );
          })}
        </ul>
      )}
      {total > rows.length && rows.length > 0 ? (
        <p className="field__hint" style={{ marginBlockEnd: 0 }}>
          {t('platformOrganizationSettings.moreInList')}
        </p>
      ) : null}
    </section>
  );
}

function SectionBody({ section, organizationId }: { section: Section; organizationId: string }) {
  const { t: translate, locale, fmtDateTime } = useI18n();
  const t = scopeT(translate, 'platformOrganizationSettings');
  const filter = { organization_id: organizationId };
  const settings = SETTINGS[section];
  const cards = settings ? <SettingCards categories={settings} organizationId={organizationId} /> : null;
  const activeChip = (active: boolean) => (
    <Chip size="xs" kind={active ? 'good' : 'neutral'} label={t(active ? 'on' : 'off')} />
  );
  const identityLabel = (group: 'methods' | 'protocols' | 'statuses', value: unknown) => {
    const key = String(value ?? '').toLowerCase();
    return key ? t(`identity.${group}.${key}`) : '';
  };

  switch (section) {
    case 'profile':
      return (
        <>
          <section className="card" aria-label={t('brand')}>
            <h2 style={{ margin: '0 0 10px', fontSize: 14 }}>{t('brand')}</h2>
            <div style={{ maxInlineSize: 480 }}>
              <OrganizationProfileForm organizationId={organizationId} />
            </div>
          </section>
          {cards}
        </>
      );
    case 'members':
      return (
        <ListSummary
          title={t('sections.members')}
          resource="users"
          filter={filter}
          capability={CAP.USERS_READ}
          href="/platform/users"
          open={t('openMembers')}
          empty={t('noMembers')}
          renderRow={(row) => ({
            name: String(row.full_name || row.email || ''),
            note: (
              <>
                {roleLabel({ key: String(row.user_type ?? '') }, translate, locale)}
                {row.last_login_at ? ` · ${fmtDateTime(String(row.last_login_at))}` : ''}
              </>
            ),
            status: (
              <Chip
                size="xs"
                kind={
                  (lookupRow('user_status', String(row.status ?? ''))?.tone as ChipKind | undefined) ??
                  'neutral'
                }
                label={
                  catalogLabel(translate, 'platformUsers.status', row.status) ?? String(row.status ?? '')
                }
              />
            ),
          })}
        />
      );
    case 'roles':
      return (
        <ListSummary
          title={t('sections.roles')}
          resource="rbac_roles"
          filter={filter}
          capability={CAP.ACCESS_POLICY_READ}
          href="/platform/access"
          open={t('openRoles')}
          empty={t('noRoles')}
          renderRow={(row) => ({
            name: roleLabel({ key: String(row.key ?? ''), name: String(row.name ?? '') }, translate, locale),
            status: activeChip(row.is_active !== false),
          })}
        />
      );
    case 'sign_in':
      return (
        <>
          {cards}
          <ListSummary
            title={t('verifiedDomains')}
            resource="verified_domains"
            filter={filter}
            capability={CAP.SETTINGS_READ}
            href="/platform/organization-settings?section=sign_in"
            open={t('openIdentity')}
            empty={t('noVerifiedDomains')}
            renderRow={(row) => ({
              name: String(row.domain ?? ''),
              note: identityLabel('methods', row.verification_method),
              status: (
                <Chip
                  size="xs"
                  kind={row.status === 'verified' ? 'good' : 'neutral'}
                  label={identityLabel('statuses', row.status)}
                />
              ),
            })}
          />
          <ListSummary
            title={t('ssoConnections')}
            resource="enterprise_identity_connections"
            filter={filter}
            capability={CAP.SETTINGS_READ}
            href="/platform/organization-settings?section=sign_in"
            open={t('openIdentity')}
            empty={t('noSsoConnections')}
            renderRow={(row) => ({
              name: String(row.display_name ?? ''),
              note: identityLabel('protocols', row.protocol),
              status: (
                <Chip
                  size="xs"
                  kind={row.enabled === true ? 'good' : 'neutral'}
                  label={identityLabel('statuses', row.status)}
                />
              ),
            })}
          />
        </>
      );
    case 'integrations':
      return (
        <>
          <ListSummary
            title={t('connections')}
            resource="integration_credential_directory"
            filter={filter}
            capability={CAP.INTEGRATIONS_READ}
            href="/integrations/credentials"
            open={t('openConnections')}
            empty={t('noConnections')}
            renderRow={(row) => ({
              name: String(row.provider_label ?? row.label ?? ''),
              status: activeChip(row.is_active === true),
            })}
          />
          <ListSummary
            title={t('tokens')}
            resource="webhook_sources"
            filter={filter}
            capability={CAP.WEBHOOKS_READ}
            href="/integrations/sources"
            open={t('openTokens')}
            empty={t('noTokens')}
            renderRow={(row) => ({
              name: String(row.name ?? row.source_identifier ?? ''),
              status: activeChip(row.enabled !== false),
            })}
          />
        </>
      );
    default:
      return cards;
  }
}

export function OrganizationSettingsModule() {
  const { t: translate } = useI18n();
  const t = scopeT(translate, 'platformOrganizationSettings');
  const canRead = useCapability(CAP.SETTINGS_READ);
  const navigate = useConsoleNavigator();
  const { user } = useIdentity();
  const organizationId = user.organization_id ?? '';
  const requested = readUrlParam('section', useUrlSource());
  const section = SECTIONS.find((id) => id === requested) ?? 'profile';

  if (!canRead) {
    return (
      <div className="page">
        <PageHeader eyebrow={t('eyebrow')} titleAccent={t('title')} />
        <StateView kind="denied" capability={CAP.SETTINGS_READ} />
      </div>
    );
  }

  return (
    <div className="page">
      <PageHeader
        eyebrow={t('eyebrow')}
        titleAccent={t('title')}
        actions={[
          <a key="all" className="btn btn--ghost" href="/platform/config">
            <Icon name="settings" size={12} />
            <span>{t('allSettings')}</span>
          </a>,
        ]}
      />
      <ToolTabs
        name="organization-settings"
        ariaLabel={t('title')}
        tabs={SECTIONS.map((id) => ({ id, label: t(`sections.${id}`) }))}
        active={section}
        onChange={(id) => navigate(`${PATH}?section=${id}`)}
      />
      <ToolTabPanel name="organization-settings" active={section}>
        <div
          key={section}
          style={{
            overflow: 'auto',
            padding: 16,
            display: 'grid',
            gap: 14,
            alignContent: 'start',
            maxInlineSize: 880,
          }}
        >
          <SectionBody section={section} organizationId={organizationId} />
        </div>
      </ToolTabPanel>
    </div>
  );
}
