import { screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LadderViz } from '@/components/LadderViz';
import * as api from '@/lib/api';
import * as dataSource from '@/lib/data-source';
import { getConsoleCatalog, translateCatalog } from '@/lib/i18n-catalog';
import { DashboardModule } from '@/modules/dashboard';
import { CodModule } from '@/modules/finance/cod';
import { DispatchModule } from '@/modules/operate/dispatch';
import DispatchContextDrawer from '@/modules/operate/dispatch-context-drawer';
import { ExceptionsModule } from '@/modules/operate/exceptions';
import { renderWithProviders } from '@/test/render';
import { installDispatchLifecycleMocks } from '../operate/__tests__/dispatch.lifecycle.fixtures';
import { exceptionTaskRows } from '../operate/__tests__/exceptions-return.fixtures';

const at = '2026-04-25T13:30:00Z';
const categories = [
  'route_assignment',
  'geocoding',
  'comms_scheduling',
  'ndr_resolution',
  'webhook_routing',
  'rate_limiting',
  'provider_selection',
  'cod_collection',
];
const rawPolicy =
  /org_|cl_|GLOBAL|TENANT|CLIENT|scope: tenant|default_capacity|prefer_internal|allow_partner_handoff|private_field|true|false|[{}]/;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.removeItem('console-v2.dashboard.views');
  document.documentElement.style.removeProperty('--dispatch-tabs-h');
});

