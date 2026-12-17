import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen, within } from '@testing-library/react';
import { createClient } from '@supabase/supabase-js';
import { renderWithProviders } from '@/test/render';
import { WorkCountsStrip } from '@/modules/dashboard';
import * as api from '@/lib/api';
import * as supabase from '@/lib/supabase';
import * as router from '@/hooks/useScopedSearch';
import en from '@/lib/seed-raw/i18n/areas/en/dashboard';
import ar from '@/lib/seed-raw/i18n/areas/ar/dashboard';

const at = '2026-03-01T22:00:00.000Z';
const registry = {
  route_plans: { capability_read: 'route_plans.read' },
  shipments: { capability_read: 'shipments.read' },
  route_runs: { capability_read: 'routes.read' },
  dispatch_exception_review: { capability_read: 'tasks.read' },
  settlement_batches: { capability_read: 'settlements.read', filters: [{ key: 'status', op: 'eq' }] },
  cod_entries: { capability_read: 'cod.read', filters: [{ key: 'needs_reconciliation', op: 'eq' }] },
};
const dispatch = ['pickups.read', 'route_plans.read', 'shipments.read', 'routes.read', 'tasks.read'];
const finance = ['settlements.read', 'cod.read'];

function setup(work?: string, denied?: string) {
  vi.setSystemTime(new Date(at));
  vi.spyOn(router, 'useScopedSearch').mockReturnValue({ work, at });
  const routes = [
    '/finance/settlements',
    '/finance/cod',
    '/operate/dispatch',
    '/operate/pickups',
    '/operate/route-plans',
    '/operate/exceptions',
  ];
  vi.spyOn(api, 'getNavigation').mockReturnValue({
    app: 'console',
    groups: [
      {
        id: 'operate',
        label: 'Operate',
        items: routes.map((route) => ({
          key: route,
          label: route,
          icon: 'box',
          route,
          capability: null,
        })),
      },
    ],
  });
  vi.spyOn(api, 'getReadRegistry').mockReturnValue(registry);
  const requests: { url: URL; method: string; body: unknown }[] = [];
  const client = createClient('https://example.invalid', 'synthetic', {
    db: { schema: 'api' },
    accessToken: async () => null,
    global: {
      fetch: async (input, init) => {
        const url = new URL(String(input));
        const method = init?.method ?? 'GET';
        requests.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : null });
        const reply = (value: unknown) =>
          new Response(JSON.stringify(value), { headers: { 'Content-Type': 'application/json' } });
        const name = url.pathname.split('/').pop();
        if (name === denied)
          return new Response(
            JSON.stringify({
              message: 'synthetic refusal',
              code: '42501',
              details: null,
              hint: null,
            }),
            { status: 403, headers: { 'Content-Type': 'application/json' } },
          );
        if (name === 'ui_me_v1') return reply({ timezone: 'Asia/Riyadh' });
        if (name === 'ui_resource_metrics_v1') return reply({ total: 7 });
        if (name === 'ui_cod_to_reconcile_count_v1') return reply(0);
        if (name === 'ui_list_resource_v1') return reply({ total: 7, items: [{ id: 'SAMPLE-31' }] });
        if (name !== 'ui_route_plan_delivery_wave_candidates_v1')
          throw new Error('Unexpected dashboard read');
        const count = 13;
        const rows =
          url.searchParams.get('select') === 'sequence_order'
            ? [{ sequence_order: 1 }]
            : [{ tracking_number: 'SAMPLE-12' }];
        return new Response(JSON.stringify(rows), {
          headers: { 'Content-Range': '0-0/' + count, 'Content-Type': 'application/json' },
        });
      },
    },
  });
  vi.spyOn(supabase, 'getSupabaseClient').mockReturnValue(client);
  return requests;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  localStorage.clear();
});

