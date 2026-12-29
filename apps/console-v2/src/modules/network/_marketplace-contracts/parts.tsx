// Small pieces the contract room, settlements and dispute workspace share.
import type { ReactNode } from 'react';
import { Chip } from '@/components/Chip';
import { StateView } from '@/components/StateView';
import { CAP } from '@/lib/capabilities';
import { fill, useI18n } from '@/lib/i18n';
import { useIdentity } from '@/lib/identity';
import { useResolveSettings } from '@/lib/queries';
import { MarketplaceRefusal, type Json } from '@/lib/marketplace-contracts-queries';
import { DATE_ONLY } from '../_network-labels';
import { PAYMENT_TONES, record, text, type PaymentState } from './model';

export const contractHref = (id: string) =>
  `/network/marketplace?tab=contracts&focus=${encodeURIComponent(id)}`;
export const settlementHref = (workPackageId: string) =>
  `/network/marketplace?tab=settlements&focus=${encodeURIComponent(workPackageId)}`;
export const disputeHref = (id: string) => `/finance/disputes?focus=${encodeURIComponent(id)}`;

export function useMarketplaceTenantCurrency(): string {
  const { scope, currentTenantId, isPlatformUser } = useIdentity();
  const tenantId = scope.tenant?.id ?? currentTenantId() ?? null;
  const resolution = useResolveSettings(
    'tenant_currency',
    tenantId ? { tenant: { id: tenantId, rank: 2 }, organization_id: tenantId } : undefined,
    { enabled: !isPlatformUser() && Boolean(tenantId) },
  );
  const value = resolution.data?.value;
  const code =
    value && typeof value === 'object' && !Array.isArray(value)
      ? (value as { iso_code?: unknown }).iso_code
      : null;
  return typeof code === 'string' && /^[A-Z]{3}$/i.test(code.trim()) ? code.trim().toUpperCase() : '';
}

/** The refusal the server gave, in words; anything else is an unconfirmed save. */
export function useRefusalText() {
  const { t } = useI18n();
  return (error: unknown): string =>
    error instanceof MarketplaceRefusal
      ? t(`marketplaceContracts.errors.${error.code}`, '') || t('marketplaceContracts.errors.unknown')
      : t('marketplaceContracts.errors.save');
}

export function LoadState({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  const { t } = useI18n();
  const refusalText = useRefusalText();
  if (!error) return <StateView kind="loading" />;
  if (error instanceof MarketplaceRefusal) {
    return error.code === 'not_allowed' ? (
      <StateView kind="denied" capability={CAP.MARKETPLACE_CONTRACTS_READ} />
    ) : (
      <StateView kind="empty" title={refusalText(error)} hint="" />
    );
  }
  return <StateView kind="error" hint={t('marketplaceContracts.loadError')} onRetry={onRetry} />;
}

export function PaymentChip({ state }: { state: PaymentState }) {
  const { t } = useI18n();
  return <Chip label={t(`marketplaceContracts.payment.${state}`)} kind={PAYMENT_TONES[state]} size="xs" />;
}

export function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section>
      <h4 className="section-eyebrow" style={{ margin: '16px 0 8px' }}>
        {title}
      </h4>
      {children}
    </section>
  );
}

/** One card-like row: words on the start side, status and actions on the end side. */
export function Row({ children, end }: { children: ReactNode; end?: ReactNode }) {
  return (
    <div
      className="card"
      style={{
        display: 'flex',
        flexWrap: 'wrap',
        gap: 8,
        alignItems: 'center',
        justifyContent: 'space-between',
        marginBottom: 6,
      }}
    >
      <div style={{ minWidth: 0, flex: '1 1 180px' }}>{children}</div>
      {end ? (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>{end}</div>
      ) : null}
    </div>
  );
}

export const Hint = ({ children }: { children: ReactNode }) => (
  <p className="state__hint" style={{ margin: 0, textAlign: 'start' }}>
    {children}
  </p>
);

/** Names of the contract, its work and its two companies, and which side the reader is on. */
export function useContractNames(room: Json) {
  const { t, fmtDateTime } = useI18n();
  const { scope, currentTenantId, isPlatformUser } = useIdentity();
  const contract = record(room.contract);
  const names = record(room.organization_names);
  const ownOrgId = scope.tenant?.id ?? currentTenantId();
  const created = text(contract.created_at);
  const company = (id: unknown, fallback: string) => text(names[text(id)]) || fallback;

  const title =
    text(record(contract.metadata).contract_no) ||
    text(record(room.request).title) ||
    (created
      ? fill(t('marketplaceContracts.untitled'), { date: fmtDateTime(created, DATE_ONLY) })
      : t('marketplaceContracts.contract'));
  const isParty =
    Boolean(ownOrgId) &&
    [contract.requester_organization_id, contract.supplier_organization_id].includes(ownOrgId);
  const platform = isPlatformUser();
  return {
    title,
    workName: (work: Json) => text(record(work.summary).title) || title,
    customer: company(contract.requester_organization_id, t('marketplaceContracts.customer')),
    partner: company(contract.supplier_organization_id, t('marketplaceContracts.partner')),
    ownOrgId,
    isParty,
    /** Platform staff looking at two other companies see the lines of both. */
    seesBoth: platform && !isParty,
    /** The money goes back from the partner; platform staff may do it after deciding a dispute. */
    mayReverse: platform || (Boolean(ownOrgId) && contract.supplier_organization_id === ownOrgId),
  };
}

export type ContractNames = ReturnType<typeof useContractNames>;
