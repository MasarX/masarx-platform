import { describe, expect, it } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import { renderWithProviders } from '@/test/render';
import { ui_list_resource_v1 } from '@/lib/data-source';
import { WebVitalsModule } from './web-vitals';
// @ts-expect-error JS module — registry is intentionally checked at the seam.
import { ui_read_registry as registry } from '@/lib/seed-raw/registry';

if (typeof globalThis.localStorage === 'undefined') {
  const values = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', {
    value: {
      clear: () => values.clear(),
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    },
    configurable: true,
  });
}

describe('Web RUM observability', () => {
  it('registers and reads the tenant-scoped p75 rollup projection', async () => {
    expect(registry.web_vitals_rollups.relation).toBe('v_web_vitals_rollups');
    const result = await ui_list_resource_v1('web_vitals_rollups');
    expect(result.rows.length).toBeGreaterThan(0);
    expect(result.rows[0]).toEqual(
      expect.objectContaining({ surface: expect.any(String), route: expect.any(String) }),
    );
  });

  it('shows the release and fractional p75 values for the English route', async () => {
    renderWithProviders(<WebVitalsModule />, { locale: 'en', capabilities: ['all'] });
    const row = (await screen.findByText('/insights/reporting')).closest('tr');
    expect(row).toHaveTextContent('console-v2');
    expect(row).toHaveTextContent('demo');
    expect(row).toHaveTextContent('1,820 ms');
    expect(row).toHaveTextContent('96 ms');
    expect(row).toHaveTextContent('0.04');
    expect(document.documentElement.dir).toBe('ltr');
  });

  it('renders LCP, INP, and CLS columns in Arabic RTL mode', async () => {
    renderWithProviders(<WebVitalsModule />, { locale: 'ar', capabilities: ['all'] });
    await waitFor(() => expect(screen.getByText('السطح')).toBeInTheDocument());
    expect(
      screen.getByText('المئين ٧٥ لسرعة العرض والاستجابة وثبات التخطيط حسب السطح والمسار والإصدار'),
    ).toBeInTheDocument();
    expect(screen.getByText('الإصدار')).toBeInTheDocument();
    expect(screen.getByText(new Intl.NumberFormat('ar').format(0.04))).toBeInTheDocument();
    expect(document.documentElement.dir).toBe('rtl');
  });
});
