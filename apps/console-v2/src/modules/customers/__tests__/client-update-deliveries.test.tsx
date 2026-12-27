// client-update-deliveries.test.tsx: sent updates and the signing key of one client.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/render';
import { findUntranslated } from '@/test/helpers/untranslated';
import * as source from '@/lib/data-source/self-service';
import { ClientStatusUpdates } from '@/modules/customers/ClientStatusUpdates';

const CLIENT = 'cl_test';
const READ = ['clients.read'];
const WRITE = [...READ, 'clients.write'];
const FAILED: source.ClientUpdateDelivery = {
  id: 'd-1',
  created_at: '2026-12-20T08:00:00Z',
  completed_at: null,
  state: 'failed',
  response_code: 500,
  latency_ms: 100,
  problem: 'timeout',
  kind: 'internal',
  retry_of: null,
  shipment_status: 'delivered',
  tracking_number: 'TRACK-1',
};
let signing: boolean;

beforeEach(() => {
  signing = false;
  vi.spyOn(source, 'readClientUpdatesState').mockImplementation(async () => ({
    url: 'https://client.example.test',
    signing,
    signing_since: signing ? '2026-12-20T08:00:00Z' : null,
    previous_key_until: null,
  }));
  vi.spyOn(source, 'listClientUpdateDeliveries').mockResolvedValue({ total: 1, items: [FAILED] });
});
afterEach(() => vi.restoreAllMocks());

const panel = <ClientStatusUpdates clientId={CLIENT} onDone={vi.fn()} onOpenHistory={vi.fn()} />;

describe('sent client updates', () => {
  it('sends a test and a failed update again', async () => {
    const test = vi.spyOn(source, 'sendClientUpdateTest').mockResolvedValue();
    const retry = vi.spyOn(source, 'retryClientUpdate').mockResolvedValue();
    const user = userEvent.setup();
    renderWithProviders(panel, { capabilities: WRITE });
    await user.click(screen.getByRole('tab', { name: 'Sent updates' }));
    const button = await screen.findByRole('button', { name: 'Send a test' });
    await waitFor(() => expect(button).toBeEnabled());
    await user.click(button);
    await waitFor(() => expect(test).toHaveBeenCalledWith(CLIENT));
    await user.click(await screen.findByText('TRACK-1'));
    const details = within(await screen.findByTestId('client-update-delivery'));
    expect(details.getByText('The client system took too long to answer.')).toBeInTheDocument();
    await user.click(details.getByRole('button', { name: 'Send again' }));
    await waitFor(() => expect(retry).toHaveBeenCalledWith(CLIENT, 'd-1'));
  });

  it('locks sending without the write permission and hides the list without the read one', async () => {
    const user = userEvent.setup();
    const { unmount } = renderWithProviders(panel, { capabilities: READ });
    await user.click(screen.getByRole('tab', { name: 'Sent updates' }));
    expect(await screen.findByRole('button', { name: /Send a test/ })).toBeDisabled();
    unmount();
    renderWithProviders(panel, { capabilities: [] });
    await user.click(screen.getByRole('tab', { name: 'Sent updates' }));
    expect(screen.queryByTestId('client-update-deliveries')).toBeNull();
  });

  it('shows a new key once and asks before changing it', async () => {
    const rotate = vi.spyOn(source, 'rotateClientUpdateKey').mockImplementation(async () => {
      signing = true;
      return 'shown-once';
    });
    const user = userEvent.setup();
    renderWithProviders(panel, { capabilities: WRITE });
    await user.click(screen.getByRole('tab', { name: 'Signing key' }));
    await user.click(await screen.findByRole('button', { name: 'Create a key' }));
    expect(await screen.findByText('shown-once')).toBeInTheDocument();
    await user.click(await screen.findByRole('button', { name: 'Change the key' }));
    expect(rotate).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole('button', { name: 'Change the key' }));
    await waitFor(() => expect(rotate).toHaveBeenCalledTimes(2));
  });

  it('is fully Arabic', async () => {
    const user = userEvent.setup();
    const { container } = renderWithProviders(panel, { capabilities: WRITE, locale: 'ar' });
    await user.click(screen.getByRole('tab', { name: 'التحديثات المرسلة' }));
    await screen.findByText('TRACK-1');
    expect(findUntranslated(container, ['TRACK-1', 'CSV'])).toEqual([]);
    await user.click(screen.getByRole('tab', { name: 'مفتاح التوقيع' }));
    await screen.findByTestId('client-update-key');
    expect(findUntranslated(container)).toEqual([]);
  });
});
