import { afterEach, beforeEach, expect, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import * as api from '@/lib/api';
import * as ds from '@/lib/data-source';
import { registerConsoleProofArtifact } from '@/lib/proof-artifacts';

vi.mock('@/lib/proof-artifacts', () => ({
  registerConsoleProofArtifact: vi.fn(),
}));

export const proofArtifactMocks = { register: vi.mocked(registerConsoleProofArtifact) };

function resetDispatchRoute() {
  window.history.pushState(null, '', '/operate/dispatch');
}

export function expectInvalidatedResource(invalidate: { mock: { calls: unknown[][] } }, resource: string) {
  const calls = invalidate.mock.calls.map(([arg]) => JSON.stringify(arg));
  expect(calls.some((call) => call.includes(`"${resource}"`))).toBe(true);
}

export function expectInvalidatedCompleteResource(
  invalidate: { mock: { calls: unknown[][] } },
  resource: string,
) {
  const calls = invalidate.mock.calls.map(([arg]) => JSON.stringify(arg));
  expect(calls.some((call) => call.includes(`["list","${resource}","complete"]`))).toBe(true);
}

export async function findScanOutResultDrawerClose(resultText: RegExp | string) {
  const drawer = await screen.findByRole('dialog', { name: /Load check/i }, { timeout: 5000 });
  expect(await within(drawer).findByText(resultText, {}, { timeout: 5000 })).toBeInTheDocument();
  return within(drawer).getByRole('button', { name: /^Close$/i });
}

/** Opens the menu of the first stop in the table and returns its items. */
export async function openFirstStopMenu() {
  const [trigger] = await screen.findAllByRole('button', { name: /More actions for stop/i });
  fireEvent.click(trigger!);
  return within(screen.getByRole('menu'));
}

export const SHIPMENT_CONTEXT_ID = 'shp_9381201';

export const SHIPMENT_CONTEXT_READ_MARKER = 'READ-BACKED-SHP-9381201';

const REAL_GET_LOOKUPS = ds.getLookups;

const REAL_LOOKUP_ROW = ds.lookupRow;

const TASK_ACTION_RESOLVE_ROW = {
  value: 'resolve',
  label: 'Close as resolved',
  icon: 'check',
  tone: 'good',
  next_status: 'completed',
};

function defaultDispatchLookupRows(category: string) {
  if (category === 'delivery_completion_kind') {
    return [
      { value: 'full', label: 'Full delivery', tone: 'good', rank: 10, is_default: true },
      { value: 'partial', label: 'Partial delivery', tone: 'warn', rank: 20, is_default: false },
    ];
  }
  if (category === 'dispatch_exception_reason') {
    return [
      { value: 'no_answer', label: 'No answer', tone: 'warn', rank: 10, is_default: false },
      { value: 'phone_unreachable', label: 'Phone unreachable', tone: 'warn', rank: 20, is_default: false },
      { value: 'customer_refused', label: 'Customer refused', tone: 'danger', rank: 30, is_default: false },
    ];
  }
  if (category === 'delivery_handover_mode') {
    return [
      {
        value: 'named_recipient',
        label: 'Named recipient',
        tone: 'good',
        rank: 10,
        is_default: true,
        metadata: { requires_signature: true },
      },
      {
        value: 'safe_drop',
        label: 'Safe drop',
        tone: 'warn',
        rank: 30,
        is_default: false,
        metadata: { requires_signature: false },
      },
    ];
  }
  if (category === 'payment_collection_outcome') {
    return [
      { value: 'collected', label: 'Collected', tone: 'good', rank: 10, is_default: true },
      { value: 'refused', label: 'Refused', tone: 'danger', rank: 20, is_default: false },
    ];
  }
  if (category === 'payment_collection_method') {
    return [
      { value: 'cash', label: 'Cash', tone: 'good', rank: 10, is_default: true },
      { value: 'card', label: 'Card', tone: 'info', rank: 20, is_default: false },
    ];
  }
  if (category === 'task_action_kind') {
    return [TASK_ACTION_RESOLVE_ROW];
  }
  return REAL_GET_LOOKUPS(category);
}

export function mockSuccessfulShipmentContextRead() {
  const realGet = ds.ui_get_resource_v1;
  return vi.spyOn(ds, 'ui_get_resource_v1').mockImplementation(async (resource, id) => {
    if (resource === 'shipments' && id === SHIPMENT_CONTEXT_ID) {
      return {
        id,
        tracking_number: 'SHP-9381201',
        status: 'in_transit',
        service_type: 'standard',
        carrier_reference_number: SHIPMENT_CONTEXT_READ_MARKER,
      };
    }
    return realGet<Record<string, unknown>>(resource, id);
  });
}

export function mockDispatchScanReadback(scanEventId: string, options: { routeStopScanned?: boolean } = {}) {
  const realGet = ds.ui_get_resource_v1;
  return vi.spyOn(ds, 'ui_get_resource_v1').mockImplementation(async (resource, id) => {
    if (resource === 'scan_events' && id === scanEventId) {
      return {
        id,
        scan_type: 'load',
        created_at: '2026-05-07T10:00:00.000Z',
      };
    }
    if (resource === 'route_stops' && id === 'rs_44000' && options.routeStopScanned) {
      const row = await realGet<Record<string, unknown>>(resource, id);
      return {
        ...(row ?? {}),
        id,
        load_scan_count: 1,
        load_scan_status: 'scanned',
        last_load_scanned_at: '2026-05-07T10:00:00.000Z',
      };
    }
    return realGet<Record<string, unknown>>(resource, id);
  });
}

export async function expectShipmentContextRead(
  drawer: HTMLElement,
  getResourceSpy: { mock: { calls: unknown[][] } },
) {
  await waitFor(() => {
    expect(
      getResourceSpy.mock.calls.some(
        ([resource, id]) => resource === 'shipments' && id === SHIPMENT_CONTEXT_ID,
      ),
    ).toBe(true);
  });
  expect(await within(drawer).findByText(SHIPMENT_CONTEXT_READ_MARKER)).toBeInTheDocument();
}

export function installDispatchLifecycleMocks() {
  beforeEach(() => {
    resetDispatchRoute();
    proofArtifactMocks.register.mockReset();
    proofArtifactMocks.register.mockResolvedValue('4d1fbd36-6b6e-4c35-acc4-5e3ad9043830');
    vi.spyOn(api, 'resolveMobilePolicy').mockResolvedValue(null);
    vi.spyOn(ds, 'resolveMobilePolicy').mockResolvedValue(null);
    vi.spyOn(ds, 'getLookups').mockImplementation(defaultDispatchLookupRows);
    vi.spyOn(ds, 'lookupRow').mockImplementation((category: string, value: string) => {
      if (category === 'task_action_kind' && value === 'resolve') return TASK_ACTION_RESOLVE_ROW;
      return REAL_LOOKUP_ROW(category, value);
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    document.body.style.pointerEvents = '';
    resetDispatchRoute();
  });
}
