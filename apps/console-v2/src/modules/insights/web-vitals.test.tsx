import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { renderWithProviders } from '@/test/render';
import * as api from '@/lib/api';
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
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('registers and reads the tenant-scoped p75 rollup projection', async () => {
    const resource = registry.web_vitals_rollups;
    expect(resource).toMatchObject({
      relation: 'v_web_vitals_rollups',
      scope_columns: { tenant: 'organization_id' },
      capability_read: 'observability.read',
    });
    const result = await api.ui_list_resource_v1('web_vitals_rollups');
    expect(result.rows.length).toBeGreaterThan(0);
    expect([...resource.select].sort()).toEqual(Object.keys(result.rows[0]!).sort());
    expect(result.rows[0]).toEqual(
      expect.objectContaining({ surface: expect.any(String), route: expect.any(String) }),
    );
  });

  it('does not request rollups when observability.read is absent', () => {
    const list = vi.spyOn(api, 'ui_list_resource_v1');
    const { container } = renderWithProviders(<WebVitalsModule />, { capabilities: ['shipments.read'] });
    expect(container.querySelector('.state--denied')).toBeInTheDocument();
    expect(list.mock.calls.map(([resource]) => resource)).not.toContain('web_vitals_rollups');
  });

  it('uses the effective server page size for subsequent reads', async () => {
    const original = api.ui_list_resource_v1;
    const list = vi
      .spyOn(api, 'ui_list_resource_v1')
      .mockImplementation((resource, opts) => original(resource, { ...opts, page_size: 1 }));
    renderWithProviders(<WebVitalsModule />, { locale: 'en', capabilities: ['observability.read'] });
    await screen.findByText('/insights/reporting');
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    expect(await screen.findByText('portal')).toBeInTheDocument();
    expect(list).toHaveBeenCalledWith('web_vitals_rollups', { page: 1, page_size: 1 });
    expect(screen.getByRole('button', { name: 'Next page' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Previous page' }));
    expect(await screen.findByText('/insights/reporting')).toBeInTheDocument();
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
