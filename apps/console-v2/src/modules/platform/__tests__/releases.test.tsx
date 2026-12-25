// releases.test.tsx: what an organization reads on the releases page, and what platform staff can publish there.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@/lib/supabase', () => ({
  getSupabaseClient: () => null,
  rpc: vi.fn(),
}));

vi.mock('@/lib/seed-loader', async () => {
  // @ts-expect-error JS seed module is intentionally declaration-free.
  const seed = await import('@/lib/seed-raw/seed.js');
  return { seed, SEED_MODE_ENABLED: true };
});

import { renderWithProviders } from '@/test/render';
import { findUntranslated } from '@/test/helpers/untranslated';
import { ReleasesModule } from '@/modules/platform/releases';
import ar from '@/lib/seed-raw/i18n/areas/ar/platform-releases';
import * as api from '@/lib/api';
import * as dataSource from '@/lib/data-source';
import * as identity from '@/lib/identity';

const WRITE = { capabilities: ['feature_flags.read', 'feature_flags.write'] };

/** Platform staff see the Manage tab; the capability alone is not enough. */
function asPlatformStaff() {
  const original = identity.useIdentity;
  vi.spyOn(identity, 'useIdentity').mockImplementation(() => ({ ...original(), isPlatformUser: () => true }));
}

describe('ReleasesModule', () => {
  beforeEach(() => {
    dataSource.setRole('ops_admin');
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('shows published versions and marks them as seen once', async () => {
    const seen = vi.spyOn(api, 'mark_releases_seen_v1').mockResolvedValue(undefined);
    renderWithProviders(<ReleasesModule />, { capabilities: [] });

    const release = await screen.findByTestId('release-rel_1_4_0');
    expect(within(release).getByText('Faster dispatch')).toBeInTheDocument();
    expect(within(release).getByText('One dispatch screen')).toBeInTheDocument();
    expect(await within(release).findByText('Unread')).toBeInTheDocument();
    expect(screen.queryByText('Pickup waves')).not.toBeInTheDocument();
    await waitFor(() => expect(seen).toHaveBeenCalledTimes(1));
  });

  it('reads in Arabic', async () => {
    renderWithProviders(<ReleasesModule />, { locale: 'ar', capabilities: [] });
    const release = await screen.findByTestId('release-rel_1_4_0');
    expect(within(release).getByText('توزيع أسرع')).toBeInTheDocument();
    expect(findUntranslated(release)).toEqual([]);
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(ar.platformReleases.title);
  });

  it('says so when there is nothing yet, and offers a retry when the read fails', async () => {
    const list = vi.spyOn(api, 'list_releases_v1').mockRejectedValueOnce(new Error('down'));
    renderWithProviders(<ReleasesModule />, { capabilities: [] });
    const retry = await screen.findByRole('button', { name: /retry/i });
    list.mockResolvedValue({ total: 0, seen_at: null, releases: [] });
    await userEvent.setup().click(retry);
    expect(await screen.findByText('No updates yet')).toBeInTheDocument();
  });

  it('keeps publishing away from an organization user who can edit flags', async () => {
    const original = identity.useIdentity;
    vi.spyOn(identity, 'useIdentity').mockImplementation(() => ({ ...original(), isPlatformUser: () => false }));
    renderWithProviders(<ReleasesModule />, WRITE);
    await screen.findByTestId('release-rel_1_4_0');
    expect(screen.queryByRole('button', { name: 'New release' })).not.toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: 'Manage' })).not.toBeInTheDocument();
  });

  it('publishes only once both languages are written', async () => {
    asPlatformStaff();
    const user = userEvent.setup();
    const save = vi.spyOn(api, 'save_release_v1').mockResolvedValue({ ok: true, release_id: 'rel_new', updated_at: '2026-05-01T00:00:00Z' });
    const status = vi.spyOn(api, 'set_release_status_v1').mockResolvedValue({ ok: true, release_id: 'rel_new' });
    renderWithProviders(<ReleasesModule />, WRITE);
    await user.click(await screen.findByRole('button', { name: 'New release' }));

    const form = await screen.findByTestId('release-editor');
    const type = (label: string, value: string, scope: HTMLElement = form) =>
      fireEvent.change(within(scope).getAllByLabelText(label)[0]!, { target: { value } });
    const change = within(form).getByTestId('release-change-0');
    type('Version', '1.6.0');
    type('Title (English)', 'Labels');
    type('Title (English)', 'New label size', change);
    expect(within(form).getByRole('button', { name: 'Publish' })).toBeDisabled();
    type('Title (Arabic)', 'الملصقات');
    type('Title (Arabic)', 'مقاس ملصق جديد', change);
    await user.click(within(form).getByRole('button', { name: 'Publish' }));

    await waitFor(() => expect(status).toHaveBeenCalledWith({ release_id: 'rel_new', status: 'published' }));
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({
        version: '1.6.0',
        title_ar: 'الملصقات',
        changes: [expect.objectContaining({ kind: 'new', area: 'console', title: 'New label size', flag_key: null })],
      }),
    );
  });

  it('sends the version it opened, so a newer edit is not overwritten', async () => {
    asPlatformStaff();
    const user = userEvent.setup();
    const save = vi.spyOn(api, 'save_release_v1').mockResolvedValue({ ok: true, release_id: 'rel_1_5_0', updated_at: 'later' });
    renderWithProviders(<ReleasesModule />, WRITE);
    await user.click(await screen.findByRole('tab', { name: 'Manage' }));
    await user.click(await screen.findByText('Pickup waves'));
    await user.click(await screen.findByRole('button', { name: 'Save draft' }));
    await waitFor(() =>
      expect(save).toHaveBeenCalledWith(
        expect.objectContaining({ release_id: 'rel_1_5_0', expected_updated_at: '2026-04-26T08:00:00Z' }),
      ),
    );
  });
});
