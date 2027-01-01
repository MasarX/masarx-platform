import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { renderWithProviders } from '@/test/render';
import * as api from '@/lib/api';
import { AnnouncementsModule } from './announcements';

vi.mock('@/lib/api', async (load) => ({
  ...(await load<typeof import('@/lib/api')>()),
  ui_active_announcements_v1: vi.fn(),
  ui_platform_announcement_upsert_v1: vi.fn(),
  ui_maintenance_window_upsert_v1: vi.fn(),
}));

const active = vi.mocked(api.ui_active_announcements_v1);
const announcementUpsert = vi.mocked(api.ui_platform_announcement_upsert_v1);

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
  active.mockResolvedValue([]);
  announcementUpsert.mockResolvedValue({ id: 'announcement-1' });
});

describe('AnnouncementsModule', () => {
  it('denies direct access for a read-only user', () => {
    renderWithProviders(<AnnouncementsModule />, { capabilities: ['settings.read'] });
    expect(screen.getByText('You cannot view this here')).toBeVisible();
    expect(screen.queryByTestId('announcement-editor')).toBeNull();
    expect(active).not.toHaveBeenCalled();
  });

  it.each(['platform', 'tenant'] as const)(
    'submits scoped %s announcements with UTC and audience',
    async (access_scope_type) => {
      const user = { access_scope_type, organization_id: 'org-a' };
      renderWithProviders(<AnnouncementsModule />, { identity: { user, capabilities: ['system.write'] } });
      expect(!!screen.queryByLabelText('Organization ID (optional)')).toBe(access_scope_type === 'platform');

      fireEvent.change(screen.getByLabelText('English title'), { target: { value: 'Planned notice' } });
      fireEvent.change(screen.getByLabelText('Arabic title'), { target: { value: 'إشعار مخطط' } });
      fireEvent.change(screen.getByLabelText('English content'), { target: { value: 'Body' } });
      fireEvent.change(screen.getByLabelText('Arabic content'), { target: { value: 'المحتوى' } });
      fireEvent.change(screen.getByLabelText('Starts in UTC'), { target: { value: '2026-12-30T03:00' } });
      fireEvent.change(screen.getByLabelText('Display time zone'), { target: { value: 'Asia/Riyadh' } });
      fireEvent.click(screen.getByText('Audience options'));
      fireEvent.change(screen.getByLabelText('Target roles, comma separated'), {
        target: { value: 'ops_admin, account_manager' },
      });
      fireEvent.click(screen.getByLabelText('FieldOps'));
      fireEvent.click(screen.getByLabelText('Console'));
      fireEvent.click(screen.getByLabelText('Portal'));
      expect(screen.getByTestId('announcement-publish')).toBeDisabled();
      fireEvent.click(screen.getByLabelText('Console'));
      fireEvent.click(screen.getByLabelText('Portal'));

      await waitFor(() => expect(screen.getByTestId('announcement-publish')).not.toBeDisabled());
      fireEvent.click(screen.getByTestId('announcement-publish'));

      await waitFor(() => expect(announcementUpsert).toHaveBeenCalledTimes(1));
      expect(announcementUpsert).toHaveBeenCalledWith({
        organization_id: access_scope_type === 'tenant' ? 'org-a' : null,
        title_en: 'Planned notice',
        title_ar: 'إشعار مخطط',
        body_en: 'Body',
        body_ar: 'المحتوى',
        severity: 'info',
        starts_at: '2026-12-30T03:00:00.000Z',
        ends_at: null,
        timezone: 'Asia/Riyadh',
        audience: {
          products: ['console', 'portal'],
          roles: ['ops_admin', 'account_manager'],
        },
        requires_ack: false,
        auto_clear: true,
      });
    },
  );
});
