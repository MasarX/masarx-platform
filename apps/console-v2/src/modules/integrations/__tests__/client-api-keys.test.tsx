// client-api-keys.test.tsx: the keys clients made, as staff see and stop them.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/render';
import { findUntranslated } from '@/test/helpers/untranslated';
import * as data from '@/lib/data-source';
import * as source from '@/lib/data-source/client-api-keys';
import { ClientApiKeys } from '@/modules/integrations/ClientApiKeys';

const READ = ['api_gateway.read'];
const WRITE = [...READ, 'api_gateway.write'];
const KEY: source.ClientApiKey = {
  id: 'k-1',
  name: 'SHOP-1',
  prefix: 'mxk_00000000',
  rights: ['shipments.read'],
  client_id: 'c-1',
  client_name: 'CLIENT-1',
  sender_name: null,
  owner_name: 'OWNER-1',
  created_at: '2026-12-01T08:00:00Z',
  last_used_at: null,
  expires_at: null,
  stopped_at: null,
  replaced: false,
  rate_limit_per_hour: 1000,
  problem: null,
};
let list: source.ClientApiKeyList;

beforeEach(() => {
  list = { enabled: false, own_setting: false, clients_with_own_setting: 2, total: 1, items: [KEY] };
  vi.spyOn(source, 'listClientApiKeys').mockImplementation(async () => list);
});
afterEach(() => vi.restoreAllMocks());

