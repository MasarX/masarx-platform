import { screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { formatDateTimeRange } from '@masarx/ui/pickup-operations-utils';
import { LadderViz } from '@/components/LadderViz';
import * as ds from '@/lib/data-source';
import { DISPLAY_TIME_ZONE, HOUR_MINUTE, resolveIntlLocale } from '@/lib/i18n';
import { renderWithProviders } from '@/test/render';
import { DispatchModule } from '../dispatch';
import { installDispatchLifecycleMocks } from './dispatch.lifecycle.fixtures';

describe.each([
  { locale: 'en', dir: 'ltr', capacity: 'Default capacity', prefer: 'Prefer internal drivers: Yes' },
  { locale: 'ar', dir: 'rtl', capacity: 'السعة الافتراضية', prefer: 'تفضيل السائقين الداخليين: نعم' },
] as const)('Dispatch presentation in $locale', ({ locale, dir, capacity, prefer }) => {
  installDispatchLifecycleMocks();

  afterEach(() => {
    vi.unstubAllGlobals();
    document.documentElement.style.removeProperty('--dispatch-tabs-h');
  });

  it('keeps list punctuation outside mixed policy fields and preserves thresholds', () => {
    const value = { threshold: 0.0001, mode: '{0}' };
    const { container } = renderWithProviders(
      <LadderViz
        resolution={{
          category: 'policy',
          value,
          resolved_from: 'global',
          settings_resolution_id: 'resolution',
          ladder_path: [{ rank: 0, scope_type: 'global', scope_id: null, has_value: true, value }],
        }}
      />,
      { locale },
    );

    const number = new Intl.NumberFormat(resolveIntlLocale(locale), { maximumFractionDigits: 4 });
    const summary = container.querySelector('.ladder__value');
    expect(Array.from(summary!.querySelectorAll('bdi'), (item) => item.textContent)).toEqual([
      `${locale === 'en' ? 'Threshold' : 'الحد'}: ${number.format(0.0001)}`,
      locale === 'en' ? 'Mode: {0}' : 'الوضع: {0}',
    ]);
    if (locale === 'ar') expect(summary).toHaveTextContent('و');
  });

  it('isolates policy fields, the full stop window and both COD amounts', async () => {
    // The first seeded run has 22 stops with 8,381 SAR against a tenant limit of 7,500.
    window.history.pushState(null, '', '/operate/dispatch?route_stop=rs_44000');
    const { container } = renderWithProviders(<DispatchModule />, { locale, capabilities: ['all'] });
    expect(document.documentElement).toHaveAttribute('dir', dir);

    const language = resolveIntlLocale(locale);
    const number = new Intl.NumberFormat(language);
    const total = new Intl.NumberFormat(language, {
      style: 'currency',
      currency: 'SAR',
      maximumFractionDigits: 0,
    }).format(8381);
    const range = formatDateTimeRange(
      '2026-04-25T11:00:00Z',
      '2026-04-25T13:00:00Z',
      language,
      DISPLAY_TIME_ZONE,
      HOUR_MINUTE,
    );

    await waitFor(() => {
      const fields = container.querySelectorAll('.ladder__value > bdi');
      const items = Array.from(fields, (field) => field.textContent);
      expect(items).toContain(`${capacity}: ${number.format(20)}`);
      expect(items).toContain(prefer);
      if (locale === 'ar') expect(items.join('')).not.toMatch(/[a-z]/i);

      const windowCell = container.querySelector<HTMLElement>('.dnd-stop td.mono > bdi');
      expect(windowCell?.textContent).toBe(range);
      expect(windowCell?.style.whiteSpace).toBe('nowrap');

      const card = container.querySelector('.insight-card.is-risk');
      expect(card?.querySelector('.insight-card__value > bdi')?.textContent).toBe(total);
      expect(card?.querySelector('.insight-card__meta > bdi')?.textContent).toBe(number.format(7500));
      if (locale === 'ar') expect(card?.textContent).not.toMatch(/[a-z]/i);
    });
  });

  it.each([
    { width: 1440, padding: 'var(--s-4)' },
    { width: 390, padding: 'var(--s-3)' },
  ])('aligns both banners with the header at $width px', async ({ width, padding }) => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(max-width: 720px)' && width <= 720,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    const list = ds.ui_list_resource_complete;
    vi.spyOn(ds, 'ui_list_resource_complete').mockImplementation(async (resource, opts) => {
      if (resource === 'vehicle_directory') throw new Error('vehicle directory unavailable');
      return list(resource, opts);
    });

    renderWithProviders(<DispatchModule />, { locale, capabilities: ['all'] });
    expect(document.documentElement).toHaveAttribute('dir', dir);
    for (const id of ['departure-gate-hint', 'dispatch-enrichment-read-warning']) {
      expect((await screen.findByTestId(id)).style.paddingInline).toBe(padding);
    }
  });
});
