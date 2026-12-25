import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { renderWithProviders } from '@/test/render';
import { HealthModule } from '@/modules/integrations/health';
import * as apiMod from '@/lib/api';

const healthRows = [
  {
    provider_id: 'prv_examplecourier_rto',
    provider_name: 'Examplecourier Returns',
    status: 'degraded',
    success_rate_24h: 0.84,
    avg_latency_ms: 1840,
    error_rate_24h: 0.16,
    error_message: 'Gateway timeout',
    correlation_id: 'corr-health-1',
    decision_log_id: 'dec-health-1',
    created_at: '2026-05-24T00:45:00Z',
  },
];

const breakerRows = [
  {
    provider_id: 'prv_examplecourier_rto',
    provider_name: 'Examplecourier Returns',
    operation_name: 'shipment_status_query',
    state: 'half_open',
    failure_rate: 0.16,
    updated_at: '2026-05-24T00:40:00Z',
    half_open_test_at: '2026-05-24T00:50:00Z',
    reopen_count: 2,
    manual_intervention_required: true,
    last_health_status: 'degraded',
    last_health_error: 'Gateway timeout',
    last_health_at: '2026-05-24T00:45:00Z',
  },
];

type MockHealthRow = Omit<(typeof healthRows)[number], 'status' | 'error_message'> & {
  status: string;
  error_message: string | null;
};

type MockBreakerRow = Omit<
  (typeof breakerRows)[number],
  'state' | 'last_health_status' | 'last_health_error' | 'half_open_test_at'
> & {
  state: string;
  last_health_status: string;
  last_health_error: string | null;
  half_open_test_at: string | null;
};

interface ProviderHealthReadSource {
  healthRows: MockHealthRow[];
  breakerRows: MockBreakerRow[];
}

afterEach(() => {
  vi.restoreAllMocks();
});

function mockProviderHealthReads(
  source: ProviderHealthReadSource = {
    healthRows: healthRows as MockHealthRow[],
    breakerRows: breakerRows as MockBreakerRow[],
  },
) {
  return vi.spyOn(apiMod, 'ui_list_resource_v1').mockImplementation(async (resource) => {
    if (resource === 'provider_health_latest') {
      return {
        rows: source.healthRows,
        total: source.healthRows.length,
        count: source.healthRows.length,
      } as never;
    }
    if (resource === 'circuit_breaker_dashboard') {
      return {
        rows: source.breakerRows,
        total: source.breakerRows.length,
        count: source.breakerRows.length,
      } as never;
    }
    return { rows: [], total: 0, count: 0 } as never;
  });
}

const OPEN_ROW = 'Open provider Examplecourier Returns';

async function openProvider() {
  fireEvent.click(await screen.findByRole('row', { name: OPEN_ROW }));
  return screen.findByTestId('provider-health-drawer');
}