describe('client API keys', () => {
  it('stops a key after a second press and sends the reason', async () => {
    const stop = vi.spyOn(source, 'stopClientApiKey').mockResolvedValue();
    const user = userEvent.setup();
    renderWithProviders(<ClientApiKeys />, { capabilities: WRITE });
    await user.click(await screen.findByText('SHOP-1'));
    const details = within(await screen.findByTestId('client-api-key'));
    expect(details.getByText('Read shipment status')).toBeInTheDocument();
    expect(details.queryByText('Usage history')).toBeNull();
    await user.click(details.getByRole('button', { name: 'Stop key' }));
    expect(stop).not.toHaveBeenCalled();
    await user.type(details.getByLabelText('Reason (optional)'), ' Leaked ');
    await user.click(details.getByRole('button', { name: 'Stop key' }));
    await waitFor(() => expect(stop).toHaveBeenCalledWith('k-1', 'Leaked'));
    await waitFor(() => expect(vi.mocked(source.listClientApiKeys).mock.calls.length).toBeGreaterThan(1));
  });

  it('shows registry labels, limits and scoped usage to read-only staff on demand', async () => {
    const user = userEvent.setup();
    list.scopes = [{ key: 'returns.read', label_en: 'Read returns', label_ar: 'قراءة المرتجعات' }];
    list.items = [
      {
        ...KEY,
        rights: ['returns.read', 'unknown.scope'],
        allowed_cidrs: ['192.0.2.0/24'],
        allowlist_count: 1,
        quota_per_hour: 42,
        quota_per_day: null,
        quota_projection: { hour_used: 0, projected_hourly: 9 },
        problem: 'quota_day',
      },
    ];
    const rpc = vi.spyOn(data, 'liveRpc').mockResolvedValue({
      data: {
        key_id: KEY.id,
        items: [
          {
            key_id: KEY.id,
            organization_id: 'org-1',
            bucket_start: '2026-12-01T09:00:00Z',
            scope_key: 'returns.read',
            request_count: 67,
            allowed_count: 61,
            denied_count: 6,
          },
        ],
      },
    });
    const view = renderWithProviders(<ClientApiKeys clientId="c-1" />, {
      identity: { capabilities: READ, user: { id: 'staff-1', organization_id: 'org-1' }, scope: {} },
    });
    await user.click(await screen.findByText('SHOP-1'));
    const panel = within(await screen.findByTestId('client-api-key'));
    expect(panel.getByText('Read returns, unknown.scope')).toBeVisible();
    expect(panel.getByText('This key reached its daily quota.')).toBeVisible();
    expect(panel.getByText('No key quota')).toBeVisible();
    expect(panel.getByText('42')).toBeVisible();
    expect(panel.getByText('0')).toBeVisible();
    expect(panel.getByRole('button', { name: /Stop key/ })).toBeDisabled();
    await user.click(panel.getByText('View IP ranges'));
    expect(panel.getByText('192.0.2.0/24')).toBeVisible();
    expect(rpc).not.toHaveBeenCalledWith('client_api_keys_usage_v1', expect.anything());
    await user.click(panel.getByText('Usage history'));
    expect(await panel.findByText('67')).toBeVisible();
    expect(panel.getByText('Read returns')).toBeVisible();
    expect(rpc).toHaveBeenCalledWith('client_api_keys_usage_v1', {
      p_args: { key_id: KEY.id, organization_id: 'org-1', limit: 11, offset: 0 },
    });
    view.rerender(<ClientApiKeys clientId="c-2" />);
    expect(screen.queryByTestId('client-api-key')).toBeNull();
    expect(screen.queryByText('67')).toBeNull();
  });

  it('discards a response for a different tenant and never displays its buckets', async () => {
    list.items = [{ ...KEY, quota_projection: { day_used: 0 } }];
    vi.spyOn(source, 'loadClientApiKeyUsage').mockResolvedValue({
      key_id: KEY.id,
      items: [
        {
          key_id: KEY.id,
          organization_id: 'other-org',
          bucket_start: '2026-12-01T09:00:00Z',
          scope_key: 'private.scope',
          request_count: 345,
          allowed_count: 342,
          denied_count: 3,
        },
      ],
    });
    const user = userEvent.setup();
    renderWithProviders(<ClientApiKeys />, { capabilities: READ });
    await user.click(await screen.findByText('SHOP-1'));
    await user.click(await screen.findByText('Usage history'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Couldn’t load usage.');
    expect(screen.queryByText('private.scope')).toBeNull();
  });

  it('turns keys on for the organization after a second press', async () => {
    const change = vi.spyOn(source, 'switchClientApiKeys').mockResolvedValue();
    const user = userEvent.setup();
    renderWithProviders(<ClientApiKeys />, { capabilities: WRITE });
    expect(await screen.findByText(/Clients with their own choice: 2/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Turn on' }));
    expect(change).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Turn on' }));
    await waitFor(() =>
      expect(change).toHaveBeenCalledWith(expect.objectContaining({ clientId: undefined }), true),
    );
  });

  it('lets one client follow the organization again', async () => {
    list = { ...list, enabled: true, own_setting: true };
    const change = vi.spyOn(source, 'switchClientApiKeys').mockResolvedValue();
    const user = userEvent.setup();
    renderWithProviders(<ClientApiKeys clientId="c-1" />, { capabilities: WRITE });
    await user.click(await screen.findByRole('button', { name: 'Use the organization’s choice' }));
    await waitFor(() =>
      expect(change).toHaveBeenCalledWith(expect.objectContaining({ clientId: 'c-1' }), null),
    );
  });

  it('shows a refusal in words and keeps the page', async () => {
    vi.spyOn(source, 'switchClientApiKeys').mockRejectedValue(new Error('client_api_keys:not_allowed'));
    const user = userEvent.setup();
    renderWithProviders(<ClientApiKeys />, { capabilities: WRITE });
    await user.click(await screen.findByRole('button', { name: 'Turn on' }));
    await user.click(screen.getByRole('button', { name: 'Turn on' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Turn on' })).toBeEnabled());
    expect(screen.getByTestId('client-api-keys')).toBeInTheDocument();
  });

  it('locks changes without the write permission and reads nothing without the read one', async () => {
    const { unmount } = renderWithProviders(<ClientApiKeys />, { capabilities: READ });
    expect(await screen.findByRole('button', { name: /Turn on/ })).toBeDisabled();
    unmount();
    vi.mocked(source.listClientApiKeys).mockClear();
    renderWithProviders(<ClientApiKeys />, { capabilities: [] });
    expect(screen.queryByTestId('client-api-keys')).toBeNull();
    expect(source.listClientApiKeys).not.toHaveBeenCalled();
  });

  it('is fully Arabic', async () => {
    list.scopes = [{ key: 'returns.read', label_en: 'Read returns', label_ar: 'قراءة المرتجعات' }];
    list.items = [
      { ...KEY, rights: ['returns.read'], problem: 'quota_hour', quota_projection: { hour_used: 0 } },
    ];
    const usage = vi.spyOn(source, 'loadClientApiKeyUsage').mockResolvedValue({ key_id: KEY.id, items: [] });
    const user = userEvent.setup();
    const { container } = renderWithProviders(<ClientApiKeys />, { capabilities: WRITE, locale: 'ar' });
    await user.click(await screen.findByText('SHOP-1'));
    const panel = within(await screen.findByTestId('client-api-key'));
    expect(panel.getByText('قراءة المرتجعات')).toBeVisible();
    expect(panel.getByText('استنفد المفتاح حصته لهذه الساعة.')).toBeVisible();
    expect(usage).not.toHaveBeenCalled();
    await user.click(panel.getByText('سجل الاستخدام'));
    expect(await panel.findByText('لا يوجد استخدام مسجّل.')).toBeVisible();
    expect(findUntranslated(container, ['SHOP-1', 'CLIENT-1', 'OWNER-1', 'mxk_00000000', 'CSV'])).toEqual([]);
  });

  it('works in demo mode', async () => {
    vi.restoreAllMocks();
    const scope = { organizationId: 'org' };
    const { items } = await source.listClientApiKeys(scope);
    await source.stopClientApiKey(items[0]!.id, '');
    expect((await source.listClientApiKeys(scope)).items[0]!.problem).toBe('stopped');
    await source.switchClientApiKeys({ ...scope, clientId: 'c-1' }, false);
    expect((await source.listClientApiKeys({ ...scope, clientId: 'c-1' })).enabled).toBe(false);
  });
});
