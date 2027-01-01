import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { renderWithProviders } from '@/test/render';
import { findUntranslated } from '@/test/helpers/untranslated';
import { WebhookCatalogStatusCard } from '@/modules/integrations/WebhookCatalogStatusCard';
import ar from '@/lib/seed-raw/i18n/areas/ar/integrations-webhook-catalog';
import en from '@/lib/seed-raw/i18n/areas/en/integrations-webhook-catalog';

import * as backend from '@/lib/supabase';
import { WebhookTesterModule } from '../webhook-tester';
import * as api from '@/lib/api';

if (!globalThis.localStorage) {
  const values = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', {
    value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    },
    configurable: true,
  });
}

const event = {
  id: 'schema',
  title_ar: 'تغيّر الحالة',
  title_en: 'Status changed',
  event_key: 'shipment.status_changed',
  version: 2,
  schema: { type: 'object' },
  sample_payload: { shipment: { status: 'delivered' } },
};
const destination = {
  destination_id: 'dest',
  name: 'Receiver',
  client_id: 'client',
  enabled: true,
  circuit_state: 'closed',
  schema_version: 2,
  subscription_enabled: true,
};
const identity = {
  capabilities: ['webhooks.read', 'webhooks.write'],
  scope: { tenant: { id: 'org', rank: 2 as const }, client: { id: 'client', rank: 3 as const } },
};
const enCopy = en.integrationsWebhookCatalog;
const arCopy = ar.integrationsWebhookCatalog;

function setup(rows: unknown[] = [destination], schemas: unknown[] = [event]) {
  return vi.spyOn(backend, 'rpc').mockImplementation(async (fn: string) => {
    if (fn === 'search_webhook_event_schemas_v1') return schemas;
    if (fn === 'list_webhook_catalog_destinations_v1') return rows;
    throw new Error('unsafe diagnostics');
  });
}

async function expand() {
  const card = await screen.findByTestId('webhook-catalog-status');
  fireEvent.click(card.querySelector('summary')!);
  return card;
}

