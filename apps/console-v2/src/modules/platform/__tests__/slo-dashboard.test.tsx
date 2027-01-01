import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { renderWithProviders } from '@/test/render';
import { SloDashboardModule } from '@/modules/platform/slo-dashboard';
import { SERVICES, buildSloServiceState, windows } from '../slo-service-state';
import * as api from '@/lib/api';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

beforeEach(() => {
  if (globalThis.localStorage) return;
  const values = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, String(value)),
    removeItem: (key: string) => values.delete(key),
    clear: () => values.clear(),
  });
});

describe('SloDashboardModule', () => {
  const identity = {
    user: { access_scope_type: 'platform' as const },
    capabilities: ['observability.read'],
  };
  const now = Date.parse('2026-12-30T12:00:00Z');
  const service = SERVICES.find((s) => s.id === 'api-ingress')!;
  const latest = { id: 'one', sampled_at: new Date(now).toISOString(), success: true };
  const summary = { service_id: service.id, samples: [latest], failures: { 3600: 0, 300: 0, 2592000: 0 } };
  const fire = {
    service_id: service.id,
    alert_kind: 'fast_page',
    event_type: 'fire' as const,
    state: 'firing' as const,
    occurred_at: latest.sampled_at,
  };

  it('uses both aligned windows and the most recent fire or recovery', () => {
    const failed = {
      ...summary,
      samples: [{ ...latest, success: false }],
      failures: { 3600: 1, 300: 1, 2592000: 100 },
    };
    const state = buildSloServiceState(service, failed, [], 'fast_page', now);
    expect(state.state).toBe('outage');
    expect(state.burnRate).toBeCloseTo(1000 / 120);
    expect(state.shortBurnRate).toBeCloseTo(100);
    expect(state.errorBudgetRemaining).toBe(0);
    expect(buildSloServiceState(service, summary, [], 'fast_page', now).state).toBe('healthy');
    expect(buildSloServiceState(service, summary, [fire], 'fast_page', now).state).toBe('outage');
    const recovery = { ...fire, event_type: 'recovery' as const, state: 'ok' as const };
    expect(buildSloServiceState(service, summary, [recovery], 'fast_page', now).state).toBe('recovering');
  });

  it('rejects stale, future and off-grid reads even if the response reported complete coverage', () => {
    for (const delta of [30000, -30000, 1]) {
      const samples = [{ ...latest, sampled_at: new Date(now + delta).toISOString() }];
      const state = buildSloServiceState(service, { ...summary, samples }, [fire], 'fast_page', now);
      expect(state.state).toBe('unavailable');
      expect(state.errorBudgetRemaining).toBeNull();
    }
  });

  it('treats gaps independently for each burn window and budget', () => {
    for (const failures of [
      { 3600: 0, 300: null },
      { 3600: null, 300: 0 },
      { 3600: null, 300: null },
    ]) {
      const state = buildSloServiceState(service, { ...summary, failures }, [fire], 'fast_page', now);
      expect(state.state).toBe('unavailable');
      expect(state.errorBudgetRemaining).toBeNull();
    }
    const partial = { ...summary, failures: { 3600: 0, 300: 0, 2592000: null } };
    expect(buildSloServiceState(service, partial, [], 'fast_page', now)).toMatchObject({
      state: 'healthy',
      errorBudgetRemaining: null,
    });
    expect(buildSloServiceState(service, undefined, [], 'slow_ticket', now).state).toBe('unavailable');
  });

  it('keeps one failed 30s slot against 30 days on both burn tabs', async () => {
    const read = vi.spyOn(api, 'ui_slo_windows_v1');
    vi.spyOn(Date, 'now').mockReturnValue(now);
    renderWithProviders(<SloDashboardModule />, { identity, locale: 'en' });
    const card = () => screen.getByRole('button', { name: /api-ingress/ });
    await screen.findByTestId('slo-state-api-ingress');
    expect(card()).toHaveTextContent('98.84%');
    expect(card()).toHaveTextContent('8.3× / 100×');
    fireEvent.mouseDown(screen.getByRole('tab', { name: /Slow burn/ }), { button: 0 });
    expect(screen.getByRole('tab', { selected: true })).toHaveTextContent('Slow burn');
    expect(card()).toHaveTextContent('98.84%');
    expect(card()).toHaveTextContent('0.1× / 1.4×');
    expect(read).toHaveBeenCalledExactlyOnceWith(windows);
    expect(windows.find((row) => row.id === service.id)?.spans).toEqual([2592000, 3600, 300, 259200, 21600]);
  });

  it('shows an outage and recovery from the English dashboard fixtures', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(now);
    renderWithProviders(<SloDashboardModule />, { identity, locale: 'en' });
    expect(await screen.findByTestId('slo-state-supabase-auth')).toHaveTextContent('Outage');
    expect(screen.getByTestId('slo-state-edge-api-gateway')).toHaveTextContent('Recovering');
  });

  it('renders service cards, burn-rate tabs, drilldown history, and Arabic RTL copy', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(now);
    vi.spyOn(api, 'ui_slo_windows_v1').mockResolvedValue([
      { ...summary, samples: [{ ...latest, latency_ms: 120 }], failures: {} },
    ]);
    renderWithProviders(<SloDashboardModule />, { identity, locale: 'ar' });
    const grid = await screen.findByTestId('slo-service-grid');
    expect(screen.getByTestId('slo-state-api-ingress')).toHaveTextContent('غير متاح');
    expect(document.documentElement.dir).toBe('rtl');
    expect(within(grid).getAllByRole('button').length).toBeGreaterThanOrEqual(7);
    expect(screen.getByRole('tab', { name: /استهلاك بطيء/i })).toBeInTheDocument();
    fireEvent.click(within(grid).getByRole('button', { name: /api-ingress/i }));
    await waitFor(() => expect(screen.getByTestId('slo-service-detail')).toBeInTheDocument());
    expect(screen.getByText('120 مللي ثانية')).toBeInTheDocument();
  });

  it.each([
    { access_scope_type: 'tenant' as const, capabilities: ['observability.read'] },
    { access_scope_type: 'platform' as const, capabilities: [] },
  ])(
    'denies unauthorized $access_scope_type users before telemetry reads',
    async ({ access_scope_type, capabilities }) => {
      const read = vi.spyOn(api, 'ui_slo_windows_v1');
      const listSpy = vi.spyOn(api, 'ui_list_resource_complete');
      renderWithProviders(<SloDashboardModule />, {
        identity: { user: { access_scope_type }, capabilities },
        locale: 'en',
      });
      expect(await screen.findByText(/Only System Owners/i)).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Refresh telemetry' })).not.toBeInTheDocument();
      expect(read).not.toHaveBeenCalled();
      expect(listSpy).not.toHaveBeenCalled();
    },
  );
});
