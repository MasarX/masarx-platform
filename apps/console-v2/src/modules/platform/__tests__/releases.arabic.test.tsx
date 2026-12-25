// releases.arabic.test.tsx: the releases page in Arabic.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, within } from '@testing-library/react';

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
import * as dataSource from '@/lib/data-source';

describe('ReleasesModule in Arabic', () => {
  beforeEach(() => {
    dataSource.setRole('ops_admin');
  });

  it('reads in Arabic', async () => {
    renderWithProviders(<ReleasesModule />, { locale: 'ar', capabilities: [] });
    const release = await screen.findByTestId('release-rel_1_4_0');
    expect(within(release).getByText('توزيع أسرع')).toBeInTheDocument();
    expect(findUntranslated(release)).toEqual([]);
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(ar.platformReleases.title);
  });
});
