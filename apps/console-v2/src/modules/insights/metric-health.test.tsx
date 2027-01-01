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

describe('metric health owner drilldowns', () => {
  afterEach(() => vi.restoreAllMocks());

  it('renders an English rollup and opens a tenant-safe detail drawer', async () => {
    vi.spyOn(supabase, 'rpc').mockResolvedValue([row]);
    renderWithProviders(<MetricHealthModule />, { capabilities: ['observability.read'], locale: 'en' });
    expect(await screen.findByText(en.insightsMetrics.columns.metric)).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1, name: 'Metric health' })).toBeVisible();
    fireEvent.click(await screen.findByText('request_latency'));
    expect(await screen.findByTestId('metric-health-drawer')).toHaveTextContent('P50 / P95 / P99');
    expect(screen.getByTestId('metric-health-drawer')).toHaveTextContent('org-a');
  });

  it('keeps each resource distinct in the table and detail drawer', async () => {
    const usage = { ...row, metric_key: 'tenant_resource_usage' };
    vi.spyOn(supabase, 'rpc').mockResolvedValue([
      { ...usage, resource_key: 'users.active' },
      { ...usage, resource_key: 'drivers.active', alert_severity: 'critical' },
    ]);
    renderWithProviders(<MetricHealthModule />, { capabilities: ['observability.read'], locale: 'en' });
    expect(await screen.findByText('tenant_resource_usage / users.active')).toBeInTheDocument();
    fireEvent.click(screen.getByText('tenant_resource_usage / drivers.active'));
    expect(screen.getByTestId('metric-health-drawer')).toHaveTextContent('drivers.active');
  });

  it('keeps the operational copy in Arabic', async () => {
    vi.spyOn(supabase, 'rpc').mockResolvedValue([row]);
    renderWithProviders(<MetricHealthModule />, { capabilities: ['observability.read'], locale: 'ar' });
    expect(await screen.findByText(ar.insightsMetrics.columns.metric)).toBeInTheDocument();
    expect(screen.getByTestId('metric-health-page')).toHaveTextContent(ar.insightsMetrics.alert.warning);
  });

  it('fails closed when observability access is missing', () => {
    renderWithProviders(<MetricHealthModule />, { capabilities: [], locale: 'en' });
    expect(screen.getByText(en.insightsMetrics.states.denied)).toBeInTheDocument();
  });
});
