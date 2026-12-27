import { beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/render';
import { findUntranslated } from '@/test/helpers/untranslated';
import ar from '@/lib/seed-raw/i18n/areas/ar/marketplace-contracts';
import * as adapter from '@/lib/data-source/marketplace-contracts';
import { DisputesModule } from '@/modules/finance/disputes';
import { ContractRoom } from '../_marketplace-contracts/contract-room';
import { SettlementDetail } from '../_marketplace-contracts/settlement-detail';
import { DisputeWorkspace } from '../_marketplace-contracts/dispute-workspace';
import { MarketplaceModule } from '../marketplace';

const read = [
  'marketplace.read',
  'marketplace_contracts.read',
  'marketplace_work_packages.read',
  'marketplace_disputes.read',
  'disputes.read',
];
const capabilities = [...read, 'marketplace_contracts.write'];
/** A company account, not our own staff. */
const tenantUser = { access_scope_type: 'tenant' } as never;
/** Signed in as the company that is paid under this contract. */
async function asPartner(contractId: string) {
  const { contract } = (await adapter.marketplace_contract_room_v1(contractId)) as {
    contract: { supplier_organization_id: string };
  };
  const id = contract.supplier_organization_id;
  return { capabilities, user: tenantUser, scope: { tenant: { id, label: 'Partner' } } as never };
}

describe('marketplace contract room', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    window.history.pushState(null, '', '/network/marketplace');
  });

  it('shows terms, milestones, work, disputes and settlements of one contract', async () => {
    renderWithProviders(<ContractRoom contractId="mctr_704" />, { capabilities });
    for (const title of ['Terms', 'Milestones', 'Work and payment', 'Disputes', 'Settlements']) {
      expect(await screen.findByRole('heading', { name: title })).toBeInTheDocument();
    }
    expect(screen.getByText('To pay for finished work')).toBeInTheDocument();
    expect(screen.queryByText('To receive for finished work')).not.toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/mctr_|mwp_|org_/);
  });

  it('blocks payment while a dispute is open', async () => {
    renderWithProviders(<ContractRoom contractId="mctr_701" />, { capabilities });
    expect(await screen.findByText('An open dispute blocks this payment.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Settle payment' })).not.toBeInTheDocument();
  });

  it('says when a contract cannot be found and when access is missing', async () => {
    const missing = renderWithProviders(<ContractRoom contractId="nope" />, { capabilities });
    expect(await screen.findByText(/could not find this contract/)).toBeInTheDocument();
    missing.unmount();
    renderWithProviders(<ContractRoom contractId="mctr_704" />, { capabilities: ['marketplace.read'] });
    expect(screen.getByText(/marketplace contracts read permission/i)).toBeInTheDocument();
  });

  it('keeps settle locked for people who may only read, and for other companies', async () => {
    const reader = renderWithProviders(<SettlementDetail contractId="mctr_703" workPackageId="mwp_603" />, {
      capabilities: read,
    });
    await screen.findByText('Ready to settle');
    expect(screen.getByText(/marketplace contracts write permission/i)).toBeInTheDocument();
    reader.unmount();
    renderWithProviders(<SettlementDetail contractId="mctr_703" workPackageId="mwp_603" />, {
      identity: { capabilities, scope: { tenant: { id: 'org_other', label: 'Other' } } as never },
    });
    expect(await screen.findByRole('button', { name: 'Settle payment' })).toBeDisabled();
    expect(screen.getByText(/Only the customer or the partner/)).toBeInTheDocument();
  });

  it('keeps the window open with the reason when the server refuses', async () => {
    const user = userEvent.setup();
    const finalize = vi
      .spyOn(adapter, 'marketplace_settlement_finalize_v1')
      .mockRejectedValue(new adapter.MarketplaceRefusal('settlement_amount_missing'));
    renderWithProviders(<SettlementDetail contractId="mctr_703" workPackageId="mwp_603" />, { capabilities });
    await user.click(await screen.findByRole('button', { name: 'Settle payment' }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Settle payment' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('The contract has no price');
    expect(finalize.mock.calls[0]?.[0]).toEqual({ contract_id: 'mctr_703', work_package_id: 'mwp_603' });
  });

  it('gives the customer no way to take a payment back alone', async () => {
    renderWithProviders(<SettlementDetail contractId="mctr_704" workPackageId="mwp_604" />, {
      identity: { capabilities, user: tenantUser },
    });
    expect(await screen.findByText(/can give this payment back/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Reverse' })).not.toBeInTheDocument();
  });

  it('settles, then the partner reverses only with a reason, and nobody settles again', async () => {
    const user = userEvent.setup();
    renderWithProviders(<SettlementDetail contractId="mctr_703" workPackageId="mwp_603" />, {
      identity: await asPartner('mctr_703'),
    });
    await user.click(await screen.findByRole('button', { name: 'Settle payment' }));
    await user.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: 'Settle payment' }),
    );
    await user.click(await screen.findByRole('button', { name: 'Reverse' }));
    const dialog = await screen.findByRole('dialog');
    const submit = within(dialog).getByRole('button', { name: 'Reverse payment' });
    expect(submit).toBeDisabled();
    await user.type(within(dialog).getByRole('textbox', { name: 'Reason' }), 'Billed twice');
    await user.click(submit);
    expect(await screen.findByText(/cannot be settled again/)).toBeInTheDocument();
    expect(await screen.findByText('Reversed, not received')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Settle|Reverse/ })).not.toBeInTheDocument();
  });

  it('lists settlements, filters by view and opens the one in the address', async () => {
    window.history.pushState(null, '', '/network/marketplace?tab=settlements&focus=mwp_604');
    const user = userEvent.setup();
    renderWithProviders(<MarketplaceModule />, { identity: { capabilities, user: tenantUser } });
    // The page's parts load when it opens, which takes a while on a busy machine.
    const drawer = await screen.findByRole('dialog', {}, { timeout: 5_000 });
    expect(await within(drawer).findByText(/can give this payment back/)).toBeInTheDocument();
    await user.keyboard('{Escape}');
    await user.click(await screen.findByRole('tab', { name: /^Settled/ }));
    const table = await screen.findByRole('table');
    await waitFor(() => expect(within(table).getAllByText('Settled').length).toBeGreaterThan(0));
    expect(within(table).queryByText('Reversed')).not.toBeInTheDocument();
    expect(await within(table).findByText(/7,560/)).toBeInTheDocument();
  });

  it('opens a contract that is not among the listed ones by its address', async () => {
    window.history.pushState(null, '', '/network/marketplace?tab=contracts&focus=older');
    const room = vi.spyOn(adapter, 'marketplace_contract_room_v1');
    renderWithProviders(<MarketplaceModule />, { capabilities });
    expect(await screen.findByText(/could not find this contract/)).toBeInTheDocument();
    expect(room).toHaveBeenCalledWith('older');
  });

  it('shows the contract behind a dispute opened by its address', async () => {
    window.history.pushState(null, '', '/finance/disputes?focus=dsp_881');
    renderWithProviders(<DisputesModule />, { capabilities });
    const drawer = await screen.findByRole('dialog');
    expect(await within(drawer).findByText('CTR-2026-Q2-AMX-001')).toBeInTheDocument();
    expect(within(drawer).getByText(/waits until the dispute is closed/)).toBeInTheDocument();
    expect(within(drawer).getByRole('button', { name: 'Open contract' })).toBeInTheDocument();
  });

  it('reads in Arabic', async () => {
    renderWithProviders(
      <>
        <ContractRoom contractId="mctr_705" />
        <SettlementDetail contractId="mctr_704" workPackageId="mwp_604" />
        <DisputeWorkspace disputeId="dsp_881" />
      </>,
      { identity: { capabilities, user: tenantUser }, locale: 'ar' },
    );
    expect(await screen.findByText(ar.marketplaceContracts.milestones.title)).toBeInTheDocument();
    expect(await screen.findByText(ar.marketplaceContracts.workspace.title)).toBeInTheDocument();
    expect(await screen.findByText(/وحده إعادة هذه الدفعة/)).toBeInTheDocument();
    // The partner's own name is data.
    expect(findUntranslated(document.body, ['EXAMPLEFLEET Express'])).toEqual([]);
  });
});