async function choose(label = enCopy.destination) {
  fireEvent.change(await screen.findByLabelText(label), { target: { value: 'dest' } });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('WebhookCatalogStatusCard', () => {
  it('renders Arabic schemas, sample and recovery probe in RTL', async () => {
    setup([{ ...destination, circuit_state: 'half_open' }]);
    renderWithProviders(<WebhookCatalogStatusCard />, { locale: 'ar', identity });
    const card = await expand();
    await choose(arCopy.destination);
    expect(card).toHaveAttribute('dir', 'rtl');
    expect(screen.getByText(arCopy.title)).toBeInTheDocument();
    expect(screen.getByText(arCopy.circuit.half_open)).toBeInTheDocument();
    expect(screen.getByText(/تغيّر الحالة/)).toBeInTheDocument();
    expect(screen.getByText(/delivered/)).toBeInTheDocument();
    expect(
      findUntranslated(card, [
        'JSON',
        'Receiver',
        'client',
        event.event_key,
        'shipment',
        'status',
        'delivered',
        'type',
        'object',
      ]),
    ).toEqual([]);
  });

  it('keeps the catalog reachable without inbound plugins and scopes versioned searches', async () => {
    const rpc = setup();
    vi.spyOn(api, 'ui_list_resource_v1').mockResolvedValue({ rows: [], total: 0 });
    renderWithProviders(<WebhookTesterModule />, { locale: 'en', identity });
    expect(await expand()).toHaveAttribute('dir', 'ltr');
    expect(await screen.findByText(enCopy.eventSchemas)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(enCopy.search), { target: { value: '  status   changed ' } });
    fireEvent.click(screen.getByRole('button', { name: enCopy.find }));
    await waitFor(() =>
      expect(rpc).toHaveBeenCalledWith('search_webhook_event_schemas_v1', {
        p_query: 'status changed',
        p_limit: 200,
      }),
    );
    await choose();
    expect(rpc).toHaveBeenCalledWith('list_webhook_catalog_destinations_v1', {
      p_organization_id: 'org',
      p_client_id: 'client',
      p_event_key: event.event_key,
      p_after: null,
      p_limit: 51,
    });
  });

  it.each([
    [{ circuit_state: 'disabled' }, enCopy.circuit.disabled],
    [{ circuit_state: 'unrecognized' }, enCopy.unknown],
    [{ enabled: false }, enCopy.off],
    [{ subscription_enabled: false }, enCopy.paused],
    [{ schema_version: 1 }, enCopy.differentVersion],
    [{ subscription_enabled: null, schema_version: null }, enCopy.unsubscribed],
  ])('blocks sending for %o', async (change, label) => {
    setup([{ ...destination, ...change }]);
    renderWithProviders(<WebhookCatalogStatusCard />, { locale: 'en', identity });
    await expand();
    await choose();
    expect(screen.getByText(new RegExp(label))).toBeInTheDocument();
    if ('circuit_state' in change || 'enabled' in change)
      expect(screen.queryByText(enCopy.circuit.closed)).toBeNull();
    expect(screen.getByRole('button', { name: enCopy.testEvent })).toBeDisabled();
  });

  it('switches versions without carrying over a destination or accepting a stale sample', async () => {
    setup(
      [destination],
      [event, { ...event, id: 'older', version: 1, sample_payload: { revision: 'older' } }],
    );
    renderWithProviders(<WebhookCatalogStatusCard />, { locale: 'en', identity });
    await expand();
    await choose();
    expect(screen.getByRole('button', { name: enCopy.testEvent })).toBeEnabled();
    fireEvent.change(screen.getByLabelText(enCopy.eventSchemas), { target: { value: 'older' } });
    expect(screen.getByText(/"revision": "older"/)).toBeInTheDocument();
    expect(screen.queryByText(/delivered/)).toBeNull();
    expect(screen.getByLabelText(enCopy.destination)).toHaveValue('');
    await choose();
    await waitFor(() => expect(screen.getByRole('button', { name: enCopy.testEvent })).toBeDisabled());
    expect(screen.getByText(/Requires version/)).toBeInTheDocument();
  });

  it('submits the displayed version and blocks retry after a subscription change', async () => {
    const rows = [{ ...destination, schema_version: 1 }];
    const rpc = setup(rows, [{ ...event, version: 1 }]);
    renderWithProviders(<WebhookCatalogStatusCard />, { locale: 'en', identity });
    await expand();
    await choose();
    rows[0] = destination;
    fireEvent.click(screen.getByRole('button', { name: enCopy.testEvent }));
    expect(await screen.findByText(/Requires version/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: enCopy.retry })).toBeDisabled();
    expect(rpc).toHaveBeenCalledWith(
      'send_webhook_test_event_v1',
      expect.objectContaining({ p_expected_schema_version: 1 }),
    );
  });

  it('does not read for plugin-only capability', () => {
    const rpc = setup();
    renderWithProviders(<WebhookCatalogStatusCard />, { capabilities: ['integration_plugins.read'] });
    expect(screen.queryByTestId('webhook-catalog-status')).toBeNull();
    expect(rpc).not.toHaveBeenCalled();
  });

  it('disables the write for a reader and keeps endpoint material out of the card', async () => {
    setup([{ ...destination, headers: { Authorization: 'hidden' }, endpoint_url: 'hidden' }]);
    renderWithProviders(<WebhookCatalogStatusCard />, {
      locale: 'en',
      identity: { ...identity, capabilities: ['webhooks.read'] },
    });
    const card = await expand();
    await choose();
    expect(card).not.toHaveTextContent('hidden');
    expect(screen.getByRole('button', { name: /Send a test event/ })).toBeDisabled();
  });

  it('redacts nested credentials and refuses modified samples', async () => {
    setup([destination], [{ ...event, sample_payload: { nested: { token: 'private-value' } } }]);
    renderWithProviders(<WebhookCatalogStatusCard />, { locale: 'en', identity });
    const card = await expand();
    await choose();
    expect(card).not.toHaveTextContent('private-value');
    expect(screen.getByRole('alert')).toHaveTextContent(enCopy.redacted);
    expect(screen.getByRole('button', { name: enCopy.testEvent })).toBeDisabled();
  });

  it('retries an uncertain response with one key and distinguishes a duplicate from a new test', async () => {
    const rpc = setup();
    renderWithProviders(<WebhookCatalogStatusCard />, { locale: 'en', identity });
    const card = await expand();
    await choose();
    fireEvent.click(screen.getByRole('button', { name: enCopy.testEvent }));
    expect(await screen.findByRole('alert')).toHaveTextContent(enCopy.sendError);
    expect(card).not.toHaveTextContent('unsafe diagnostics');
    const receipt = { id: 'test-1', outbound_call_id: 'call-1', deduplicated: true };
    rpc.mockResolvedValueOnce(receipt);
    const retry = screen.getByRole('button', { name: enCopy.retry });
    await waitFor(() => expect(retry).toBeEnabled());
    fireEvent.click(retry);
    expect(await screen.findByRole('status')).toHaveTextContent(enCopy.duplicate);
    const send = screen.getByRole('button', { name: enCopy.testEvent });
    await waitFor(() => expect(send).toBeEnabled());
    rpc.mockResolvedValueOnce({ ...receipt, id: 'test-2', deduplicated: false });
    fireEvent.click(send);
    await screen.findByText(/Test queued/);
    const calls = rpc.mock.calls.filter(([name]) => name === 'send_webhook_test_event_v1');
    expect(calls).toHaveLength(3);
    expect(calls[0]?.[1]).toEqual({
      p_destination_id: 'dest',
      p_event_key: event.event_key,
      p_expected_schema_version: event.version,
      p_payload: event.sample_payload,
      p_idempotency_key: expect.any(String),
    });
    expect(calls[1]).toEqual(calls[0]);
    expect(calls[2]?.[1]?.p_idempotency_key).not.toBe(calls[0]?.[1]?.p_idempotency_key);
  });
});