describe.each(['en', 'ar'] as const)('dashboard queues in %s', (locale) => {
  const copy = { en, ar }[locale].dashboard.work;
  it('counts eligible shipments for the tenant day and open exceptions', async () => {
    const calls = setup();
    renderWithProviders(<WorkCountsStrip />, {
      locale,
      identity: { user: { access_scope_type: 'tenant' }, capabilities: dispatch },
    });
    const links = within(await screen.findByTestId('dashboard-work-counts')).getAllByRole('link');
    expect(links).toHaveLength(2);
    for (const [index, key] of (['unassigned', 'exceptions'] as const).entries()) {
      expect(links[index]).toHaveTextContent(copy[key]);
      expect(links[index]).toHaveTextContent(new Intl.NumberFormat(locale).format([13, 7][index]!));
      expect(links[index]).toHaveAttribute('href', expect.stringContaining('/?work=' + key + '&'));
    }
    expect(links[0]).toHaveAttribute('href', expect.stringContaining('&at=' + encodeURIComponent(at)));
    expect(calls).toHaveLength(3);
    const call = (name: string) => calls.find((row) => row.url.pathname.endsWith('/' + name))!;
    expect(call('ui_route_plan_delivery_wave_candidates_v1')).toMatchObject({
      method: 'POST',
      body: { p_input: { planned_date: '2026-03-02', inputs: { wave_selection: {} } } },
    });
    expect(call('ui_resource_metrics_v1').body).toEqual({
      p_resource: 'dispatch_exception_review',
      p_filters: {},
      p_columns: [null],
    });
  });

  it('uses the locked list and a readable reconciliation zero for finance', async () => {
    const calls = setup('settlements');
    renderWithProviders(<WorkCountsStrip />, {
      locale,
      identity: { user: { access_scope_type: 'tenant' }, capabilities: finance },
    });
    const links = within(await screen.findByTestId('dashboard-work-counts')).getAllByRole('link');
    expect(links).toHaveLength(2);
    expect(links[0]).toHaveTextContent(copy.settlements);
    expect(links[1]).toHaveTextContent(copy.cod);
    expect(screen.getByText('SAMPLE-31')).toBeInTheDocument();
    expect(calls).toHaveLength(2);
    expect(calls.find((row) => row.url.pathname.endsWith('/ui_list_resource_v1'))?.body).toMatchObject({
      p_resource: 'settlement_batches',
      p_filters: { status: 'locked' },
    });
    expect(calls.some((row) => row.url.pathname.endsWith('/ui_cod_to_reconcile_count_v1'))).toBe(true);
  });
});

it('does not substitute an unfiltered total for an unavailable pickup queue', async () => {
  const calls = setup('pickups');
  renderWithProviders(<WorkCountsStrip />, {
    identity: { user: { access_scope_type: 'tenant' }, capabilities: ['shipments.read'] },
  });
  expect(await screen.findByTestId('dashboard-work-view-only')).toBeInTheDocument();
  expect(calls).toEqual([]);
});

it('keeps a readable zero when the other count fails without exposing the refusal', async () => {
  setup(undefined, 'ui_resource_metrics_v1');
  renderWithProviders(<WorkCountsStrip />, {
    locale: 'en',
    identity: { user: { access_scope_type: 'tenant' }, capabilities: finance },
  });
  const link = within(await screen.findByTestId('dashboard-work-counts')).getByRole('link');
  expect(link).toHaveTextContent(en.dashboard.work.cod);
  expect(link).toHaveTextContent('0');
  expect(screen.getByRole('status')).toHaveTextContent(en.dashboard.work.unavailable);
  expect(screen.queryByText(/synthetic refusal/)).toBeNull();
});

it('does not follow a forged or out-of-scope queue link', async () => {
  const calls = setup('cod');
  vi.spyOn(api, 'getReadRegistry').mockReturnValue({
    ...registry,
    cod_entries: { ...registry.cod_entries, read_scope_types: ['tenant'] },
  });
  renderWithProviders(<WorkCountsStrip />, {
    identity: {
      user: { access_scope_type: 'client', access_scope_id: 'client' },
      capabilities: ['cod.read'],
    },
  });
  expect(await screen.findByTestId('dashboard-work-view-only')).toBeInTheDocument();
  expect(calls).toEqual([]);
});

it('opens a bounded page of the same delivery candidates', async () => {
  const calls = setup('unassigned');
  renderWithProviders(<WorkCountsStrip />, {
    identity: { user: { access_scope_type: 'tenant' }, capabilities: dispatch },
  });
  expect(await screen.findByText('SAMPLE-12')).toBeInTheDocument();
  const candidate = calls.find((row) =>
    row.url.pathname.endsWith('/ui_route_plan_delivery_wave_candidates_v1'),
  )!;
  expect(candidate.body).toEqual({ p_input: { planned_date: '2026-03-02', inputs: { wave_selection: {} } } });
  expect(candidate.url.searchParams.get('offset')).toBe('0');
  expect(Number(candidate.url.searchParams.get('limit'))).toBeGreaterThan(0);
  expect(candidate.url.searchParams.get('order')).toBe('sequence_order.asc');
});
