// The create form's map pin: it fills the same coordinate fields that can be typed by hand.
import { describe, expect, it } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '@/test/render';
import { ShipmentsModule } from '@/modules/operate/shipments';
import {
  createSpy,
  fillRequiredDestinationAddress,
  installShipmentCreateMocks,
  mockCreatedShipmentReadback,
  mockMinimalShipmentCreateCatalogs,
} from './shipments-create.fixtures';

async function openForm(user: ReturnType<typeof userEvent.setup>) {
  renderWithProviders(<ShipmentsModule />, { capabilities: ['all'] });
  await user.click(await screen.findByRole('button', { name: /Create shipment/ }));
  const dialog = await screen.findByRole('dialog', { name: 'New shipment' });
  const map = await within(dialog).findByRole('application', { name: 'Delivery point map' });
  return { dialog, map };
}

// jsdom has no PointerEvent, so its coordinates travel on a MouseEvent.
const pointer = (map: HTMLElement, type: string, clientX: number, clientY: number) =>
  fireEvent(map, new MouseEvent(type, { bubbles: true, button: 0, clientX, clientY }));

const value = (dialog: HTMLElement, label: string) =>
  Number((within(dialog).getByLabelText(label) as HTMLInputElement).value);

describe('Create shipment · delivery point', () => {
  installShipmentCreateMocks();

  it('sends the point set with the keyboard as the destination coordinates', async () => {
    const user = userEvent.setup();
    const catalogs = mockMinimalShipmentCreateCatalogs();
    const readback = mockCreatedShipmentReadback({ client_reference_number: 'PIN-001' });
    try {
      const { dialog, map } = await openForm(user);
      map.focus();
      await user.keyboard('{Enter}');
      const latitude = value(dialog, 'Latitude');
      const longitude = value(dialog, 'Longitude');
      expect(latitude).toBeGreaterThan(24.62);
      expect(latitude).toBeLessThan(24.81);
      expect(longitude).toBeGreaterThan(46.55);
      expect(longitude).toBeLessThan(46.8);

      await user.keyboard('{ArrowUp}{ArrowRight}');
      expect(value(dialog, 'Latitude')).toBeGreaterThan(latitude);
      expect(value(dialog, 'Longitude')).toBeGreaterThan(longitude);

      fireEvent.change(within(dialog).getByLabelText('Client reference'), { target: { value: 'PIN-001' } });
      await fillRequiredDestinationAddress(user, dialog);
      const point = { latitude: value(dialog, 'Latitude'), longitude: value(dialog, 'Longitude') };
      await user.click(within(dialog).getByRole('button', { name: 'Create' }));
      await waitFor(() => expect(createSpy).toHaveBeenCalledTimes(1));
      expect(createSpy.mock.calls[0]![0]).toMatchObject({
        destination_address: { ...point, coordinates: point },
      });
    } finally {
      readback.mockRestore();
      catalogs.mockRestore();
    }
  }, 15000);

  it('places a clicked point, removes it, and shows a typed one', async () => {
    const user = userEvent.setup();
    const catalogs = mockMinimalShipmentCreateCatalogs();
    try {
      const { dialog, map } = await openForm(user);
      expect(within(dialog).queryByTestId('shipment-location-pin')).toBeNull();
      pointer(map, 'pointerdown', 500, 100);
      pointer(map, 'pointerup', 500, 100);
      expect(within(dialog).getByTestId('shipment-location-pin')).toBeInTheDocument();
      // A drag moves the map and leaves the point where it is.
      const before = value(dialog, 'Longitude');
      pointer(map, 'pointerdown', 500, 100);
      pointer(map, 'pointermove', 540, 100);
      pointer(map, 'pointerup', 540, 100);
      expect(value(dialog, 'Longitude')).toBe(before);

      await user.click(within(dialog).getByRole('button', { name: 'Remove point' }));
      expect((within(dialog).getByLabelText('Latitude') as HTMLInputElement).value).toBe('');
      expect(within(dialog).queryByTestId('shipment-location-pin')).toBeNull();

      fireEvent.change(within(dialog).getByLabelText('Latitude'), { target: { value: '21.5' } });
      fireEvent.change(within(dialog).getByLabelText('Longitude'), { target: { value: '39.2' } });
      expect(within(dialog).getByTestId('shipment-location-pin')).toBeInTheDocument();
    } finally {
      catalogs.mockRestore();
    }
  });

  it('moves focus to the field an error names and opens the coordinates for it', async () => {
    const user = userEvent.setup();
    const catalogs = mockMinimalShipmentCreateCatalogs();
    try {
      const { dialog } = await openForm(user);
      expect(within(dialog).queryByRole('alert')).toBeNull();
      const create = within(dialog).getByRole('button', { name: 'Create' });
      await user.click(create);
      const reference = within(dialog).getByLabelText('Client reference');
      expect(within(dialog).getByRole('alert')).toHaveTextContent('Client reference is required.');
      await waitFor(() => expect(reference).toHaveFocus());
      expect(reference).toHaveAttribute('aria-invalid', 'true');
      expect(reference).toHaveAccessibleDescription('Client reference is required.');

      fireEvent.change(reference, { target: { value: 'PIN-002' } });
      expect(within(dialog).queryByRole('alert')).toBeNull();
      await fillRequiredDestinationAddress(user, dialog, { latitude: '24.7' });
      await user.click(create);
      const longitude = within(dialog).getByLabelText('Longitude');
      await waitFor(() => expect(longitude).toHaveFocus());
      expect(longitude.closest('details')).toHaveAttribute('open');
      expect(createSpy).not.toHaveBeenCalled();
    } finally {
      catalogs.mockRestore();
    }
  });
});
