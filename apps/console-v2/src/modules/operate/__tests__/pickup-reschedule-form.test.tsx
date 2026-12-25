// Preview, plain errors and retry of the pickup reschedule form.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/render';
import * as api from '@/lib/api';
import en from '@/lib/seed-raw/i18n/areas/en/operate-queues';
import ar from '@/lib/seed-raw/i18n/areas/ar/operate-queues';
import { PickupRescheduleForm } from '../pickup-reschedule-form';

const resolveSettings = api.resolveSettings;
const request = {
  shipment_id: 'shp_1',
  requested_window_start_at: '2026-07-14T06:00:00Z',
  requested_window_end_at: '2026-07-14T08:00:00Z',
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-07-15T12:00:00Z') });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function renderForm({
  locale = 'en',
  reason = 'Sender asked',
  policy,
}: { locale?: 'en' | 'ar'; reason?: string; policy?: object } = {}) {
  const copy = (locale === 'en' ? en : ar).pickups.reschedule;
  const send = vi.spyOn(api, 'pickup_request_reschedule_v1');
  if (policy) {
    vi.spyOn(api, 'resolveSettings').mockImplementation(async (category, scope) =>
      category === 'pickup_policy' ? ({ value: policy } as never) : resolveSettings(category, scope),
    );
  }
  const onDone = vi.fn();
  renderWithProviders(<PickupRescheduleForm request={request} onDone={onDone} onCancel={() => {}} />, {
    locale,
    capabilities: ['all'],
  });
  const reasonField = await screen.findByLabelText(copy.reason);
  if (reason) fireEvent.change(reasonField, { target: { value: reason } });
  const user = userEvent.setup();
  return {
    copy,
    send,
    onDone,
    user,
    apply: () => user.click(screen.getByRole('button', { name: copy.apply })),
    preview: () => user.click(screen.getByRole('button', { name: locale === 'en' ? 'Preview' : 'معاينة' })),
  };
}

describe('pickup reschedule form', () => {
  it('opens with the current times when the policy has no defaults', async () => {
    // pickup_policy on a server has none of the default window or day settings.
    await renderForm({ policy: { request: { shipment_status: 'pickup_requested' } } });
    expect(screen.getByLabelText('New pickup date')).toHaveValue('2026-07-16');
    expect(screen.getByLabelText('From')).toHaveValue('06:00');
    expect(screen.getByLabelText('To')).toHaveValue('08:00');
  });

  it('previews without a key and without closing', async () => {
    const { send, onDone, preview } = await renderForm();
    send.mockResolvedValue({
      ok: true,
      changed: true,
      window_start_at: '2026-07-16T14:00:00Z',
      window_end_at: '2026-07-16T16:00:00Z',
      route_run_ids: ['run_1'],
    });
    await preview();
    const status = screen.getByRole('status');
    await waitFor(() =>
      expect(status).toHaveTextContent(
        /New window: .*Nothing is saved yet\. The stop in its pickup wave moves too\./,
      ),
    );
    expect(send.mock.calls[0]![0]).toEqual({
      pickup_request_id: 'shp_1',
      window_start_at: '2026-07-16T14:00:00.000Z',
      window_end_at: '2026-07-16T16:00:00.000Z',
      reason: 'Sender asked',
      dry_run: true,
    });
    expect(onDone).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('To'), { target: { value: '17:00' } });
    expect(status).toBeEmptyDOMElement();
  });

  it.each(['en', 'ar'] as const)('explains each refusal in %s and keeps the form open', async (locale) => {
    const { copy, send, onDone, apply } = await renderForm({ locale });
    for (const [code, text] of [
      ['pickup_wave_started', copy.errors.pickup_wave_started],
      ['pickup_status_not_allowed', copy.errors.pickup_status_not_allowed],
      ['window_outside_wave', copy.errors.window_outside_wave],
      ['window_in_past', copy.errors.window_in_past],
      ['pickup_request_not_found', copy.errors.pickup_request_not_found],
      ['some_new_code', copy.errors.failed],
    ] as const) {
      send.mockResolvedValueOnce({ ok: false, error: { code } });
      await apply();
      await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(text));
    }
    send.mockRejectedValueOnce(
      new Error('pickup_request_reschedule_v1 requires shipments.write in the scope of the request'),
    );
    await apply();
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(copy.errors.denied));
    expect(onDone).not.toHaveBeenCalled();
  });

  it('asks for a reason and an end after the start before sending', async () => {
    const { send, apply } = await renderForm({ reason: '' });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    await apply();
    expect(screen.getByRole('alert')).toHaveTextContent('Enter a reason.');
    expect(screen.getByLabelText('Reason')).toBeInvalid();
    fireEvent.change(screen.getByLabelText('To'), { target: { value: '08:00' } });
    await apply();
    expect(screen.getByRole('alert')).toHaveTextContent('Choose an end time after the start time.');
    expect(send).not.toHaveBeenCalled();
  });

  it('retries the same input with the same key and an edited one with a new key', async () => {
    const { send, onDone, apply } = await renderForm();
    send.mockRejectedValue(new Error('Failed to fetch'));
    await apply();
    await screen.findByRole('alert');
    await apply();
    await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'Other reason' } });
    send.mockResolvedValue({ ok: true, changed: true });
    await apply();
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    const keys = send.mock.calls.map(([input]) => input.idempotency_key);
    expect(keys[0]).toBeTruthy();
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[0]);
  });
});
