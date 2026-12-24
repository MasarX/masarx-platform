// tracking-map.arabic.test.tsx: the tracking map renders its own copy in Arabic; seeded record values stay as data.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import { renderWithProviders } from '@/test/render';
import { findUntranslated } from '@/test/helpers/untranslated';
import { TrackingMapModule } from '@/modules/operate/tracking-map';
import { englishT } from '@/lib/i18n';
import ar from '@/lib/seed-raw/i18n/areas/ar/dispatch';

describe('TrackingMapModule in Arabic', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('renders the header actions, legend and list heading in Arabic', async () => {
    renderWithProviders(<TrackingMapModule />, { locale: 'ar', capabilities: ['all'] });
    await waitFor(() => expect(document.querySelector('.map-canvas')).not.toBeNull());
    expect(screen.getByRole('button', { name: ar.trackingMap.actions.inspect })).toBeInTheDocument();
    expect(screen.queryByText('Map settings')).toBeNull();
    expect(document.body.textContent).not.toMatch(/Groups of \d+ or more pins/);

    const chrome = [
      ...document.querySelectorAll('.page-header__actions, .tracking-map-legend, .tracking-map-list__head'),
    ];
    expect(chrome.length).toBeGreaterThan(1);
    expect(chrome.flatMap((element) => findUntranslated(element))).toEqual([]);
  });

  it('keeps the English strings the trunk tests assert', () => {
    expect(englishT('trackingMap.pills.category')).toBe('Group close pins');
    expect(englishT('trackingMap.legend.other')).toBe('Groups of {count} or more pins within {grid}px show as one circle. Click it to zoom in.');
    expect(ar.trackingMap.pills.category).not.toBe(englishT('trackingMap.pills.category'));
  });
});
