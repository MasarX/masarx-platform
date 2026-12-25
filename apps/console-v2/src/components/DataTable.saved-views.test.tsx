// Saved views in every list: what is sent to the server, what a person may do, and the choice of a first view.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import * as source from '@/lib/data-source';
import * as toast from '@/components/toastStore';
import { savedViewListKey } from '@/lib/saved-views-queries';
import { renderWithProviders } from '@/test/render';
import { DataTable } from './DataTable';

vi.mock('@/lib/data-source', async (load) => ({
  ...(await load<typeof import('@/lib/data-source')>()),
  liveRpc: vi.fn(),
}));

const liveRpc = vi.mocked(source.liveRpc);
const LIST = 'console:parcels';
const columns = [
  { key: 'name', label: 'Name', sortable: true },
  { key: 'city', label: 'City', sortable: true },
];
const rows = [
  { id: '1', name: 'Alpha', city: 'Riyadh' },
  { id: '2', name: 'Beta', city: 'Jeddah' },
];
const own = {
  id: 'v1',
  name: 'Riyadh only',
  config: { filters: { city: { op: 'eq', value: 'Riyadh' } }, cols: { name: { hidden: false } } },
  is_shared: false,
  is_own: true,
};
const shared = {
  ...own,
  id: 'v2',
  name: 'Team view',
  is_shared: true,
  is_own: false,
  owner_name: 'Example Person',
};

function serve(list: Record<string, unknown>, answers: Record<string, unknown> = {}) {
  liveRpc.mockImplementation((async (name: string, args: { p_args?: object }) => {
    if (name === 'ui_saved_views_v1') {
      return { data: { views: [], default_view_id: null, can_share: false, settings_views: {}, ...list } };
    }
    const answer = answers[name];
    if (answer instanceof Error) throw answer;
    return { data: answer ?? { ...own, ...args.p_args } };
  }) as never);
}
const sent = (name: string) => liveRpc.mock.calls.filter(([rpc]) => rpc === name).map(([, args]) => args);
const mount = (locale: 'en' | 'ar' = 'en') =>
  renderWithProviders(<DataTable columns={columns} rows={rows} viewKey="parcels" />, {
    locale,
    capabilities: [],
  });
const openMenu = async (name: RegExp = /Switch/) => userEvent.click(screen.getByRole('button', { name }));

beforeEach(() => {
  vi.restoreAllMocks();
  liveRpc.mockReset();
  localStorage.clear();
});

