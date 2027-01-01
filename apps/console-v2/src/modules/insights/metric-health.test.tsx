import { fireEvent, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderWithProviders } from '@/test/render';
import { MetricHealthModule } from './metric-health';
import * as supabase from '@/lib/supabase';
import en from '@/lib/seed-raw/i18n/areas/en/insights-metrics';
import ar from '@/lib/seed-raw/i18n/areas/ar/insights-metrics';

const row = {
  organization_id: 'org-a',
  metric_key: 'request_latency',
  resource_key: null,
  window_start: '2026-12-30T09:00:00Z',
  window_end: '2026-12-30T10:00:00Z',
  sample_count: 12,
  p50: 120,
  p95: 780,
  p99: 900,
  avg_value: 200,
  max_value: 900,
  error_rate: 0.01,
  alert_severity: 'warning' as const,
};

const tenant = {
  user: { id: 'reader-a', access_scope_type: 'tenant' as const, organization_id: row.organization_id },
  scope: {},
  capabilities: ['observability.read'],
};

const platform = {
  ...tenant,
  user: { id: 'owner', access_scope_type: 'platform' as const, organization_id: 'home' },
};

describe('metric health owner drilldowns', () => {
  afterEach(() => vi.restoreAllMocks());

  it('renders an English rollup and opens a tenant-safe detail drawer', async () => {
    const rpc = vi.spyOn(supabase, 'rpc').mockResolvedValue([row]);
    renderWithProviders(<MetricHealthModule />, { identity: tenant, locale: 'en' });
    expect(await screen.findByText(en.insightsMetrics.columns.metric)).toBeInTheDocument();
    expect(rpc).toHaveBeenCalledWith('get_ops_metric_owner_rollups_v1', {
      p_metric_key: null,
      p_organization_id: row.organization_id,
      p_window_minutes: 60,
    });
    expect(screen.getByRole('heading', { level: 1, name: 'Metric health' })).toBeVisible();
    fireEvent.click(await screen.findByText('request_latency'));
    expect(await screen.findByTestId('metric-health-drawer')).toHaveTextContent('P50 / P95 / P99');
    expect(screen.getByTestId('metric-health-drawer')).toHaveTextContent('org-a');
    expect(screen.getByRole('dialog')).toHaveAttribute('data-state', 'open');
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('keeps each resource distinct in the table and detail drawer', async () => {
    const usage = { ...row, metric_key: 'tenant_resource_usage' };
    const rpc = vi.spyOn(supabase, 'rpc').mockResolvedValue([
      { ...usage, resource_key: 'users.active' },
      { ...usage, resource_key: 'drivers.active', alert_severity: 'critical' },
    ]);
    renderWithProviders(<MetricHealthModule />, { identity: platform, locale: 'en' });
    expect(await screen.findByText('tenant_resource_usage / users.active')).toBeInTheDocument();
    expect(rpc).toHaveBeenCalledWith(
      'get_ops_metric_owner_rollups_v1',
      expect.objectContaining({ p_organization_id: null }),
    );
    fireEvent.click(screen.getByText('tenant_resource_usage / drivers.active'));
    expect(screen.getByTestId('metric-health-drawer')).toHaveTextContent('drivers.active');
  });

  it('keeps the operational copy in Arabic', async () => {
    vi.spyOn(supabase, 'rpc').mockResolvedValue([row]);
    renderWithProviders(<MetricHealthModule />, { identity: tenant, locale: 'ar' });
    expect(await screen.findByText(ar.insightsMetrics.columns.metric)).toBeInTheDocument();
    expect(document.documentElement.dir).toBe('rtl');
    expect(screen.getByText(row.metric_key).tagName).toBe('BDI');
    expect(screen.getByTestId('metric-health-page')).toHaveTextContent(ar.insightsMetrics.alert.warning);
  });

  it('fails closed when observability access is missing', () => {
    const rpc = vi.spyOn(supabase, 'rpc');
    renderWithProviders(<MetricHealthModule />, { capabilities: [], locale: 'en' });
    expect(screen.getByText(en.insightsMetrics.states.denied)).toBeInTheDocument();
    expect(rpc).not.toHaveBeenCalled();
  });

  it.each(['client', 'sender'] as const)('blocks %s scope even with the capability', (scope) => {
    const rpc = vi.spyOn(supabase, 'rpc');
    renderWithProviders(<MetricHealthModule />, {
      identity: {
        ...tenant,
        user: { ...tenant.user, access_scope_type: scope, access_scope_id: 'restricted' },
      },
    });
    expect(screen.getByText(en.insightsMetrics.states.denied)).toBeVisible();
    expect(rpc).not.toHaveBeenCalled();
  });

  it('keeps two readers of the same organization on separate query results', async () => {
    const rpc = vi.spyOn(supabase, 'rpc').mockResolvedValueOnce([row]).mockResolvedValueOnce([]);
    const first = renderWithProviders(<MetricHealthModule />, { identity: tenant });
    expect(await screen.findByText(row.metric_key)).toBeVisible();
    first.unmount();
    renderWithProviders(<MetricHealthModule />, {
      identity: { ...tenant, user: { ...tenant.user, id: 'reader-b' } },
      queryClient: first.queryClient,
    });
    expect(screen.queryByText(row.metric_key)).not.toBeInTheDocument();
    expect(await screen.findByText(en.insightsMetrics.states.empty)).toBeVisible();
    expect(rpc).toHaveBeenCalledTimes(2);
  });

  it('pins a platform user to the switched organization and rejects mixed responses', async () => {
    const rpc = vi.spyOn(supabase, 'rpc').mockResolvedValue([row, { ...row, organization_id: null }]);
    renderWithProviders(<MetricHealthModule />, {
      identity: { ...platform, scope: { tenant: { id: row.organization_id, rank: 2 } } },
    });
    expect(rpc).toHaveBeenCalledWith(
      'get_ops_metric_owner_rollups_v1',
      expect.objectContaining({ p_organization_id: row.organization_id }),
    );
    expect(await screen.findByText(en.insightsMetrics.states.error)).toBeVisible();
    expect(screen.queryByText(row.metric_key)).not.toBeInTheDocument();
  });

  it('never widens a support visit to the platform, even when the server denies access', async () => {
    const rpc = vi.spyOn(supabase, 'rpc').mockRejectedValue({ code: '42501' });
    renderWithProviders(<MetricHealthModule />, {
      identity: {
        ...platform,
        supportSession: {
          id: 'visit',
          organization_id: row.organization_id,
          organization_name: 'Example',
          expires_at: '2030-01-01T00:00:00Z',
          allow_changes: false,
        },
      },
    });
    expect(rpc).toHaveBeenCalledWith(
      'get_ops_metric_owner_rollups_v1',
      expect.objectContaining({ p_organization_id: row.organization_id }),
    );
    expect(await screen.findByText(en.insightsMetrics.states.denied)).toBeVisible();
  });
});
