// pickup-assign-form.test.tsx: what the pickup assignment form sends, refuses and says (#1735).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import * as api from '@/lib/api';
import * as source from '@/lib/data-source/field-operations';
import { findUntranslated } from '@/test/helpers/untranslated';
import { renderWithProviders, type RenderWithProvidersOptions } from '@/test/render';
import { PickupAssignForm, type AssignableWave } from './pickup-assign-form';

const CHOICES: source.PickupAssignmentOptions = {
  drivers: [
    { value: 'driver-1', label: 'Test Driver One' },
    { value: 'driver-2', label: 'Test Driver Two' },
  ],
  vehicles: [{ value: 'vehicle-1', label: 'TST 1001', sub: 'Test Hub' }],
  partners: [{ value: 'partner-1', label: 'Test Partner' }],
};
const FREE: AssignableWave = { route_run_id: 'run-1' };
const OWNED: AssignableWave = { route_run_id: 'run-2', driver_user_id: 'driver-1' };

function mount(waves: AssignableWave[], options: RenderWithProvidersOptions = { capabilities: ['all'] }) {
  const onAssigned = vi.fn();
  const onDone = vi.fn();
  renderWithProviders(
    <PickupAssignForm
      waves={waves}
      orgId="org-1"
      onAssigned={onAssigned}
      onDone={onDone}
      onCancel={() => undefined}
    />,
    options,
  );
  return { onAssigned, onDone };
}

describe('PickupAssignForm', () => {
  const assign = vi.spyOn(api, 'assign_pickup_wave_v1');
  beforeEach(() => {
    localStorage.clear();
    vi.spyOn(source, 'pickupAssignmentChoices').mockResolvedValue(CHOICES);
    assign.mockReset().mockImplementation(async (id, target) => ({ ok: true, wave_id: id, target }));
  });
  afterEach(() => vi.clearAllMocks());

  it('sends the driver and the vehicle', async () => {
    const user = userEvent.setup();
    const { onAssigned, onDone } = mount([FREE]);
    await user.click(await screen.findByRole('button', { name: 'Assign' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Choose a driver.');
    expect(assign).not.toHaveBeenCalled();

    await user.selectOptions(screen.getByLabelText('Driver'), 'driver-2');
    await user.selectOptions(screen.getByLabelText('Vehicle'), 'vehicle-1');
    await user.click(screen.getByRole('button', { name: 'Assign' }));
    await waitFor(() =>
      expect(onDone).toHaveBeenCalledWith({ waveId: 'run-1', count: 1, ownerLabel: 'Test Driver Two' }),
    );
    expect(onAssigned).toHaveBeenCalledOnce();
    expect(assign).toHaveBeenCalledWith(
      'run-1',
      expect.objectContaining({
        organization_id: 'org-1',
        route_run_id: 'run-1',
        driver_user_id: 'driver-2',
        vehicle_id: 'vehicle-1',
      }),
    );
    expect(assign.mock.calls[0]?.[1]).not.toHaveProperty('partner');
  });

  it('asks for a reason before an owned wave moves to a partner', async () => {
    const user = userEvent.setup();
    mount([OWNED]);
    await user.click(await screen.findByLabelText('Partner'));
    await user.selectOptions(screen.getByRole('combobox', { name: 'Partner' }), 'partner-1');
    await user.click(screen.getByRole('button', { name: 'Assign' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Enter why the wave moves to a partner.');
    expect(assign).not.toHaveBeenCalled();

    await user.type(screen.getByLabelText('Reason for the change'), 'Driver is off');
    await user.click(screen.getByRole('button', { name: 'Assign' }));
    await waitFor(() => expect(assign).toHaveBeenCalledOnce());
    const payload = assign.mock.calls[0]?.[1];
    expect(payload).toMatchObject({
      partner: { partner_id: 'partner-1', partner_name: 'Test Partner' },
      reassignment_reason: 'Driver is off',
    });
    expect(payload).not.toHaveProperty('driver_user_id');
    expect(payload).not.toHaveProperty('vehicle_id');
  });

  it('retries only the refused wave, with the same key', async () => {
    const user = userEvent.setup();
    assign.mockImplementationOnce(async () => {
      throw new Error('assign_pickup_wave_v1 vehicle capacity exceeded (9 boxes > 5 capacity)');
    });
    const { onAssigned, onDone } = mount([FREE, { route_run_id: 'run-3' }]);
    await user.selectOptions(await screen.findByLabelText('Driver'), 'driver-1');
    await user.click(screen.getByRole('button', { name: 'Assign' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      '1 of 2 waves assigned. The wave has more boxes than this choice can carry.',
    );
    expect(onDone).not.toHaveBeenCalled();
    expect(onAssigned).toHaveBeenCalledOnce();

    await user.click(screen.getByRole('button', { name: 'Assign' }));
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(assign.mock.calls.map(([id]) => id)).toEqual(['run-1', 'run-3', 'run-1']);
    const keys = assign.mock.calls.map(
      ([, target]) => (target as { idempotency_key: string }).idempotency_key,
    );
    expect(keys[2]).toBe(keys[0]);
  });

  it('never repeats server text for an unknown refusal', async () => {
    const user = userEvent.setup();
    assign.mockRejectedValue(new Error('relation "x" does not exist'));
    mount([FREE]);
    await user.selectOptions(await screen.findByLabelText('Driver'), 'driver-1');
    await user.click(screen.getByRole('button', { name: 'Assign' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/^The wave was not assigned\. Try again\.$/);
  });

  it('locks without fleet.write', async () => {
    mount([FREE], { capabilities: ['pickups.read'] });
    expect(await screen.findByRole('button', { name: /Assign/ })).toBeDisabled();
  });

  it('offers a retry when the choices do not load', async () => {
    vi.spyOn(source, 'pickupAssignmentChoices').mockRejectedValue(new Error('timeout'));
    mount([FREE]);
    expect(await screen.findByText('Drivers, vehicles and partners did not load.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Retry|Try again/ })).toBeEnabled();
  });

  it('reads in Arabic', async () => {
    vi.spyOn(source, 'pickupAssignmentChoices').mockResolvedValue({
      drivers: [],
      vehicles: [],
      partners: [],
    });
    mount([OWNED], { capabilities: ['all'], locale: 'ar' });
    expect(await screen.findByRole('button', { name: 'إسناد' })).toBeInTheDocument();
    expect(findUntranslated(document.querySelector('form')!)).toEqual([]);
  });
});
