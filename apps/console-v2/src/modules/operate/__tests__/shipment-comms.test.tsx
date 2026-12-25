import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/render';
import { clearToasts, getToasts } from '@/components/toastStore';
import * as ds from '@/lib/data-source';
import en from '@/lib/seed-raw/i18n/areas/en/shipments';
import ar from '@/lib/seed-raw/i18n/areas/ar/shipments';
import { CommsTab } from '../shipment-tabs';

const shipment = { id: 'shp_comms', tracking_number: 'COMMS', service_type: 'delivery', status: 'pending' };

beforeEach(() => {
  vi.spyOn(ds, 'ui_list_resource_v1').mockResolvedValue({ rows: [], total: 0, page: 0, page_size: 25 });
});

afterEach(() => {
  vi.restoreAllMocks();
  clearToasts();
  localStorage.removeItem('console-v2.locale');
});

describe.each([
  { locale: 'en', copy: en.shipments.comms },
  { locale: 'ar', copy: ar.shipments.comms },
] as const)('shipment communications ($locale)', ({ locale, copy }) => {
  it('shows the preview, sends without pinning it and confirms the actual channel', async () => {
    const user = userEvent.setup();
    const preview = vi
      .spyOn(ds, 'previewCommsChannel')
      .mockResolvedValueOnce({ channel: 'whatsapp', reason: null })
      .mockResolvedValue({ channel: 'sms', reason: null });
    const enqueue = vi.spyOn(ds, 'enqueue_comms_attempt_v1').mockResolvedValue({
      ok: true,
      status: 'queued',
      channel: 'sms',
      shipment_id: shipment.id,
      comms_attempt_id: 'call',
      template_id: null,
      correlation_id: 'correlation',
      settings_resolution_id: 'policy',
    });
    renderWithProviders(<CommsTab shipment={shipment} />, { locale, capabilities: ['comms.write'] });
    expect((await screen.findByText(copy.channels.whatsapp)).tagName).toBe('BDI');
    expect(preview).toHaveBeenCalledWith(shipment.id);
    expect(enqueue).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: copy.sendNow }));
    expect(enqueue).toHaveBeenCalledWith({ shipment_id: shipment.id });
    expect(await screen.findByText(copy.channels.sms)).toBeInTheDocument();
    await waitFor(() =>
      expect(getToasts()).toContainEqual(
        expect.objectContaining({
          tone: 'good',
          message: copy.messageQueuedForDelivery.replace('{channel}', copy.channels.sms),
        }),
      ),
    );
  });

  it('explains a refusal and disables sending until a fresh preview succeeds', async () => {
    const user = userEvent.setup();
    vi.spyOn(ds, 'previewCommsChannel')
      .mockResolvedValueOnce({ channel: null, reason: 'comms_no_eligible_channel' })
      .mockResolvedValue({ channel: 'sms', reason: null });
    renderWithProviders(<CommsTab shipment={shipment} />, { locale, capabilities: ['comms.write'] });
    expect(await screen.findByText(copy.noEligibleChannel)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: copy.sendNow })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: copy.checkAgain }));
    expect(await screen.findByText(copy.channels.sms)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: copy.sendNow })).toBeEnabled();
  });

  it('refreshes the reason when consent is withdrawn between preview and send', async () => {
    const user = userEvent.setup();
    vi.spyOn(ds, 'previewCommsChannel')
      .mockResolvedValueOnce({ channel: 'sms', reason: null })
      .mockResolvedValue({ channel: null, reason: 'comms_no_eligible_channel' });
    vi.spyOn(ds, 'enqueue_comms_attempt_v1').mockRejectedValue(new Error('comms_no_eligible_channel'));
    renderWithProviders(<CommsTab shipment={shipment} />, { locale, capabilities: ['comms.write'] });
    await screen.findByText(copy.channels.sms);
    await user.click(screen.getByRole('button', { name: copy.sendNow }));
    expect(await screen.findByText(copy.noEligibleChannel)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: copy.sendNow })).toBeDisabled();
    expect(getToasts().some((toast) => toast.tone === 'good')).toBe(false);
  });

  it('does not request recipient eligibility without send permission', async () => {
    const preview = vi.spyOn(ds, 'previewCommsChannel');
    renderWithProviders(<CommsTab shipment={shipment} />, { locale, capabilities: ['shipments.read'] });
    expect(await screen.findByText(copy.permissionRequired)).toBeInTheDocument();
    expect(screen.getByText(copy.sendNow).closest('button')).toBeDisabled();
    expect(preview).not.toHaveBeenCalled();
  });
});
