// #2579: Console V2 Topbar mobile navigation drawer toggle and display-density
// cycle button must render visually distinct icons while preserving accessible
// names, titles, RTL behavior, and density cycling interaction.
import { fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@tanstack/react-router', async () => {
  const actual = await vi.importActual<typeof import('@tanstack/react-router')>('@tanstack/react-router');
  return {
    ...actual,
    useLocation: () => ({ pathname: '/', search: '' }),
    useRouter: () => ({ navigate: vi.fn() }),
  };
});

import { ICON_PATHS, isSupportedIconName } from '@/components/Icon';
import * as api from '@/lib/api';
import arShell from '@/lib/seed-raw/i18n/areas/ar/shell';
import enShell from '@/lib/seed-raw/i18n/areas/en/shell';
import { renderWithProviders } from '@/test/render';
import { Topbar } from '../Topbar';

const LOCALE_CASES = [
  [
    'en',
    enShell.shell.topbar.navigation,
    enShell.shell.topbar.cycleDensity,
    enShell.shell.density.comfortable,
    enShell.shell.density.cozy,
  ],
  [
    'ar',
    arShell.shell.topbar.navigation,
    arShell.shell.topbar.cycleDensity,
    arShell.shell.density.comfortable,
    arShell.shell.density.cozy,
  ],
] as const;

describe('Topbar mobile navigation and display-density icons (#2579)', () => {
  beforeEach(() => {
    localStorage.clear();
    delete document.documentElement.dataset.density;
    vi.spyOn(api, 'hasConsoleLiveBackend').mockReturnValue(false);
    vi.spyOn(api, 'hydrateConsoleLiveMetadata').mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    delete document.documentElement.dataset.density;
  });

  it.each(LOCALE_CASES)(
    'renders distinct supported icons for navigation and density controls (%s)',
    (locale, navLabel, densityLabel, comfortableLabel, cozyLabel) => {
      const onToggleNav = vi.fn();
      renderWithProviders(<Topbar onToggleNav={onToggleNav} />, { locale });

      const navButton = screen.getByRole('button', { name: navLabel });
      const densityButton = screen.getByRole('button', { name: densityLabel });

      expect(navButton).not.toBe(densityButton);

      const navSvg = navButton.querySelector('svg');
      const densitySvg = densityButton.querySelector('svg');
      expect(navSvg).not.toBeNull();
      expect(densitySvg).not.toBeNull();

      const navIconName = navSvg?.getAttribute('data-icon') ?? '';
      const densityIconName = densitySvg?.getAttribute('data-icon') ?? '';
      expect(isSupportedIconName(navIconName)).toBe(true);
      expect(isSupportedIconName(densityIconName)).toBe(true);
      expect(navIconName).toBe('list');
      expect(densityIconName).toBe('density');
      expect(densityIconName).not.toBe(navIconName);

      const navPath = navSvg?.querySelector('path')?.getAttribute('d') ?? '';
      const densityPath = densitySvg?.querySelector('path')?.getAttribute('d') ?? '';
      expect(navPath).toBe(ICON_PATHS.list);
      expect(densityPath).toBe(ICON_PATHS.density);
      expect(densityPath).not.toBe(navPath);

      // Decorative glyphs stay hidden from assistive tech and symmetric across LTR/RTL.
      expect(navSvg).toHaveAttribute('aria-hidden', 'true');
      expect(densitySvg).toHaveAttribute('aria-hidden', 'true');
      expect(densitySvg).not.toHaveClass('icon--rtl-mirror');

      // Accessible title reflects live density and cycles cleanly without firing nav toggle.
      expect(densityButton.getAttribute('title')).toContain(comfortableLabel);
      expect(document.documentElement.dataset.density).toBe('comfortable');

      fireEvent.click(densityButton);
      expect(document.documentElement.dataset.density).toBe('cozy');
      expect(densityButton.getAttribute('title')).toContain(cozyLabel);
      expect(onToggleNav).not.toHaveBeenCalled();

      fireEvent.click(navButton);
      expect(onToggleNav).toHaveBeenCalledTimes(1);
      expect(document.documentElement.dataset.density).toBe('cozy');
    },
  );
});
