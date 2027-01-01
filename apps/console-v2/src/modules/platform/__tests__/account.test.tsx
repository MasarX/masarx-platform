// account.test.tsx: data download, support visits and closing the account.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/render';
import { findUntranslated } from '@/test/helpers/untranslated';
import { CAP } from '@/lib/capabilities';
import * as source from '@/lib/data-source';
import * as tenants from '@/lib/data-source/tenants';
import * as files from '@/modules/platform/account-export';
import { AccountModule } from '@/modules/platform/account';

const admin = {
  capabilities: [CAP.ORGANIZATIONS_READ, CAP.ORGANIZATIONS_WRITE],
  user: { access_scope_type: 'tenant' as const, access_scope_id: null, organization_id: 'org_rashed' },
};

describe('AccountModule', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    tenants.resetTenantSeed();
    URL.createObjectURL = vi.fn(() => 'blob:test');
    URL.revokeObjectURL = vi.fn();
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  });

  it('refuses platform staff who are not inside an organization', async () => {
    renderWithProviders(<AccountModule />, {
      identity: { ...admin, user: { access_scope_type: 'platform', access_scope_id: null } },
    });
    expect(await screen.findByText('This page is for members of an organization.')).toBeInTheDocument();
  });

  it('shows no download or close buttons to a person who can only read', async () => {
    renderWithProviders(<AccountModule />, {
      identity: { ...admin, capabilities: [CAP.ORGANIZATIONS_READ] },
    });
    expect(await screen.findByText(/Ask an administrator/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Download|Close account/ })).toBeNull();
  });

  it('reads every page of a dataset', async () => {
    const page = vi
      .spyOn(tenants, 'tenant_export_page_v1')
      .mockResolvedValueOnce({ rows: [{ id: 'a' }], next: 'a' })
      .mockResolvedValueOnce({ rows: [{ id: 'b' }], next: null });
    const rows = await files.readDataset('users', new AbortController().signal, () => {});
    expect(rows).toEqual([{ id: 'a' }, { id: 'b' }]);
    expect(page.mock.calls.map((call) => call[1])).toEqual([null, 'a']);
  });

  it('passes the full shipment key back unchanged when two clients share a UUID', async () => {
    const first = { id: 'shared', client_id: 'a' };
    const second = { id: 'shared', client_id: 'b' };
    const next = JSON.stringify(first);
    const rpc = vi
      .spyOn(source, 'liveRpc')
      .mockResolvedValueOnce({ data: { rows: [first], next } })
      .mockResolvedValueOnce({ data: { rows: [second], next: null } });
    const rows = await files.readDataset('shipments', new AbortController().signal, () => {});
    expect(rows).toEqual([first, second]);
    expect(rpc).toHaveBeenLastCalledWith('tenant_export_page_v2', {
      p_dataset: 'shipments',
      p_after: next,
      p_limit: files.EXPORT_PAGE_SIZE,
    });
  });

  it('writes CSV that covers every column and cannot run as a formula', () => {
    expect(
      files.rowsToCsv([
        { name: '=1+1', n: -4 },
        { name: 'a,"b"', extra: { k: 1 } },
      ]),
    ).toBe(['name,n,extra', "'=1+1,-4,", '"a,""b""",,"{""k"":1}"'].join('\r\n'));
  });

  it('downloads everything as one file', async () => {
    renderWithProviders(<AccountModule />, { identity: admin });
    await userEvent.click(await screen.findByRole('button', { name: 'Download all' }));
    await waitFor(() => expect(URL.createObjectURL).toHaveBeenCalledTimes(1));
    const blob = vi.mocked(URL.createObjectURL).mock.calls[0]?.[0] as Blob;
    expect(blob.type).toContain('application/json');
  });

  it('saves no file when a page fails, and says which data failed', async () => {
    vi.spyOn(tenants, 'tenant_export_page_v1').mockRejectedValue(new Error('timeout'));
    renderWithProviders(<AccountModule />, { identity: admin });
    await userEvent.click(await screen.findByRole('button', { name: 'Download Users as CSV' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Users could not be downloaded');
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  it('stops when cancelled', async () => {
    let release: (value: tenants.ExportPage) => void = () => {};
    vi.spyOn(tenants, 'tenant_export_page_v1').mockReturnValue(new Promise((resolve) => (release = resolve)));
    renderWithProviders(<AccountModule />, { identity: admin });
    await userEvent.click(await screen.findByRole('button', { name: 'Download Users as CSV' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    release({ rows: [], next: null });
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull());
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  it('schedules closing with a typed name, then lets the person keep the account', async () => {
    const user = userEvent.setup();
    renderWithProviders(<AccountModule />, { identity: admin });
    await user.click(await screen.findByRole('button', { name: 'Close account' }));
    const form = await screen.findByTestId('tenant-form-schedule_closure');
    await user.type(within(form).getByLabelText('Reason'), 'Moving');
    expect(within(form).getByRole('button', { name: 'Close account' })).toBeDisabled();
    await user.type(within(form).getByLabelText('Type Rashed Logistics to confirm'), 'Rashed Logistics');
    await user.click(within(form).getByRole('button', { name: 'Close account' }));
    expect(await screen.findByText(/This account closes on/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Keep my account' }));
    const keep = await screen.findByTestId('tenant-form-cancel_closure');
    await user.type(within(keep).getByLabelText('Reason'), 'Staying');
    await user.click(within(keep).getByRole('button', { name: 'Keep my account' }));
    expect(await screen.findByRole('button', { name: 'Close account' })).toBeInTheDocument();
  });

  it('is in Arabic', async () => {
    renderWithProviders(<AccountModule />, { locale: 'ar', identity: admin });
    expect(await screen.findByRole('button', { name: 'تنزيل الكل' })).toBeInTheDocument();
    expect(findUntranslated(screen.getByTestId('account-page'), ['CSV'])).toEqual([]);
  });
});
