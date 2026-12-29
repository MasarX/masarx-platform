// Regression tests for P1-7: Tracking Map AR WCAG 2.5.3 cluster accessible names,
// localized `delivery` service type, and ambient district label deduplication.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import { renderWithProviders } from '@/test/render';
import { TrackingMapModule } from '@/modules/operate/tracking-map';
import * as apiMod from '@/lib/api';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('TrackingMapModule P1-7 regressions', () => {
  it('includes the visible count in AR dual cluster aria-label, translates delivery, and deduplicates district labels', async () => {
    const realList = apiMod.ui_list_resource_v1;
    vi.spyOn(apiMod, 'ui_list_resource_v1').mockImplementation(async (resource, opts) => {
      if (resource === 'shipments') {
        return {
          rows: [
            {
              id: 's1',
              tracking_number: 'MX-1001',
              status: 'in_transit',
              service_type: 'delivery',
              destination_address_id: 'addr_1',
              recipient_name: 'عميل أول',
              promised_delivery_date: '2026-12-30T10:00:00Z',
            },
            {
              id: 's2',
              tracking_number: 'MX-1002',
              status: 'in_transit',
              service_type: 'delivery',
              destination_address_id: 'addr_1',
              recipient_name: 'عميل ثانٍ',
              promised_delivery_date: '2026-12-30T11:00:00Z',
            },
          ],
          total: 2,
          page: 0,
          page_size: 100,
        };
      }
      if (resource === 'shipment_directory') {
        return { rows: [], total: 0, page: 0, page_size: 100 };
      }
      if (resource === 'geocodes') {
        return {
          rows: [
            {
              id: 'addr_1',
              address_id: 'addr_1',
              lat: 24.7136,
              lng: 46.6753,
              city: 'الرياض',
              district: 'العليا',
            },
          ],
          total: 1,
          page: 0,
          page_size: 100,
        };
      }
      if (resource === 'hubs') {
        return { rows: [], total: 0, page: 0, page_size: 100 };
      }
      if (resource === 'canonical_districts') {
        return {
          rows: [
            {
              id: 'd1',
              city_code: 'RUH',
              name_canonical: 'Olaya',
              name_arabic: 'العليا',
              centroid_lat: 24.713,
              centroid_lng: 46.6766,
            },
            {
              id: 'd2',
              city_code: 'RUH',
              name_canonical: 'Olaya',
              name_arabic: 'العليا',
              centroid_lat: 24.713,
              centroid_lng: 46.6766,
            },
            {
              id: 'd3',
              city_code: 'RUH',
              name_canonical: 'Olaya',
              name_arabic: 'العليا',
              centroid_lat: 24.713,
              centroid_lng: 46.6766,
            },
            {
              id: 'd4',
              city_code: 'RUH',
              name_canonical: 'Malqa',
              name_arabic: null,
              centroid_lat: 24.802,
              centroid_lng: 46.617,
            },
            {
              id: 'd5',
              city_code: 'RUH',
              name_canonical: 'Malqa',
              name_arabic: null,
              centroid_lat: 24.802,
              centroid_lng: 46.617,
            },
          ],
          total: 5,
          page: 0,
          page_size: 100,
        };
      }
      return realList(resource, opts);
    });

    renderWithProviders(<TrackingMapModule />, { locale: 'ar', capabilities: ['all'] });

    await waitFor(() => {
      expect(document.querySelector('.tracking-map-cluster')).not.toBeNull();
    });

    // 1. AR cluster pin visible text ("2" or Arabic-Indic "٢") must be contained in its aria-label (WCAG 2.5.3).
    const clusterPin = document.querySelector<SVGGElement>('.tracking-map-pin[tabindex="0"]')!;
    const visibleCount = clusterPin.querySelector('text')?.textContent?.trim() ?? '';
    expect(visibleCount).toBeTruthy();
    expect(clusterPin.getAttribute('aria-label')).toContain(visibleCount);
    expect(clusterPin.getAttribute('aria-label')).toContain('شحنتان');

    // 2. Service type `delivery` is translated to `توصيل` in sidebar list.
    expect(screen.getAllByText(/توصيل/).length).toBeGreaterThan(0);
    expect(document.querySelector('.tracking-map-list')?.textContent).not.toMatch(/\bdelivery\b/i);

    // 3. Duplicate ambient district rows render each district name only once.
    const districtLabels = [...document.querySelectorAll('.tracking-map__district')].map((el) =>
      el.textContent?.trim(),
    );
    expect(districtLabels.filter((name) => name === 'العليا')).toHaveLength(1);
    expect(districtLabels.filter((name) => name === 'Malqa')).toHaveLength(1);
  });
});