describe('HealthModule', () => {
  it('shows a denied state without issuing protected provider health reads', async () => {
    const listSpy = vi.spyOn(apiMod, 'ui_list_resource_v1');

    renderWithProviders(<HealthModule />, { capabilities: [] });

    expect(
      await screen.findByText(/You do not have permission to view provider health/i),
    ).toBeInTheDocument();
    await waitFor(() => {
      const resources = listSpy.mock.calls.map(([resource]) => resource);
      expect(resources).not.toContain('provider_health_latest');
      expect(resources).not.toContain('circuit_breaker_dashboard');
    });
  });

  it('renders backend provider health rows with operator context drawers', async () => {
    mockProviderHealthReads();

    renderWithProviders(<HealthModule />, { capabilities: ['integrations.read'] });

    const healthRow = await screen.findByRole('row', {
      name: /Open provider Examplecourier Returns/i,
    });
    fireEvent.click(healthRow);

    const drawer = await screen.findByTestId('provider-health-drawer');
    expect(within(drawer).getByText('Latest check')).toBeInTheDocument();
    expect(within(drawer).getAllByText('Gateway timeout')).toHaveLength(2);
    expect(within(drawer).getByText('Shipment status query')).toBeInTheDocument();
    expect(within(drawer).getByText('shipment_status_query')).toBeInTheDocument();
    expect(within(drawer).getByText('Yes')).toBeInTheDocument();
    expect(within(drawer).getByText('corr-health-1')).toBeInTheDocument();
  });

  it('refreshes provider health, breaker reads, and the open drawer without leaving the page', async () => {
    const source = {
      healthRows: [...healthRows],
      breakerRows: [...breakerRows],
    };
    const listSpy = mockProviderHealthReads(source);

    renderWithProviders(<HealthModule />, { capabilities: ['integrations.read'] });

    const healthRow = await screen.findByRole('row', {
      name: /Open provider Examplecourier Returns/i,
    });
    fireEvent.click(healthRow);
    expect(
      within(await screen.findByTestId('provider-health-drawer')).getAllByText('Gateway timeout'),
    ).toHaveLength(2);
    expect(listSpy).toHaveBeenCalledTimes(2);

    source.healthRows = [{ ...healthRows[0], error_message: 'Recovered after retry' }];
    source.breakerRows = [{ ...breakerRows[0], last_health_error: 'Recovered after retry' }];

    fireEvent.click(screen.getByRole('button', { name: /^Refresh$/ }));

    await waitFor(() => {
      expect(listSpy).toHaveBeenCalledTimes(4);
    });
    expect(await screen.findByText(/^Refreshed/)).toBeInTheDocument();
    const drawer = await screen.findByTestId('provider-health-drawer');
    expect(within(drawer).getAllByText('Recovered after retry')).toHaveLength(2);
    expect(within(drawer).queryByText('Gateway timeout')).not.toBeInTheDocument();
  });

  it('shows each safety switch inside the provider it protects', async () => {
    mockProviderHealthReads();

    renderWithProviders(<HealthModule />, { capabilities: ['integrations.read'] });

    // One table: the switch state sits on the provider row.
    expect(await screen.findAllByRole('table')).toHaveLength(1);
    const row = screen.getByRole('row', { name: OPEN_ROW });
    expect(within(row).getByText('Trying again')).toBeInTheDocument();

    const drawer = await openProvider();
    const safety = within(drawer).getByTestId('safety-switch');
    expect(within(safety).getByText('Trying again')).toBeInTheDocument();
    expect(within(safety).getByText('Gateway timeout')).toBeInTheDocument();
    expect(within(safety).getByText('Next try')).toBeInTheDocument();
    expect(within(safety).getByText('Yes')).toBeInTheDocument();
  });

  it('puts the worst provider first and filters to problems', async () => {
    mockProviderHealthReads({
      healthRows: [
        {
          ...healthRows[0],
          provider_id: 'prv_good',
          provider_name: 'Example Depot',
          status: 'healthy',
          success_rate_24h: 1,
          error_message: null,
        },
        healthRows[0],
      ],
      breakerRows: [{ ...breakerRows[0], state: 'open' }],
    });
    renderWithProviders(<HealthModule />, { capabilities: ['integrations.read'] });

    const rows = await screen.findAllByRole('row', { name: /^Open provider / });
    expect(rows.map((row) => row.getAttribute('aria-label'))).toEqual([
      'Open provider Examplecourier Returns',
      'Open provider Example Depot',
    ]);
    expect(within(rows[0]!).getByText('Stopped')).toBeInTheDocument();
    expect(within(rows[1]!).getByText('No switch')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /^Problems/ }));
    await waitFor(() => expect(screen.queryByText('Example Depot')).not.toBeInTheDocument());
    expect(screen.getByRole('row', { name: OPEN_ROW })).toBeInTheDocument();
  });

  it('keeps a switch reachable when its provider has no health check', async () => {
    mockProviderHealthReads({ healthRows: [], breakerRows: breakerRows as MockBreakerRow[] });
    renderWithProviders(<HealthModule />, { capabilities: ['integrations.read'] });

    const row = await screen.findByRole('row', { name: OPEN_ROW });
    expect(within(row).getByText('Not checked')).toBeInTheDocument();
    expect(within(await openProvider()).getByTestId('safety-switch')).toBeInTheDocument();
  });

  it('never shows a lookup category or a raw code for an unknown status', async () => {
    mockProviderHealthReads({
      healthRows: [{ ...healthRows[0], status: 'needs_token_refresh' }],
      breakerRows: [],
    });
    renderWithProviders(<HealthModule />, { capabilities: ['integrations.read'] });

    expect(await screen.findByText('Needs token refresh')).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent(/provider_health|needs_token_refresh/);
  });

  it('keeps reset action locked without integration write capability', async () => {
    mockProviderHealthReads({
      healthRows: [{ ...healthRows[0], status: 'down', error_message: 'circuit breaker open' }],
      breakerRows: [
        {
          ...breakerRows[0],
          state: 'open',
          last_health_status: 'down',
          last_health_error: 'circuit breaker open',
        },
      ],
    });
    const resetSpy = vi.spyOn(apiMod, 'ui_execute_provider_circuit_reset_v1');

    renderWithProviders(<HealthModule />, { capabilities: ['integrations.read'] });

    await openProvider();

    const resetButton = await screen.findByRole('button', { name: /Turn calls back on/i });
    expect(resetButton).toBeDisabled();
    fireEvent.click(resetButton);
    expect(resetSpy).not.toHaveBeenCalled();
  });

  it('keeps recovery probe action locked without integration write capability', async () => {
    mockProviderHealthReads();
    const probeSpy = vi.spyOn(apiMod, 'ui_execute_provider_circuit_probe_v1');

    renderWithProviders(<HealthModule />, { capabilities: ['integrations.read'] });

    await openProvider();

    const probeButton = await screen.findByRole('button', { name: /Try now/i });
    expect(probeButton).toBeDisabled();
    fireEvent.click(probeButton);
    expect(probeSpy).not.toHaveBeenCalled();
  });

  it('resets an open circuit breaker and refreshes the same drawer from backend readback', async () => {
    const source: ProviderHealthReadSource = {
      healthRows: [{ ...healthRows[0], status: 'down', error_message: 'circuit breaker open' }],
      breakerRows: [
        {
          ...breakerRows[0],
          state: 'open',
          last_health_status: 'down',
          last_health_error: 'circuit breaker open',
        },
      ],
    };
    const listSpy = mockProviderHealthReads(source);
    const resetSpy = vi
      .spyOn(apiMod, 'ui_execute_provider_circuit_reset_v1')
      .mockImplementation(async (args) => {
        source.healthRows = [{ ...source.healthRows[0], status: 'healthy', error_message: null }];
        source.breakerRows = [
          {
            ...source.breakerRows[0],
            state: 'closed',
            failure_rate: 0,
            last_health_status: 'healthy',
            last_health_error: null,
            manual_intervention_required: false,
          },
        ];
        return {
          ok: true,
          provider_id: args.provider_id,
          operation_name: args.operation_name,
          state: 'closed',
          health_status: 'healthy',
          decision_log_id: 'dec-reset-1',
          correlation_id: 'corr-reset-1',
        };
      });

    renderWithProviders(<HealthModule />, { capabilities: ['integrations.read', 'integrations.write'] });

    await openProvider();
    expect(await screen.findByRole('button', { name: /Turn calls back on/i })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: /Turn calls back on/i }));
    // Nothing is sent until the person confirms.
    const dialog = await screen.findByRole('dialog', { name: /Turn calls back on - Examplecourier/ });
    expect(dialog).toHaveTextContent('No test call is made first.');
    expect(resetSpy).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: /^Turn calls back on$/ }));

    await waitFor(() => {
      expect(resetSpy).toHaveBeenCalledWith({
        provider_id: 'prv_examplecourier_rto',
        operation_name: 'shipment_status_query',
        reason: 'Console Provider Health operator reset',
      });
    });
    await waitFor(() => expect(listSpy.mock.calls.length).toBeGreaterThanOrEqual(4));

    const drawer = await screen.findByTestId('provider-health-drawer');
    expect(within(drawer).getAllByText('Normal').length).toBeGreaterThan(0);
    expect(within(drawer).getAllByText('Good').length).toBeGreaterThan(0);
    const readback = await screen.findByTestId('provider-circuit-reset-readback');
    expect(within(readback).getByText('Calls are back on')).toBeInTheDocument();
    expect(within(readback).getByText('dec-reset-1')).toBeInTheDocument();
    expect(screen.getByText('Stopped calls')).toBeInTheDocument();
    expect(screen.getAllByText('0').length).toBeGreaterThan(0);
  });

  it('keeps a late result with the provider it belongs to', async () => {
    const open = { ...breakerRows[0], state: 'open' } as MockBreakerRow;
    mockProviderHealthReads({
      healthRows: [],
      breakerRows: [open, { ...open, provider_id: 'prv_other', provider_name: 'Example Depot' }],
    });
    let fail!: (reason: Error) => void;
    vi.spyOn(apiMod, 'ui_execute_provider_circuit_reset_v1').mockReturnValue(
      new Promise((_resolve, reject) => {
        fail = reject;
      }) as never,
    );
    renderWithProviders(<HealthModule />, { capabilities: ['integrations.read', 'integrations.write'] });

    await openProvider();
    fireEvent.click(screen.getByRole('button', { name: /Turn calls back on/i }));
    fireEvent.click(
      within(await screen.findByRole('dialog', { name: /^Turn calls back on - / })).getByRole('button', {
        name: /^Turn calls back on$/,
      }),
    );
    fireEvent.click(screen.getByText('Example Depot'));
    expect(
      await screen.findByRole('dialog', { name: 'Provider health - Example Depot' }),
    ).toBeInTheDocument();
    fail(new Error('Example failure'));

    // The other provider has a switch for the same call.
    await waitFor(() => expect(screen.getByRole('button', { name: /Turn calls back on/i })).toBeEnabled());
    expect(screen.queryByText('Example failure')).not.toBeInTheDocument();
  });

  it('probes a half-open circuit breaker and refreshes the same drawer from backend readback', async () => {
    const source: ProviderHealthReadSource = {
      healthRows: [{ ...healthRows[0], status: 'degraded', error_message: 'Gateway timeout' }],
      breakerRows: [
        {
          ...breakerRows[0],
          state: 'half_open',
          last_health_status: 'degraded',
          last_health_error: 'Gateway timeout',
        },
      ],
    };
    const listSpy = mockProviderHealthReads(source);
    const probeSpy = vi
      .spyOn(apiMod, 'ui_execute_provider_circuit_probe_v1')
      .mockImplementation(async (args) => {
        source.healthRows = [{ ...source.healthRows[0], status: 'healthy', error_message: null }];
        source.breakerRows = [
          {
            ...source.breakerRows[0],
            state: 'closed',
            failure_rate: 0,
            half_open_test_at: null,
            last_health_status: 'healthy',
            last_health_error: null,
            manual_intervention_required: false,
          },
        ];
        return {
          ok: true,
          provider_id: args.provider_id,
          operation_name: args.operation_name,
          state: 'closed',
          health_status: 'healthy',
          decision_log_id: 'dec-probe-1',
          correlation_id: 'corr-probe-1',
        };
      });

    renderWithProviders(<HealthModule />, { capabilities: ['integrations.read', 'integrations.write'] });

    await openProvider();
    expect(await screen.findByRole('button', { name: /Try now/i })).toBeEnabled();
    expect(screen.queryByRole('button', { name: /Turn calls back on/i })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Try now/i }));
    let dialog = await screen.findByRole('dialog', { name: /Turn calls back on - Examplecourier/ });
    fireEvent.click(within(dialog).getByRole('button', { name: /^Cancel$/ }));
    expect(probeSpy).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /Try now/i }));
    dialog = await screen.findByRole('dialog', { name: /Turn calls back on - Examplecourier/ });
    fireEvent.click(within(dialog).getByRole('button', { name: /^Turn calls back on$/ }));

    await waitFor(() => {
      expect(probeSpy).toHaveBeenCalledWith({
        provider_id: 'prv_examplecourier_rto',
        operation_name: 'shipment_status_query',
        reason: 'Console Provider Health recovery probe',
      });
    });
    await waitFor(() => expect(listSpy.mock.calls.length).toBeGreaterThanOrEqual(4));

    const drawer = await screen.findByTestId('provider-health-drawer');
    expect(within(drawer).getAllByText('Normal').length).toBeGreaterThan(0);
    expect(within(drawer).getAllByText('Good').length).toBeGreaterThan(0);
    const readback = await screen.findByTestId('provider-circuit-reset-readback');
    expect(within(readback).getByText('Try confirmed')).toBeInTheDocument();
    expect(within(readback).getByText('dec-probe-1')).toBeInTheDocument();
    expect(screen.getByText('Stopped calls')).toBeInTheDocument();
    expect(screen.getAllByText('0').length).toBeGreaterThan(0);
  });
});
