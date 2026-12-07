import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { renderWithProviders } from '@/test/render';
import * as api from '@/lib/api';
import { ApiGatewayModule } from '../api-gateway';
import { latencyOf, type ProviderHealthRow } from '../_api-gateway.helpers';

const CALL_OCCURRED_AT = '2026-05-12T10:00:00.000Z';
const PROVIDER_OCCURRED_AT = '2026-05-12T09:59:30.000Z';

function makeProviderRow(overrides: Partial<ProviderHealthRow> = {}): ProviderHealthRow {
  return {
    id: 'phl_test_1',
    provider_id: 'prv_exampledepot',
    occurred_at: PROVIDER_OCCURRED_AT,
    status: 'healthy',
    error_message: null,
    ...overrides,
  };
}

describe('api-gateway provider latency (#649)', () => {
  describe('latencyOf', () => {
    it('reads numeric latency from metadata.latency_ms, including 0', () => {
      expect(latencyOf(makeProviderRow({ metadata: { latency_ms: 120 } }))).toBe(120);
      expect(latencyOf(makeProviderRow({ metadata: { latency_ms: 0 } }))).toBe(0);
    });

    it('returns null when row, metadata, or metadata.latency_ms is absent or invalid', () => {
      expect(latencyOf(null)).toBeNull();
      expect(latencyOf(undefined)).toBeNull();
      expect(latencyOf(makeProviderRow())).toBeNull();
      expect(latencyOf(makeProviderRow({ metadata: null }))).toBeNull();
      expect(latencyOf(makeProviderRow({ metadata: {} }))).toBeNull();
      expect(latencyOf(makeProviderRow({ metadata: { latency_ms: null } }))).toBeNull();
      expect(latencyOf(makeProviderRow({ metadata: { latency_ms: Number.NaN } }))).toBeNull();
      expect(latencyOf(makeProviderRow({ metadata: { latency_ms: -10 } }))).toBeNull();
    });

    it('ignores a top-level latency_ms field when metadata.latency_ms is missing', () => {
      const topLevelOnly = {
        ...makeProviderRow(),
        latency_ms: 450,
      } as ProviderHealthRow;
      expect(latencyOf(topLevelOnly)).toBeNull();

      const withCanonical = {
        ...makeProviderRow({ metadata: { latency_ms: 185 } }),
        latency_ms: 999,
      } as ProviderHealthRow;
      expect(latencyOf(withCanonical)).toBe(185);
    });
  });

  describe('LatencyTab missing-data and canonical metadata states', () => {
    let providerHealthRows: Array<Record<string, unknown>> = [];
    let listResourceSpy: { mockRestore: () => void } | null = null;
    let resolveSettingsSpy: { mockRestore: () => void } | null = null;

    beforeEach(() => {
      providerHealthRows = [];
      localStorage.clear();
      vi.stubEnv('VITE_USE_SEED', 'true');
      vi.stubEnv('VITE_SUPABASE_URL', '');
      vi.stubEnv('VITE_SUPABASE_ANON_KEY', '');

      listResourceSpy = vi.spyOn(api, 'ui_list_resource_v1').mockImplementation(async (resource) => {
        if (resource === 'api_gateway_observability') {
          return {
            rows: [
              {
                id: 'cal_latency_test_1',
                request_id: 'req_latency_test_1',
                method: 'POST',
                path: '/v1/shipments',
                status_code: 200,
                duration_ms: 200,
                source_id: 'src_latency_test',
                source_label: 'Latency test source',
                route_id: 'rt_latency_test',
                route_pack_id: 'rpk_public_v1',
                occurred_at: CALL_OCCURRED_AT,
                response_size_bytes: 256,
              },
            ],
            total: 1,
            page: 0,
            page_size: 50,
          } as never;
        }
        if (resource === 'provider_health_logs') {
          return {
            rows: [...providerHealthRows],
            total: providerHealthRows.length,
            page: 0,
            page_size: 50,
          } as never;
        }
        return { rows: [], total: 0, page: 0, page_size: 50 } as never;
      });

      resolveSettingsSpy = vi.spyOn(api, 'resolveSettings').mockImplementation(async (category, scope) => {
        const valueByCategory: Record<string, Record<string, unknown>> = {
          api_gateway_thresholds: {
            usage_pct_warn: 80,
            latency_band_good_boundary_ms: 300,
            latency_band_warn_ms: 900,
            latency_band_danger_ms: 2000,
            latency_p95_warn_ms: 900,
            latency_p95_danger_ms: 2000,
            error_rate_warn_pct: 2,
            error_rate_danger_pct: 5,
            rate_limited_warn_count: 3,
            rate_limited_danger_count: 10,
            downstream_dominance_pct: 30,
            provider_health_correlation_window_ms: 1800000,
            kpi_window_ms: 3600000,
            default_rate_limit_per_min: 60,
          },
          live_tail_policy: {
            decisions_buffer_size: 50,
            api_gateway_buffer_size: 250,
            api_gateway_synthesizer_interval_ms: 2000,
          },
        };
        return {
          category,
          scope,
          value: valueByCategory[category] ?? {},
          resolved_from: 'global',
          ladder_path: [],
          settings_id: `settings_${category}`,
          settings_version_id: `settings_version_${category}`,
        } as never;
      });
    });

    afterEach(() => {
      listResourceSpy?.mockRestore();
      listResourceSpy = null;
      resolveSettingsSpy?.mockRestore();
      resolveSettingsSpy = null;
      vi.unstubAllEnvs();
    });

    async function openLatencyTab(): Promise<HTMLElement> {
      renderWithProviders(<ApiGatewayModule />, { capabilities: ['all'] });
      await waitFor(() => {
        expect(screen.getByTestId('api-gateway-filter-bar')).toBeInTheDocument();
      });
      const allRangeBtn = document.querySelector('[data-range="all"]') as HTMLButtonElement;
      expect(allRangeBtn).not.toBeNull();
      fireEvent.click(allRangeBtn);

      await waitFor(() => {
        expect(document.querySelector('.dt__table tbody tr')).not.toBeNull();
      });
      fireEvent.click(document.querySelector('.dt__table tbody tr') as HTMLTableRowElement);

      const drawer = await screen.findByTestId('api-gateway-drawer-body');
      fireEvent.click(within(drawer).getByRole('tab', { name: 'Latency' }));
      return screen.findByTestId('api-gateway-drawer-latency-tab');
    }

    it('renders provider latency breakdown and value from metadata.latency_ms', async () => {
      providerHealthRows = [makeProviderRow({ metadata: { latency_ms: 120 } })];
      const latencyTab = await openLatencyTab();

      expect(within(latencyTab).queryByTestId('api-gateway-drawer-latency-missing')).toBeNull();
      expect(within(latencyTab).getByText('Gateway · 80ms (40%)')).toBeInTheDocument();
      expect(within(latencyTab).getByText('Provider time · 120ms (60%)')).toBeInTheDocument();
      const latencyRow = within(latencyTab).getByText('Latency').closest('.kvgrid__row');
      expect(latencyRow?.querySelector('.kvgrid__val')?.textContent).toBe('120ms');
    });

    it('renders the missing-data state instead of zero when metadata.latency_ms is absent', async () => {
      providerHealthRows = [
        {
          ...makeProviderRow(),
          latency_ms: 450,
        },
      ];
      const latencyTab = await openLatencyTab();

      const missingHint = within(latencyTab).getByTestId('api-gateway-drawer-latency-missing');
      expect(missingHint).toHaveTextContent('Provider latency is not recorded for this request.');
      expect(within(latencyTab).queryByText(/Provider time · 0ms/)).toBeNull();
      expect(within(latencyTab).queryByText(/450ms/)).toBeNull();
      expect(within(latencyTab).getByText('prv_exampledepot')).toBeInTheDocument();
      const latencyRow = within(latencyTab).getByText('Latency').closest('.kvgrid__row');
      expect(latencyRow?.querySelector('.kvgrid__val')?.textContent).toBe('—');
    });
  });
});