describe('saved views in a list', () => {
  it('uses one key for the same list inside different records', () => {
    expect(savedViewListKey('branch_zones_3f0c1a2b-0000-4000-8000-00000000000a')).toBe(
      'console:branch_zones',
    );
    expect(savedViewListKey('Plugin Studio')).toBe('console:plugin_studio');
  });

  it('saves the list as it is under a new name, on the server', async () => {
    serve({});
    vi.spyOn(window, 'prompt').mockReturnValue(' Mine ');
    mount();
    await waitFor(() => expect(sent('ui_saved_views_v1')).toEqual([{ p_list_key: LIST }]));
    await userEvent.click(screen.getByText('City'));
    await openMenu();
    await userEvent.click(await screen.findByText(/Create new view/));
    await waitFor(() => expect(sent('ui_save_view_v1')).toHaveLength(1));
    expect(sent('ui_save_view_v1')[0]).toMatchObject({
      p_args: {
        list_key: LIST,
        name: 'Mine',
        config: { sort: 'city', sortDir: 'asc', cols: { city: { hidden: false } } },
      },
    });
    expect(await screen.findByRole('button', { name: /^Mine/, pressed: true })).toBeInTheDocument();
  });

  it('applies a view and saves changes to it only when asked', async () => {
    serve({ views: [own] });
    mount();
    await userEvent.click(await screen.findByRole('button', { name: /^Riyadh only/ }));
    expect(screen.queryByText('Beta')).not.toBeInTheDocument();
    await userEvent.click(screen.getByText('Name'));
    expect(sent('ui_save_view_v1')).toEqual([]);
    await userEvent.click(screen.getByRole('button', { name: /save/i }));
    await waitFor(() =>
      expect(sent('ui_save_view_v1')[0]).toMatchObject({
        p_args: { view_id: 'v1', config: { sort: 'name', filters: { city: { op: 'eq', value: 'Riyadh' } } } },
      }),
    );
  });

  it('opens with the chosen view and falls back when it is gone', async () => {
    serve({ views: [own], default_view_id: 'v1' });
    const { unmount } = mount();
    expect(await screen.findByRole('button', { name: /^Riyadh only/, pressed: true })).toBeInTheDocument();
    unmount();
    serve({ views: [] });
    mount();
    await waitFor(() => expect(screen.getByText('Beta')).toBeInTheDocument());
    expect(screen.queryByText(/Riyadh only/)).not.toBeInTheDocument();
  });

  it('offers sharing only to people who may, and sends it', async () => {
    serve({ views: [own], can_share: true });
    const { unmount } = mount();
    await userEvent.click(await screen.findByRole('button', { name: /^Riyadh only/ }));
    await openMenu();
    await userEvent.click(await screen.findByText('Share with your organization'));
    await waitFor(() =>
      expect(sent('ui_save_view_v1')[0]).toEqual({ p_args: { list_key: LIST, view_id: 'v1', shared: true } }),
    );
    unmount();
    localStorage.clear();
    serve({ views: [own] });
    mount();
    await userEvent.click(await screen.findByRole('button', { name: /^Riyadh only/ }));
    await openMenu();
    expect(await screen.findByText('Open this list with this view')).toBeInTheDocument();
    expect(screen.queryByText('Share with your organization')).not.toBeInTheDocument();
  });

  it('lets nobody rename or delete a colleague’s view, and saves changes to it as an own view', async () => {
    serve({ views: [shared] });
    vi.spyOn(window, 'prompt').mockReturnValue('My copy');
    mount();
    await userEvent.click(await screen.findByRole('button', { name: /^Team view/ }));
    await openMenu();
    const menu = await screen.findByRole('dialog');
    expect(within(menu).getByText(/Shared by Example Person/)).toBeInTheDocument();
    expect(within(menu).queryByText(/Rename|Delete/)).not.toBeInTheDocument();
    await userEvent.keyboard('{Escape}');
    await userEvent.click(screen.getByRole('button', { name: /save/i }));
    await waitFor(() => expect(sent('ui_save_view_v1')).toHaveLength(1));
    expect(sent('ui_save_view_v1')[0]).toMatchObject({ p_args: { name: 'My copy' } });
    expect(sent('ui_save_view_v1')[0]).not.toHaveProperty('p_args.view_id');
  });

  it('says in words why a view was refused', async () => {
    serve({}, { ui_save_view_v1: new Error('saved_view_name_taken') });
    vi.spyOn(window, 'prompt').mockReturnValue('Mine');
    const pushToast = vi.spyOn(toast, 'pushToast');
    mount();
    await waitFor(() => expect(sent('ui_saved_views_v1')).toHaveLength(1));
    await openMenu();
    await userEvent.click(await screen.findByText(/Create new view/));
    await waitFor(() =>
      expect(pushToast).toHaveBeenCalledWith(
        'You already have a view with this name. Choose another name.',
        'danger',
      ),
    );
  });

  it('keeps views in this browser when the server cannot answer', async () => {
    liveRpc.mockRejectedValue(new Error('offline'));
    vi.spyOn(window, 'prompt').mockReturnValue('Local');
    mount();
    await openMenu();
    await userEvent.click(await screen.findByText(/Create new view/));
    expect(await screen.findByRole('button', { name: /^Local/, pressed: true })).toBeInTheDocument();
    expect(sent('ui_save_view_v1')).toEqual([]);
  });

  it('shows a view published through settings', async () => {
    serve({
      settings_views: {
        late: { label: 'Published', filters: { city: 'Jeddah', secret: 'x' }, columns: { hidden: ['name'] } },
      },
    });
    mount();
    await userEvent.click(await screen.findByRole('button', { name: /^Published/ }));
    expect(screen.queryByText('Riyadh')).not.toBeInTheDocument();
    expect(screen.queryByText('Beta')).not.toBeInTheDocument();
    expect(screen.getAllByText('Jeddah').length).toBeGreaterThan(0);
  });

  it('names the choices in Arabic', async () => {
    serve({ views: [own], can_share: true });
    mount('ar');
    await userEvent.click(await screen.findByRole('button', { name: /^Riyadh only/ }));
    await openMenu(/العروض|تبديل/);
    expect(await screen.findByText('مشاركة مع مؤسستك')).toBeInTheDocument();
    expect(screen.getByText('فتح القائمة بهذا العرض')).toBeInTheDocument();
  });
});