describe.each(['en', 'ar'] as const)('Operator labels in %s', (locale) => {
  const opts = { locale, capabilities: ['all'] };
  const t = (path: string) => translateCatalog(getConsoleCatalog(locale), path);
  const ar = locale === 'ar';

  it('renders all decision categories and both audit and webhook feeds from canonical rows', async () => {
    const widgets = ['decision_log', 'audit_log', 'webhook_inbox'].map((source) => ({
      id: source,
      kind: 'activity_feed',
      size: 'm',
      config: { source, limit: 10 },
    }));
    localStorage.setItem(
      'console-v2.dashboard.views',
      JSON.stringify({ my_day: { id: 'my_day', icon: 'user', widgets } }),
    );
    vi.spyOn(api, 'listDecisionLog').mockResolvedValue(
      categories.map((decision_category, i) => ({
        id: String(i),
        timestamp: at,
        decision_category,
        resource_type: 'route_run',
        resolved_from: 'tenant',
      })),
    );
    vi.spyOn(api, 'listAuditLog').mockResolvedValue([
      {
        id: 'a',
        occurred_at: at,
        table: 'public.route_runs',
        op: 'UPDATE',
        pk: 'run_123',
        actor: 'usr_fixture',
      },
      { id: 'b', occurred_at: at, table: 'private_table', op: 'NEW_OP', pk: 'row_456', actor: 'usr_fixture' },
    ]);
    vi.spyOn(api, 'ui_list_resource_v1').mockResolvedValue({
      rows: [
        { id: 'w', created_at: at, processing_status: 'dead_letter', event_type: 'shipment.created' },
        { id: 'x', created_at: at, processing_status: 'future_status', event_type: 'unknown_event' },
      ],
      total: 2,
    });
    const { container } = renderWithProviders(<DashboardModule />, opts);
    await waitFor(() =>
      expect(container.querySelectorAll('.activity-row')).toHaveLength(categories.length + 4),
    );
    const feeds = container.querySelectorAll<HTMLElement>('.activity-feed');
    for (const key of categories) {
      const label = t(`decisionLabel.category.${key}`);
      expect(label).not.toBe(key);
      expect(within(feeds[0]!).getByText(label)).toHaveClass('chip');
    }
    expect(feeds[1]).toHaveTextContent(ar ? 'تحديث' : 'Updated');
    expect(feeds[1]).toHaveTextContent(ar ? 'تشغيل المسار' : 'Route run');
    expect(feeds[1]).toHaveTextContent(t('dashboard.audit.operation.other'));
    expect(feeds[2]).toHaveTextContent(ar ? 'إنشاء شحنة' : 'Shipment created');
    expect(within(feeds[2]!).getByText(t('dashboard.webhook.status.dead_letter'))).toHaveClass(
      'chip--danger',
    );
    expect(feeds[2]).toHaveTextContent(t('dashboard.webhook.event.other'));
    for (const feed of feeds) {
      expect(feed.textContent).not.toMatch(/_|UPDATE|shipment\.created|undefined/);
      if (ar) expect(feed.textContent).not.toMatch(/[a-z]/i);
    }
  });

  it('labels policy recommendations including aliases and an unknown action', async () => {
    const cases = [
      ['retry', 'common.retry'],
      ['reschedule', 'common.reschedule'],
      ['customer_pickup', 'exceptions.recommendation.customer_pickup'],
      ['hold_at_branch', 'exceptions.returnToBranch'],
      ['hold', 'exceptions.recommendation.hold'],
      ['sender_return', 'exceptions.recommendation.sender_return'],
      ['reattempt', 'common.retry'],
      ['return_to_branch', 'exceptions.returnToBranch'],
      ['cancel', 'common.cancel'],
      ['unlisted_action', 'exceptions.recommendation.other'],
    ] as const;
    vi.spyOn(api, 'listTasks').mockResolvedValue(
      cases.map(([action], i) => ({
        ...exceptionTaskRows[0],
        id: `task-${i}`,
        task_id: `TASK-${i}`,
        sla_due_at: at,
        metadata: { dispatch_exception_reason: `reason-${i}` },
        allowed_actions: [action],
      })),
    );
    vi.spyOn(api, 'resolve_ndr_branch_next_action_v1').mockImplementation(
      async (args) => args?.allowed_ndr_actions?.[0] ?? '',
    );
    const { container } = renderWithProviders(<ExceptionsModule />, opts);
    await waitFor(() =>
      cases.forEach(([action, path], i) => {
        const row = within(screen.getByText(`TASK-${i}`).closest('tr')!);
        expect(row.getByText(t(path))).toHaveClass('chip');
        expect(row.queryByText(action)).toBeNull();
      }),
    );
    expect(container.querySelector('tbody')).not.toHaveTextContent(
      /hold_at_branch|customer_pickup|unlisted_action|sender_return/,
    );
  });

  it('labels each COD state in the row and describes an exceeded variance limit', async () => {
    const statuses = ['collected', 'pending', 'shortfall', 'remitted', 'handed_over', 'unlisted_status'];
    const rows = statuses.map((status, i) => ({
      id: `cod-${i}`,
      organization_id: 'org_rashed',
      subject_id: `shipment-${i}`,
      currency: 'SAR',
      created_at: at,
      metadata: { tracking: `COD-${i}`, expected: 100, collected: 90, remitted: 0, discrepancy: -10, status },
    }));
    vi.spyOn(api, 'ui_list_resource_complete').mockImplementation(async (resource) =>
      resource === 'cod_entries' ? { rows, total: rows.length } : { rows: [], total: 0 },
    );
    vi.spyOn(api, 'compute_cod_payment_collection_summary_v1').mockResolvedValue({
      scope: { organization_id: 'org_rashed' },
      expected: 600,
      collected: 540,
      remitted: 0,
      variance: -60,
    });
    const { container } = renderWithProviders(<CodModule />, opts);
    await screen.findByText('COD-0');
    statuses.forEach((status, i) => {
      const row = within(screen.getByText(`COD-${i}`).closest('tr')!);
      const key = status === 'unlisted_status' ? 'cod.unknownStatus' : `cod.status.${status}`;
      expect(row.getByText(t(key))).toBeInTheDocument();
      expect(row.queryByText(status)).toBeNull();
    });
    expect(container.querySelector('.kpi-strip')).toHaveTextContent(
      ar ? 'تجاوز الفرق الحد المسموح به' : 'Variance exceeds the allowed amount',
    );
    expect(container).not.toHaveTextContent(/variance_gate_v3|handed_over|unlisted_status/);
  });

  it('excludes scope identifiers and unknown fields while retaining the winning rule', () => {
    const value = {
      private_field: 'org_policy',
      default_capacity: 20,
      prefer_internal: false,
      allow_partner_handoff: true,
    };
    const { container } = renderWithProviders(
      <LadderViz
        resolution={{
          category: 'route_assignment_policy',
          value,
          resolved_from: 'tenant',
          settings_resolution_id: 'resolution',
          ladder_path: [
            {
              rank: 0,
              scope_type: 'global',
              scope_id: 'global',
              has_value: true,
              value: { private_field: 'cl_private' },
            },
            { rank: 10, scope_type: 'tenant', scope_id: 'org_example', has_value: true, value },
            { rank: 20, scope_type: 'client', scope_id: 'cl_example', has_value: false, value: null },
            {
              rank: 30,
              scope_type: 'sender',
              scope_id: null,
              has_value: true,
              value: { mode: 'org_hidden' },
            },
          ],
        }}
      />,
      opts,
    );
    expect(container.querySelector('.is-match')).toHaveTextContent(t('dashboard.scope.tenant'));
    expect(container.querySelector('.is-match')).toHaveTextContent(t('common.no'));
    expect(container.querySelector('.is-dim')).toHaveTextContent(t('dashboard.scope.client'));
    expect(container.querySelector('.ladder__value')).toHaveTextContent(
      ar ? 'حقل واحد للسياسة' : '1 policy field',
    );
    expect(container).toHaveTextContent(t('common.notAvailable'));
    expect(container).not.toHaveTextContent(rawPolicy);
    expect(container.querySelector('.ladder__id')).toBeNull();
  });

  it('labels pickup and unknown stop kinds in the route context drawer', async () => {
    const run = { id: 'run', status: 'planned' };
    vi.spyOn(api, 'ui_get_resource_v1').mockResolvedValue(run);
    const stops = ['pickup', 'unknown_kind'].map((stop_kind, i) => ({
      id: `stop-${i}`,
      route_run_id: run.id,
      shipment_id: `shipment-${i}`,
      sequence_order: i + 1,
      stop_kind,
    }));
    const listComplete = dataSource.ui_list_resource_complete;
    vi.spyOn(dataSource, 'ui_list_resource_complete').mockImplementation(async (resource, opts) =>
      resource === 'route_stops'
        ? ({ rows: stops, total: stops.length } as never)
        : listComplete(resource, opts),
    );
    renderWithProviders(
      <DispatchContextDrawer
        area="route"
        resource="route_runs"
        id={run.id}
        capability="routes.read"
        fallback={run}
        runs={[run]}
        activeRun={run}
        activeStops={stops}
        activeBasketItems={[]}
        activeShipmentCodById={new Map()}
        assignmentByRunId={new Map()}
        codTotalByRunId={new Map()}
        tenantCurrencyIso="SAR"
        routeRunLabel={() => 'R1'}
        driverDisplayName={() => 'Driver'}
        vehicleDisplayLabel={() => 'Vehicle'}
        stopLoadScanStatus={() => ({ label: '', tone: 'neutral', scannedAt: null })}
        onOpenRouteContext={vi.fn()}
        onOpenShipmentContext={vi.fn()}
      />,
      opts,
    );
    const drawer = await screen.findByTestId('dispatch-route-context-drawer');
    await waitFor(() => expect(drawer).toHaveTextContent(ar ? 'استلام' : 'Pickup'));
    expect(drawer).toHaveTextContent(t('dispatch.scanner.stopKindFallback'));
    expect(drawer).not.toHaveTextContent(/pickup|unknown_kind/);
  });

  describe('Dispatch', () => {
    installDispatchLifecycleMocks();
    it('localizes the active route policy, float limit and delivery stops', async () => {
      window.history.pushState(null, '', '/operate/dispatch?route_stop=rs_44000');
      const { container } = renderWithProviders(<DispatchModule />, opts);
      const rail = await screen.findByRole('region', { name: t('dispatch.insight.title') });
      await waitFor(() => {
        expect(rail.querySelector('.ladder__value')).toHaveTextContent(
          t('shell.ladder.fields.default_capacity'),
        );
        expect(within(rail).getByTestId('dispatch-limits')).toHaveTextContent(t('dashboard.scope.tenant'));
        expect(container.querySelector('.dnd-stop td:nth-child(5)')).toHaveTextContent(
          t('dispatch.stopKind.delivery'),
        );
      });
      expect(rail).not.toHaveTextContent(rawPolicy);
      expect(rail).not.toHaveTextContent(/internal_driver|partner_fleet|route_run_assignment_status/);
      expect(container.querySelector('.dnd-stop td:nth-child(5)')).not.toHaveTextContent(/\bdelivery\b/);
    });

    it('labels the phone stop card', async () => {
      vi.stubGlobal('matchMedia', (query: string) => ({
        matches: query === '(max-width: 720px)',
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      }));
      window.history.pushState(null, '', '/operate/dispatch?route_stop=rs_44000');
      renderWithProviders(<DispatchModule />, opts);
      const card = await screen.findByTestId('dispatch-phone-stop-card');
      expect(within(card).getByText(t('dispatch.stopKind.delivery'))).toBeInTheDocument();
      expect(within(card).queryByText('delivery')).toBeNull();
    });
  });
});
