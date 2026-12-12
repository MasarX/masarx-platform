import { describe, it, expect, vi } from 'vitest';
import { installShipmentCreateMocks, mockShipmentTableRows } from './shipments-create.fixtures';
import { screen, waitFor } from '@testing-library/react';
import { renderWithProviders } from '@/test/render';
import { ShipmentsModule } from '@/modules/operate/shipments';
import userEvent from '@testing-library/user-event';
import * as apiMod from '@/lib/api';

describe('ShipmentsModule · Create-shipment composer', () => {
  installShipmentCreateMocks();

  it('bulk cancel apply calls the canonical batch operation without dry-run', async () => {
    const user = userEvent.setup();
    const batchSpy = vi
      .spyOn(apiMod, 'ui_execute_shipment_batch_operation_v1')
      .mockResolvedValue({ ok: true, count: 1 } as never);
    const listSpy = mockShipmentTableRows();
    try {
      renderWithProviders(<ShipmentsModule />, { capabilities: ['all'] });
      await waitFor(() => {
        expect(document.querySelectorAll('.dt__table tbody tr').length).toBeGreaterThan(0);
      });
      const firstRowCheckbox = screen
        .getAllByRole('checkbox')
        .find((cb) => cb.getAttribute('aria-label') === 'Select row');
      if (!firstRowCheckbox) throw new Error('No row checkbox');
      await user.click(firstRowCheckbox);

      const apply = await screen.findByRole('button', { name: /Bulk cancel apply/i });
      await user.click(apply);

      await waitFor(() => {
        expect(batchSpy).toHaveBeenCalledTimes(1);
      });
      const [ids, op, payload, opts] = batchSpy.mock.calls[0] as [
        string[],
        string,
        Record<string, unknown>,
        { dryRun?: boolean } | undefined,
      ];
      expect(ids.length).toBeGreaterThan(0);
      expect(ids[0]).not.toMatch(/^SHP-/);
      expect(op).toBe('cancel');
      expect(payload).toMatchObject({ source: 'console_v2.shipments.bulk_cancel_apply' });
      expect(!!opts?.dryRun).toBe(false);
    } finally {
      listSpy.mockRestore();
      batchSpy.mockRestore();
    }
  });

  it('bulk print labels calls the canonical print command with selected shipment ids', async () => {
    const user = userEvent.setup();
    const commandSpy = vi.spyOn(apiMod, 'runCommand').mockResolvedValue({
      ok: true,
      command: 'shipments.print_labels',
      params: {},
      dry_run: false,
      settings_resolution_id: 'srlv_bulk_print_test',
      workflow_run_id: 'wfr_bulk_print_test',
    } as never);
    const listSpy = mockShipmentTableRows();
    try {
      renderWithProviders(<ShipmentsModule />, { capabilities: ['all'] });
      await waitFor(() => {
        expect(document.querySelectorAll('.dt__table tbody tr').length).toBeGreaterThan(0);
      });
      const firstRowCheckbox = screen
        .getAllByRole('checkbox')
        .find((cb) => cb.getAttribute('aria-label') === 'Select row');
      if (!firstRowCheckbox) throw new Error('No row checkbox');
      await user.click(firstRowCheckbox);

      const print = await screen.findByRole('button', { name: /Bulk print labels/i });
      await user.click(print);

      await waitFor(() => {
        expect(commandSpy).toHaveBeenCalledTimes(1);
      });
      const [commandKey, params, opts] = commandSpy.mock.calls[0] as [
        string,
        Record<string, unknown>,
        { dryRun?: boolean },
      ];
      expect(commandKey).toBe('shipments.print_labels');
      expect(params).toMatchObject({
        resource_key: 'shipments',
        selection_count: 1,
        job_purpose: 'primary',
        source: 'console_v2.shipments.bulk_print_labels',
      });
      expect(params.selected_ids).toEqual([expect.any(String)]);
      expect((params.selected_ids as string[])[0]).not.toMatch(/^SHP-/);
      expect(!!opts?.dryRun).toBe(false);
    } finally {
      listSpy.mockRestore();
      commandSpy.mockRestore();
    }
  });

  it('ships import intake from the shipments workbench and does not expose unsupported bulk amend execution', async () => {
    renderWithProviders(<ShipmentsModule />, { capabilities: ['all'] });
    expect(screen.getByRole('button', { name: /Import shipments/i })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Bulk amend preview/i })).toBeNull();
    expect(screen.getByRole('button', { name: /Bulk amend \/ cancel/i })).toBeInTheDocument();
  });
});
