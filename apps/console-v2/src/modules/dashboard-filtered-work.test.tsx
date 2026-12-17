import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen, within } from '@testing-library/react';
import roles from '../../../../config/dev/sweep-roles.json';
import { createClient } from '@supabase/supabase-js';
import { renderWithProviders } from '@/test/render';
import { WorkCountsStrip } from '@/modules/dashboard';
import * as api from '@/lib/api';
import * as supabase from '@/lib/supabase';
import * as router from '@/hooks/useScopedSearch';
import en from '@/lib/seed-raw/i18n/areas/en/dashboard';
import ar from '@/lib/seed-raw/i18n/areas/ar/dashboard';

const at = '2026-03-01T22:00:00.000Z';
const due = '2026-03-01T21:30:00+00:00';
const id = '12345678-1234-4123-8123-123456789abc';
const registry = {
  route_plans: { capability_read: 'route_plans.read' },
  shipments: { capability_read: 'shipments.read' },
  route_runs: { capability_read: 'routes.read' },
  dispatch_exception_review: { capability_read: 'tasks.read' },
  settlement_batches: { capability_read: 'settlements.read', filters: [{ key: 'status', op: 'eq' }] },
  cod_entries: { capability_read: 'cod.read', filters: [{ key: 'needs_reconciliation', op: 'eq' }] },
};
const dispatch = ['pickups.read', 'route_plans.read', 'shipments.read', 'routes.read', 'tasks.read'];
const finance = roles.finance_viewer.required;

