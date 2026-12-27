import { beforeEach, describe, expect, it, vi } from 'vitest';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import * as source from '@/lib/data-source/driver-requests';
import { renderWithProviders } from '@/test/render';
import { RunDriverRequests } from './dispatch-run-side';

const request: source.StopHandoverRequest = {
  id: 'task_1',
  route_stop_id: 'stop_1',
  shipment_id: 'shipment_1',
  tracking_number: 'MSX-1001',
  requested_by_user_id: 'driver_1',
  target_driver_user_id: 'driver_2',
  target_driver_name: 'Second Driver',
  reason: 'Flat tire',
  created_at: '2026-12-25T08:00:00.000Z',
};
const show = () =>
  renderWithProviders(<RunDriverRequests runId="run_1" driverLabelForId={() => 'someone'} />);

describe('stops a driver asked to hand over', () => {
  beforeEach(() => vi.restoreAllMocks());

  it('names the parcel, the driver who should take it and the reason, for the open run only', async () => {
    const list = vi.spyOn(source, 'listStopHandoverRequests').mockResolvedValue([request]);
    show();
    expect(await screen.findByText('MSX-1001')).toBeInTheDocument();
    expect(screen.getByText('to Second Driver')).toBeInTheDocument();
    expect(screen.getByText('Reason: Flat tire')).toBeInTheDocument();
    expect(list).toHaveBeenCalledWith('run_1');
  });

  it('says so when there is none', async () => {
    vi.spyOn(source, 'listStopHandoverRequests').mockResolvedValue([]);
    show();
    expect(await screen.findByText('No driver requests.')).toBeInTheDocument();
  });

  it('a failed read is not shown as an empty list, and can be tried again', async () => {
    const list = vi.spyOn(source, 'listStopHandoverRequests').mockRejectedValue(new Error('offline'));
    show();
    const retry = await screen.findByRole('button', { name: /retry|try again/i }, { timeout: 5000 });
    expect(screen.queryByText('No driver requests.')).not.toBeInTheDocument();
    list.mockResolvedValue([request]);
    await userEvent.click(retry);
    expect(await screen.findByText('MSX-1001')).toBeInTheDocument();
  });
});
