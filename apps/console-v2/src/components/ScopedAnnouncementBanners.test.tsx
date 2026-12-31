import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { makeQueryClient, renderWithProviders } from '@/test/render';
import * as api from '@/lib/api';
import { ScopedAnnouncementBanners } from './ScopedAnnouncementBanners';
vi.mock('@/lib/api', async (load) => ({
  ...(await load<typeof import('@/lib/api')>()),
  ui_active_announcements_v1: vi.fn(),
  ui_announcement_acknowledge_v1: vi.fn(),
}));
const active = vi.mocked(api.ui_active_announcements_v1);
beforeEach(() => {
  const values = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
      clear: () => values.clear(),
    },
  });
  vi.clearAllMocks();
});
describe('ScopedAnnouncementBanners', () => {
  it('renders no banner for an unaffected tenant', async () => {
    active.mockResolvedValue([]);
    const { queryClient } = renderWithProviders(<ScopedAnnouncementBanners />);
    await waitFor(() => expect(active).toHaveBeenCalledWith('console'));
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    expect(screen.queryByTestId('console-announcement-banners')).toBeNull();
  });
  it.each([
    ['en', 'Title', 'Body', 'Show details', 'Acknowledge'],
    ['ar', 'عنوان', 'المحتوى', 'عرض التفاصيل', 'تأكيد الاطلاع'],
  ] as const)(
    'isolates %s announcements across tenants and acknowledges on demand',
    async (locale, title, body, details, ack) => {
      const queryClient = makeQueryClient();
      queryClient.setDefaultOptions({ queries: { retry: false, gcTime: Infinity } });
      const show = (organization_id: string, role = 'ops_admin') =>
        renderWithProviders(<ScopedAnnouncementBanners />, {
          queryClient,
          locale,
          identity: { user: { id: 'user', organization_id, role }, scope: {} },
        });
      active.mockResolvedValue([
        {
          id: 'a1',
          kind: 'announcement',
          organization_id: 'org-a',
          title_en: 'Title',
          title_ar: 'عنوان',
          body_en: 'Body',
          body_ar: 'المحتوى',
          severity: 'warning',
          starts_at: '2026-12-30T03:00:00.000Z',
          ends_at: null,
          timezone: 'Asia/Riyadh',
          audience: {},
          requires_ack: true,
          auto_clear: true,
          acknowledged: false,
        },
      ]);
      const first = show('org-a');
      expect(await screen.findByText(title)).toBeVisible();
      expect(screen.getByText(body)).not.toBeVisible();
      fireEvent.click(screen.getByText(details));
      expect(screen.getByText(body)).toBeVisible();
      first.unmount();
      active.mockResolvedValue([]);
      const second = show('org-b');
      expect(screen.queryByText(title)).toBeNull();
      await waitFor(() => expect(active).toHaveBeenCalledTimes(2));
      second.unmount();
      const otherRole = show('org-a', 'account_manager');
      expect(screen.queryByText(title)).toBeNull();
      await waitFor(() => expect(active).toHaveBeenCalledTimes(3));
      otherRole.unmount();
      vi.mocked(api.ui_announcement_acknowledge_v1).mockResolvedValue({ ok: true });
      show('org-a');
      fireEvent.click(screen.getByText(details));
      fireEvent.click(screen.getByRole('button', { name: ack }));
      await waitFor(() =>
        expect(api.ui_announcement_acknowledge_v1).toHaveBeenCalledWith('a1', 'announcement'),
      );
      await waitFor(() => expect(screen.queryByText(title)).toBeNull());
    },
  );
});