function setup(
  work?: string,
  denied?: string,
  offset = 0,
  options: { zone?: string | null; items?: Record<string, unknown>[] } = {},
) {
  vi.setSystemTime(new Date(at));
  vi.spyOn(router, 'useScopedSearch').mockReturnValue({ work, at, offset, tenant: 'other', timeZone: 'UTC' });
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
              message: 'synthetic refusal shipments.read routes.read',
              code: '42501',
              details: null,
              hint: null,
            }),
            { status: 403, headers: { 'Content-Type': 'application/json' } },
          );
        if (name === 'ui_me_v1')
          return reply({ timezone: options.zone === undefined ? 'Asia/Riyadh' : options.zone });
        if (name === 'ui_dispatch_queue_v1') {
          const args = JSON.parse(String(init?.body));
          const pickup = args.p_queue === 'pickups_due_today';
          const total = pickup ? 26 : 1;
          const row = {
            id,
            due_at: due,
            tracking_number: pickup ? 'PICK-' + args.p_offset : null,
            status: pickup ? 'assigned' : 'in_progress',
          };
          return reply({ total, items: args.p_limit && args.p_offset < total ? [row] : [] });
        }
        if (name === 'ui_resource_metrics_v1') return reply({ total: 7 });
        if (name === 'ui_cod_to_reconcile_count_v1') return reply(0);
        if (name === 'ui_list_resource_v1') {
          const items = options.items ?? [{ id: 'SAMPLE-31' }];
          return reply({ total: options.items ? offset + items.length : 7, items });
        }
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
    expect(links).toHaveLength(4);
    for (const [index, key] of (['unassigned', 'exceptions', 'pickups', 'late'] as const).entries()) {
      expect(links[index]).toHaveTextContent(copy[key]);
      expect(links[index]).toHaveTextContent(new Intl.NumberFormat(locale).format([13, 7, 26, 1][index]!));
      expect(links[index]).toHaveAttribute('href', expect.stringContaining('/?work=' + key + '&'));
    }
    expect(links[0]).toHaveAttribute('href', expect.stringContaining('&at=' + encodeURIComponent(at)));
    expect(calls).toHaveLength(5);
    for (const tile of links.slice(2)) {
      expect(tile).toHaveAttribute('href', expect.stringContaining('&at=' + encodeURIComponent(at)));
    }
    expect(
      calls.filter(({ url }) => url.pathname.endsWith('/ui_dispatch_queue_v1')).map(({ body }) => body),
    ).toEqual([
      { p_queue: 'pickups_due_today', p_as_of: at, p_time_zone: 'Asia/Riyadh' },
      { p_queue: 'late_routes', p_as_of: at },
    ]);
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

  it('keeps the tenant day and offset for a pickup-only reader', async () => {
    const calls = setup('pickups', undefined, 25);
    vi.setSystemTime(new Date('2026-03-03T00:00:00Z'));
    renderWithProviders(<WorkCountsStrip />, {
      locale,
      identity: { user: { access_scope_type: 'tenant' }, capabilities: ['pickups.read', 'shipments.read'] },
    });
    const list = await screen.findByRole('region', { name: copy.pickups });
    expect(list).toHaveTextContent('PICK-25');
    expect(list.querySelector('time')).toHaveAttribute('datetime', due);
    expect(list.querySelector('time')).toHaveTextContent(
      new Intl.DateTimeFormat(locale, {
        timeZone: 'Asia/Riyadh',
        calendar: 'gregory',
        hour12: true,
        dateStyle: 'medium',
        timeStyle: 'short',
      }).format(new Date(due)),
    );
    expect(within(list).getByText(copy.previous)).toHaveAttribute(
      'href',
      '?work=pickups&at=' + encodeURIComponent(at) + '&offset=0',
    );
    expect(within(list).queryByText(copy.next)).toBeNull();
    expect(calls.map(({ url }) => url.pathname.split('/').pop())).toEqual([
      'ui_me_v1',
      'ui_dispatch_queue_v1',
    ]);
    expect(calls[1]?.body).toEqual({
      p_queue: 'pickups_due_today',
      p_as_of: at,
      p_time_zone: 'Asia/Riyadh',
      p_limit: 25,
      p_offset: 25,
    });
  });

  it('reads assigned late routes without requiring write access or a second list', async () => {
    const calls = setup('late');
    renderWithProviders(<WorkCountsStrip />, {
      locale,
      identity: { user: { access_scope_type: 'tenant' }, capabilities: ['routes.read'] },
    });
    const list = await screen.findByRole('region', { name: copy.late });
    expect(list).toHaveTextContent('REF-12349ABC');
    expect(list.textContent?.includes(id)).toBe(false);
    expect(list.querySelector('time')).toHaveAttribute('datetime', due);
    expect(
      calls.filter(({ url }) => url.pathname.endsWith('/ui_dispatch_queue_v1')).map(({ body }) => body),
    ).toEqual([{ p_queue: 'late_routes', p_as_of: at, p_limit: 25, p_offset: 0 }]);
    expect(calls.some(({ url }) => url.pathname.endsWith('/ui_list_resource_v1'))).toBe(false);
  });

  it('limits the sweep dispatcher to accessible destinations with the supplied registry', async () => {
    const calls = setup('pickups');
    renderWithProviders(<WorkCountsStrip />, {
      locale,
      identity: { user: { access_scope_type: 'tenant' }, capabilities: roles.dispatcher.required },
    });
    const links = within(await screen.findByTestId('dashboard-work-counts')).getAllByRole('link');
    expect(links).toHaveLength(2);
    expect(links[0]).toHaveTextContent(copy.unassigned);
    expect(links[1]).toHaveTextContent(copy.late);
    expect(
      calls.filter(({ url }) => url.pathname.endsWith('/ui_dispatch_queue_v1')).map(({ body }) => body),
    ).toEqual([{ p_queue: 'late_routes', p_as_of: at }]);
  });

  it.each([
    ['cod', 'collected_at', finance],
    ['settlements', 'created_at', finance],
    ['exceptions', 'sla_due_at', ['shipments.read', 'tasks.read']],
  ] as const)(
    'shows the organization day for %s without cutoff queues',
    async (work, field, capabilities) => {
      const calls = setup(work, undefined, 50, { items: [{ id: 'ROW-50', [field]: due }] });
      renderWithProviders(<WorkCountsStrip />, {
        locale,
        identity: { user: { access_scope_type: 'tenant' }, capabilities: [...capabilities] },
      });
      const list = await screen.findByRole('region', { name: copy[work] });
      const time = list.querySelector('time');
      expect(time).toHaveAttribute('datetime', due);
      expect(time).toHaveTextContent(
        new Intl.DateTimeFormat(locale, {
          timeZone: 'Asia/Riyadh',
          calendar: 'gregory',
          hour12: true,
          dateStyle: 'medium',
          timeStyle: 'short',
        }).format(new Date(due)),
      );
      expect(within(list).getByText(copy.previous)).toHaveAttribute('href', '?work=' + work + '&offset=25');
      const link = within(screen.getByTestId('dashboard-work-counts')).getByText(copy[work]).closest('a');
      expect(link).toHaveTextContent(new Intl.NumberFormat(locale).format(51));
      expect(calls.filter(({ url }) => url.pathname.endsWith('/ui_me_v1'))).toHaveLength(1);
    },
  );

  it.each([null, '  ', 'Invalid/Zone'])('keeps counts and omits device time for zone %s', async (zone) => {
    const calls = setup('cod', undefined, 0, { zone, items: [{ id: 'COD-50', collected_at: due }] });
    renderWithProviders(<WorkCountsStrip />, {
      locale,
      identity: { user: { access_scope_type: 'tenant' }, capabilities: finance },
    });
    const list = await screen.findByRole('region', { name: copy.cod });
    expect(list).toHaveTextContent('COD-50');
    expect(list.querySelector('time')).toBeNull();
    expect(within(list).getByRole('status')).toHaveTextContent(copy.timeUnavailable);
    const tiles = within(screen.getByTestId('dashboard-work-counts')).getAllByRole('link');
    expect(tiles[0]).toHaveTextContent(new Intl.NumberFormat(locale).format(7));
    expect(tiles[1]).toHaveTextContent(new Intl.NumberFormat(locale).format(1));
    expect(calls).toHaveLength(3);
  });

  it.each([undefined, 'pickups', 'cod'])('skips a zone read without displayed times for %s', async (work) => {
    const calls = setup(work, undefined, 0, { items: [] });
    renderWithProviders(<WorkCountsStrip />, {
      locale,
      identity: { user: { access_scope_type: 'tenant' }, capabilities: finance },
    });
    expect(await screen.findByTestId('dashboard-work-counts')).toBeInTheDocument();
    expect(calls).toHaveLength(2);
    expect(calls.some(({ url }) => url.pathname.endsWith('/ui_me_v1'))).toBe(false);
    if (work === 'cod') expect(screen.getByText(copy.empty)).toBeInTheDocument();
    else expect(screen.queryByRole('region', { name: copy.pickups })).toBeNull();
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

it('leaves other dispatch counts available after a refusal and never prints a raw error', async () => {
  setup('late', 'ui_dispatch_queue_v1');
  renderWithProviders(<WorkCountsStrip />, {
    locale: 'en',
    identity: { user: { access_scope_type: 'tenant' }, capabilities: dispatch },
  });
  const links = within(await screen.findByTestId('dashboard-work-counts')).getAllByRole('link');
  expect(links).toHaveLength(2);
  expect(screen.getByRole('status')).toHaveTextContent(en.dashboard.work.unavailable);
  expect(screen.queryByText(en.dashboard.work.empty)).toBeNull();
  expect(screen.queryByText(/synthetic refusal|shipments\.read|routes\.read/)).toBeNull();
});

it('does not call the queue when pickup navigation lacks shipment access or routes are out of scope', async () => {
  const calls = setup('pickups');
  vi.spyOn(api, 'getReadRegistry').mockReturnValue({
    ...registry,
    route_runs: { ...registry.route_runs, read_scope_types: ['platform'] },
  });
  renderWithProviders(<WorkCountsStrip />, {
    identity: { user: { access_scope_type: 'tenant' }, capabilities: ['pickups.read', 'routes.read'] },
  });
  expect(await screen.findByTestId('dashboard-work-view-only')).toBeInTheDocument();
  expect(calls).toEqual([]);
});

it('keeps dispatch work to four reads and tiles for a viewer with both sets of permissions', async () => {
  const calls = setup();
  renderWithProviders(<WorkCountsStrip />, {
    identity: { user: { access_scope_type: 'tenant' }, capabilities: [...dispatch, ...finance] },
  });
  expect(within(await screen.findByTestId('dashboard-work-counts')).getAllByRole('link')).toHaveLength(4);
  expect(calls).toHaveLength(5);
  expect(/settlement_batches|ui_cod_to_reconcile_count_v1/.test(JSON.stringify(calls))).toBe(false);
});

it('keeps the route count when the organization time zone is unavailable', async () => {
  const calls = setup('pickups', 'ui_me_v1');
  renderWithProviders(<WorkCountsStrip />, {
    locale: 'en',
    identity: {
      user: { access_scope_type: 'tenant' },
      capabilities: ['pickups.read', 'shipments.read', 'routes.read'],
    },
  });
  const link = within(await screen.findByTestId('dashboard-work-counts')).getByRole('link');
  expect(link).toHaveTextContent(en.dashboard.work.late);
  expect(screen.getByRole('status')).toHaveTextContent(en.dashboard.work.unavailable);
  expect(calls).toHaveLength(2);
  expect(calls[1]?.body).toEqual({ p_queue: 'late_routes', p_as_of: at });
});

it('ignores the cutoff of a forbidden pickup link and needs no zone for late totals', async () => {
  const calls = setup('pickups');
  const now = '2026-03-03T00:00:00.000Z';
  vi.setSystemTime(new Date(now));
  renderWithProviders(<WorkCountsStrip />, {
    identity: { user: { access_scope_type: 'tenant' }, capabilities: ['routes.read'] },
  });
  const link = within(await screen.findByTestId('dashboard-work-counts')).getByRole('link');
  expect(link).toHaveAttribute('href', '/?work=late&at=' + encodeURIComponent(now) + '&offset=0');
  expect(calls.map(({ body }) => body)).toEqual([{ p_queue: 'late_routes', p_as_of: now }]);
});

it('never substitutes a home or URL zone when a platform lens cannot read settings', async () => {
  const calls = setup('cod', 'resolve_console_settings_v1', 0, {
    items: [{ id: 'COD-50', collected_at: due }],
  });
  vi.spyOn(api, 'getReadRegistry').mockReturnValue({
    cod_entries: {
      ...registry.cod_entries,
      filters: [...registry.cod_entries.filters, { key: 'organization_id', op: 'eq' }],
    },
  });
  renderWithProviders(<WorkCountsStrip />, {
    identity: {
      user: { access_scope_type: 'platform', organization_id: 'home' },
      scope: { tenant: { id: 'selected', label: 'Selected', rank: 2 } },
      capabilities: ['cod.read'],
    },
  });
  const list = await screen.findByRole('region', { name: en.dashboard.work.cod });
  expect(list).toHaveTextContent('COD-50');
  expect(list.querySelector('time')).toBeNull();
  expect(within(list).getByRole('status')).toHaveTextContent(en.dashboard.work.timeUnavailable);
  expect(calls.map(({ body }) => body)).toEqual([
    expect.objectContaining({ p_filters: { needs_reconciliation: true, organization_id: 'selected' } }),
    { p_category: 'tenant_default_timezone', p_context: { organization_id: 'selected' } },
  ]);
});
