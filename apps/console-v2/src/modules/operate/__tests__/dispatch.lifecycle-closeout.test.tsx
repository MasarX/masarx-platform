import { describe, it, expect, vi } from 'vitest';
import {
  installDispatchLifecycleMocks,
  proofArtifactMocks,
  mockSuccessfulShipmentContextRead,
  expectShipmentContextRead,
} from './dispatch.lifecycle.fixtures';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { renderWithProviders } from '@/test/render';
import { clearToasts, getToasts } from '@/components/toastStore';
import { DispatchModule } from '@/modules/operate/dispatch';
import userEvent from '@testing-library/user-event';
import * as api from '@/lib/api';
import * as ds from '@/lib/data-source';

describe('DispatchModule lifecycle wiring', () => {
  installDispatchLifecycleMocks();

  it('exposes failed delivery attempt reasons in the stop closeout modal', async () => {
    clearToasts();
    const user = userEvent.setup();
    vi.mocked(api.resolveMobilePolicy).mockResolvedValue({
      category: 'pod_policy',
      value: {
        requirements: {
          completed: {
            photo_required: true,
            signature_required: true,
            min_artifact_count: 2,
          },
        },
      },
      resolved_from: 'global',
      ladder_path: [],
      settings_resolution_id: 'srlv_pod_strict',
      override_of: null,
      resolver: 'resolve_pod_policy',
    });
    const realList = ds.ui_list_resource_complete;
    const listSpy = vi.spyOn(ds, 'ui_list_resource_complete').mockImplementation(async (resource, opts) => {
      const result = await realList(resource, opts);
      if (resource === 'route_runs') {
        return {
          ...result,
          rows: result.rows.map((row) => ({
            ...row,
            metadata: {
              ...((row as Record<string, unknown>).metadata as Record<string, unknown> | undefined),
              route_departure: { confirmed_at: '2026-05-07T09:00:00.000Z' },
            },
          })),
        };
      }
      if (resource === 'shipment_actions') {
        return {
          ...result,
          rows: [
            {
              id: 'sact_failed_attempt_readback',
              shipment_id: 'shp_9381201',
              route_stop_id: 'rs_44000',
              action_data: {
                route_stop_id: 'rs_44000',
                delivery_attempt: {
                  outcome: 'not_delivered',
                  reason: 'phone_unreachable',
                  dispatch_exception_reason: 'phone_unreachable',
                },
              },
              timestamp: '2026-05-22T09:05:00.000Z',
            },
          ],
          total: 1,
        };
      }
      if (resource !== 'tasks') return result;
      return {
        ...result,
        rows: result.rows.map((row) =>
          String((row as Record<string, unknown>).task_type ?? '') === 'route_stop_execute'
            ? { ...row, task_type: undefined, task_type_key: 'route_stop_execute', status: 'open' }
            : row,
        ),
      };
    });

    try {
      renderWithProviders(<DispatchModule />, { capabilities: ['all'] });
      await waitFor(() => {
        expect(screen.getAllByRole('button', { name: /^Close stop$/i }).length).toBeGreaterThan(0);
      });
      const enabledCloseout = screen
        .getAllByRole('button', { name: /^Close stop$/i })
        .find((button) => !button.hasAttribute('disabled'));
      expect(enabledCloseout).toBeTruthy();
      await user.click(enabledCloseout!);
      const dialog = await screen.findByRole('dialog', { name: /close stop/i });
      const failureReasonSelect = within(dialog).getByTestId(
        'route-stop-failure-reason',
      ) as HTMLSelectElement;
      expect(within(dialog).getByRole('option', { name: /Phone unreachable/i })).toBeInTheDocument();
      const failureReasonButton = within(dialog).getByTestId(
        'route-stop-failure-reason-button-phone_unreachable',
      );
      await user.click(failureReasonButton);
      expect(failureReasonSelect.value).toBe('phone_unreachable');
      expect(failureReasonButton).toHaveAttribute('aria-pressed', 'true');
      expect(dialog).toHaveAttribute('data-failure-reason', 'phone_unreachable');
      fireEvent.change(failureReasonSelect, { target: { value: 'phone_unreachable' } });
      expect(failureReasonSelect.value).toBe('phone_unreachable');
      expect(proofArtifactMocks.register).not.toHaveBeenCalled();
    } finally {
      listSpy.mockRestore();
    }
  }, 15000);

  it('blocks full delivery closeout until required POD photo proof is selected', async () => {
    clearToasts();
    const user = userEvent.setup();
    vi.mocked(api.resolveMobilePolicy).mockResolvedValue({
      category: 'pod_policy',
      value: {
        requirements: {
          completed: {
            photo_required: true,
            min_artifact_count: 1,
          },
        },
      },
      resolved_from: 'global',
      ladder_path: [],
      settings_resolution_id: 'srlv_pod_photo_required',
      override_of: null,
      resolver: 'resolve_pod_policy',
    });
    const realList = ds.ui_list_resource_complete;
    const listSpy = vi.spyOn(ds, 'ui_list_resource_complete').mockImplementation(async (resource, opts) => {
      const result = await realList(resource, opts);
      if (resource === 'route_runs') {
        return {
          ...result,
          rows: result.rows.map((row) => ({
            ...row,
            metadata: {
              ...((row as Record<string, unknown>).metadata as Record<string, unknown> | undefined),
              route_departure: { confirmed_at: '2026-05-07T09:00:00.000Z' },
            },
          })),
        };
      }
      if (resource !== 'tasks') return result;
      return {
        ...result,
        rows: result.rows.map((row) =>
          String((row as Record<string, unknown>).task_type ?? '') === 'route_stop_execute'
            ? { ...row, status: 'open' }
            : row,
        ),
      };
    });
    const transitionSpy = vi.spyOn(ds, 'transition_task_v1');

    try {
      renderWithProviders(<DispatchModule />, { capabilities: ['all'] });
      await waitFor(() => {
        expect(screen.getAllByRole('button', { name: /^Close stop$/i }).length).toBeGreaterThan(0);
      });
      const enabledCloseout = screen
        .getAllByRole('button', { name: /^Close stop$/i })
        .find((button) => !button.hasAttribute('disabled'));
      expect(enabledCloseout).toBeTruthy();
      await user.click(enabledCloseout!);
      expect(await screen.findByTestId('route-stop-closeout-modal')).toBeInTheDocument();
      expect(await screen.findByTestId('route-stop-pod-policy-requirements')).toHaveTextContent(
        /photo proof/i,
      );
      const paymentOutcome = screen.queryByTestId('route-stop-payment-outcome');
      if (paymentOutcome) {
        const previewText = screen.getByTestId('route-stop-cod-preview').textContent ?? '';
        const expectedCod = previewText.match(/\b(\d+(?:\.\d+)?)\b/)?.[1] ?? '0';
        await user.selectOptions(paymentOutcome, 'collected');
        await user.selectOptions(screen.getByTestId('route-stop-payment-method'), 'cash');
        fireEvent.change(screen.getByTestId('route-stop-payment-amount'), { target: { value: expectedCod } });
        fireEvent.change(screen.getByTestId('route-stop-payment-receipt'), {
          target: { value: 'cashier-count-77' },
        });
      }
      await user.upload(
        screen.getByTestId('route-stop-signature-file'),
        new File(['signature-proof'], 'signature.png', { type: 'image/png' }),
      );
      fireEvent.click(
        within(screen.getByRole('dialog', { name: /close stop/i })).getByRole('button', {
          name: /^Close stop$/i,
        }),
      );

      await waitFor(() => {
        expect(
          getToasts().some((toast) => toast.message.includes('Photo proof is required by POD policy')),
        ).toBe(true);
      });
      expect(proofArtifactMocks.register).not.toHaveBeenCalled();
      expect(transitionSpy).not.toHaveBeenCalled();
      clearToasts();
    } finally {
      listSpy.mockRestore();
    }
  }, 15000);

  it('validates handover signature proof before registering photo artifacts', async () => {
    clearToasts();
    const user = userEvent.setup();
    vi.mocked(api.resolveMobilePolicy).mockResolvedValue({
      category: 'pod_policy',
      value: {
        requirements: {
          completed: {
            photo_required: true,
            min_artifact_count: 1,
          },
        },
      },
      resolved_from: 'global',
      ladder_path: [],
      settings_resolution_id: 'srlv_pod_photo_required',
      override_of: null,
      resolver: 'resolve_pod_policy',
    });
    const realList = ds.ui_list_resource_complete;
    const listSpy = vi.spyOn(ds, 'ui_list_resource_complete').mockImplementation(async (resource, opts) => {
      const result = await realList(resource, opts);
      if (resource === 'route_runs') {
        return {
          ...result,
          rows: result.rows.map((row) => ({
            ...row,
            metadata: {
              ...((row as Record<string, unknown>).metadata as Record<string, unknown> | undefined),
              route_departure: { confirmed_at: '2026-05-07T09:00:00.000Z' },
            },
          })),
        };
      }
      if (resource !== 'tasks') return result;
      return {
        ...result,
        rows: result.rows.map((row) =>
          String((row as Record<string, unknown>).task_type ?? '') === 'route_stop_execute'
            ? { ...row, status: 'open' }
            : row,
        ),
      };
    });
    const transitionSpy = vi.spyOn(ds, 'transition_task_v1');

    try {
      renderWithProviders(<DispatchModule />, { capabilities: ['all'] });
      await waitFor(() => {
        expect(screen.getAllByRole('button', { name: /^Close stop$/i }).length).toBeGreaterThan(0);
      });
      const enabledCloseout = screen
        .getAllByRole('button', { name: /^Close stop$/i })
        .find((button) => !button.hasAttribute('disabled'));
      expect(enabledCloseout).toBeTruthy();
      await user.click(enabledCloseout!);
      expect(await screen.findByTestId('route-stop-closeout-modal')).toBeInTheDocument();
      const paymentOutcome = screen.queryByTestId('route-stop-payment-outcome');
      if (paymentOutcome) {
        const previewText = screen.getByTestId('route-stop-cod-preview').textContent ?? '';
        const expectedCod = previewText.match(/\b(\d+(?:\.\d+)?)\b/)?.[1] ?? '0';
        await user.selectOptions(paymentOutcome, 'collected');
        await user.selectOptions(screen.getByTestId('route-stop-payment-method'), 'cash');
        fireEvent.change(screen.getByTestId('route-stop-payment-amount'), { target: { value: expectedCod } });
        fireEvent.change(screen.getByTestId('route-stop-payment-receipt'), {
          target: { value: 'cashier-count-77' },
        });
      }
      const proofFile = new File(['photo-proof'], 'pod-photo.png', { type: 'image/png' });
      await user.upload(screen.getByTestId('route-stop-photo-file'), proofFile);

      fireEvent.click(
        within(screen.getByRole('dialog', { name: /close stop/i })).getByRole('button', {
          name: /^Close stop$/i,
        }),
      );

      await waitFor(() => {
        expect(
          getToasts().some((toast) => toast.message.includes('Named recipient requires signature proof')),
        ).toBe(true);
      });
      expect(proofArtifactMocks.register).not.toHaveBeenCalled();
      expect(transitionSpy).not.toHaveBeenCalled();
    } finally {
      listSpy.mockRestore();
      clearToasts();
    }
  }, 15000);

  it('accepts pasted POD photo proof and sends it through the backend proof upload path', async () => {
    clearToasts();
    const user = userEvent.setup();
    vi.mocked(api.resolveMobilePolicy).mockResolvedValue({
      category: 'pod_policy',
      value: {
        requirements: {
          completed: {
            photo_required: true,
            min_artifact_count: 1,
          },
        },
      },
      resolved_from: 'global',
      ladder_path: [],
      settings_resolution_id: 'srlv_pod_photo_required',
      override_of: null,
      resolver: 'resolve_pod_policy',
    });
    const realList = ds.ui_list_resource_complete;
    const listSpy = vi.spyOn(ds, 'ui_list_resource_complete').mockImplementation(async (resource, opts) => {
      if (resource === 'shipment_actions') {
        return {
          rows: [
            {
              id: 'shipment_action_route_stop_closeout_1',
              shipment_id: 'shp_9381201',
              route_stop_id: 'rs_44000',
              delivery_completion: {
                route_stop_id: 'rs_44000',
                proof_artifacts: [{ artifact_id: '4d1fbd36-6b6e-4c35-acc4-5e3ad9043830', kind: 'photo' }],
              },
            },
          ],
          total: 1,
        } as Awaited<ReturnType<typeof ds.ui_list_resource_complete>>;
      }
      const result = await realList(resource, opts);
      if (resource === 'route_runs') {
        return {
          ...result,
          rows: result.rows.map((row) => ({
            ...row,
            metadata: {
              ...((row as Record<string, unknown>).metadata as Record<string, unknown> | undefined),
              route_departure: { confirmed_at: '2026-05-07T09:00:00.000Z' },
            },
          })),
        };
      }
      if (resource !== 'tasks') return result;
      return {
        ...result,
        rows: result.rows.map((row) =>
          String((row as Record<string, unknown>).task_type ?? '') === 'route_stop_execute'
            ? { ...row, status: 'open' }
            : row,
        ),
      };
    });
    const transitionSpy = vi.spyOn(ds, 'transition_task_v1');

    try {
      renderWithProviders(<DispatchModule />, { capabilities: ['all'] });
      await waitFor(() => {
        expect(screen.getAllByRole('button', { name: /^Close stop$/i }).length).toBeGreaterThan(0);
      });
      const enabledCloseout = screen
        .getAllByRole('button', { name: /^Close stop$/i })
        .find((button) => !button.hasAttribute('disabled'));
      expect(enabledCloseout).toBeTruthy();
      await user.click(enabledCloseout!);
      expect(await screen.findByTestId('route-stop-closeout-modal')).toBeInTheDocument();
      const paymentOutcome = screen.queryByTestId('route-stop-payment-outcome');
      if (paymentOutcome) {
        const previewText = screen.getByTestId('route-stop-cod-preview').textContent ?? '';
        const expectedCod = previewText.match(/\b(\d+(?:\.\d+)?)\b/)?.[1] ?? '0';
        await user.selectOptions(paymentOutcome, 'collected');
        await user.selectOptions(screen.getByTestId('route-stop-payment-method'), 'cash');
        fireEvent.change(screen.getByTestId('route-stop-payment-amount'), { target: { value: expectedCod } });
        fireEvent.change(screen.getByTestId('route-stop-payment-receipt'), {
          target: { value: 'cashier-count-77' },
        });
      }
      const proofFile = new File(['photo-proof'], 'pod-photo.png', { type: 'image/png' });
      await user.upload(
        screen.getByTestId('route-stop-signature-file'),
        new File(['signature-proof'], 'signature.png', { type: 'image/png' }),
      );
      fireEvent.paste(screen.getByTestId('route-stop-photo-proof-dropzone'), {
        clipboardData: { files: [proofFile] },
      });
      expect(screen.getByTestId('route-stop-photo-file-name')).toHaveTextContent('pod-photo.png selected');

      fireEvent.click(
        within(screen.getByRole('dialog', { name: /close stop/i })).getByRole('button', {
          name: /^Close stop$/i,
        }),
      );

      await waitFor(() => expect(proofArtifactMocks.register).toHaveBeenCalledTimes(2));
      expect(proofArtifactMocks.register).toHaveBeenCalledWith(
        expect.objectContaining({
          artifactKind: 'photo',
          file: proofFile,
          routeStopId: 'rs_44000',
          routeRunId: 'run_2841',
          shipmentId: 'shp_9381201',
        }),
      );
      await waitFor(() => expect(transitionSpy).toHaveBeenCalledTimes(1));
      expect(
        getToasts().some((toast) => toast.message.includes('Photo proof is required by POD policy')),
      ).toBe(false);
    } finally {
      listSpy.mockRestore();
      clearToasts();
    }
  }, 15000);

  it('does not mark stop closeout saved until canonical backend read-back succeeds', async () => {
    clearToasts();
    const user = userEvent.setup();
    const realList = ds.ui_list_resource_complete;
    const listSpy = vi.spyOn(ds, 'ui_list_resource_complete');
    listSpy.mockImplementation(async (resource, opts) => {
      const result = await realList(resource, opts);
      if (resource === 'route_runs') {
        return {
          ...result,
          rows: result.rows.map((row) => ({
            ...row,
            metadata: {
              ...((row as Record<string, unknown>).metadata as Record<string, unknown> | undefined),
              route_departure: { confirmed_at: '2026-05-07T09:00:00.000Z' },
            },
          })),
        };
      }
      if (resource !== 'tasks') return result;
      return {
        ...result,
        rows: result.rows.map((row) =>
          String((row as Record<string, unknown>).task_type ?? '') === 'route_stop_execute'
            ? { ...row, status: 'open' }
            : row,
        ),
      };
    });
    const realGet = ds.ui_get_resource_v1;
    const readbackSpy = vi.spyOn(ds, 'ui_get_resource_v1').mockImplementation(async (resource, id) => {
      if (resource === 'route_stops') throw new Error('route stop read-back unavailable');
      return realGet<Record<string, unknown>>(resource, id);
    });
    const transitionSpy = vi.spyOn(ds, 'transition_task_v1');

    try {
      renderWithProviders(<DispatchModule />, { capabilities: ['all'] });
      await waitFor(() => {
        expect(screen.getAllByRole('button', { name: /^Close stop$/i }).length).toBeGreaterThan(0);
      });
      const enabledCloseout = screen
        .getAllByRole('button', { name: /^Close stop$/i })
        .find((button) => !button.hasAttribute('disabled'));
      expect(enabledCloseout).toBeTruthy();
      await user.click(enabledCloseout!);
      expect(await screen.findByTestId('route-stop-closeout-modal')).toBeInTheDocument();
      const paymentOutcome = screen.queryByTestId('route-stop-payment-outcome');
      if (paymentOutcome) {
        const previewText = screen.getByTestId('route-stop-cod-preview').textContent ?? '';
        const expectedCod = previewText.match(/\b(\d+(?:\.\d+)?)\b/)?.[1] ?? '0';
        await user.selectOptions(paymentOutcome, 'collected');
        await user.selectOptions(screen.getByTestId('route-stop-payment-method'), 'cash');
        fireEvent.change(screen.getByTestId('route-stop-payment-amount'), { target: { value: expectedCod } });
        fireEvent.change(screen.getByTestId('route-stop-payment-receipt'), {
          target: { value: 'cashier-count-77' },
        });
      }
      const proofFile = new File(['signature-proof'], 'signature.png', { type: 'image/png' });
      await user.upload(screen.getByTestId('route-stop-signature-file'), proofFile);
      const dialog = screen.getByRole('dialog', { name: /close stop/i });
      const modalCloseButton = within(dialog).getByRole('button', { name: /^Close stop$/i });
      expect(modalCloseButton).not.toBeDisabled();
      fireEvent.click(modalCloseButton);

      await waitFor(() => expect(transitionSpy).toHaveBeenCalledTimes(1));
      await waitFor(() => {
        expect(readbackSpy.mock.calls.some(([resource]) => resource === 'tasks')).toBe(true);
        expect(readbackSpy.mock.calls.some(([resource]) => resource === 'route_stops')).toBe(true);
      });
      expect(await screen.findByTestId('route-stop-closeout-modal')).toBeInTheDocument();
      expect(
        getToasts().some((toast) => toast.message.includes('Stop closeout could not be saved. Try again.')),
      ).toBe(true);
      expect(getToasts().some((toast) => toast.message.includes('Stop closeout saved'))).toBe(false);
      expect(proofArtifactMocks.register).toHaveBeenCalledTimes(1);
      expect(await screen.findByTestId('route-stop-closeout-modal')).toBeInTheDocument();
      clearToasts();
    } finally {
      listSpy.mockRestore();
      readbackSpy.mockRestore();
    }
  }, 15000);

  it('opens shipment context in place from the Dispatch stop shipment reference', async () => {
    const user = userEvent.setup();
    const shipmentReadSpy = mockSuccessfulShipmentContextRead();
    renderWithProviders(<DispatchModule />, { capabilities: ['all'] });

    const firstStop = await waitFor(() => {
      const row = document.querySelector('.dnd-stop') as HTMLElement | null;
      expect(row).not.toBeNull();
      return row!;
    });
    const shipmentButtons = within(firstStop)
      .getAllByRole('button')
      .filter((button) => {
        const label = button.textContent ?? '';
        return /SHP-|shp_/i.test(label);
      });
    expect(shipmentButtons.length).toBeGreaterThan(0);

    await user.click(shipmentButtons[0]!);

    const drawer = await waitFor(() => {
      expect(document.querySelector('.drawer')).not.toBeNull();
      return document.querySelector('.drawer') as HTMLElement;
    });
    expect(window.location.pathname).toBe('/operate/dispatch');
    expect(window.location.search).toBe('');
    expect(within(drawer).getByRole('tab', { name: 'Timeline' })).toHaveAttribute('aria-selected', 'true');
    await expectShipmentContextRead(drawer, shipmentReadSpy);
    expect(document.querySelector('.pane')).not.toBeNull();
  });

  it('opens shipment evidence in the current Dispatch drawer instead of routing away', async () => {
    const user = userEvent.setup();
    const shipmentReadSpy = mockSuccessfulShipmentContextRead();
    renderWithProviders(<DispatchModule />, { capabilities: ['all'] });

    const evidenceButtons = await screen.findAllByRole('button', { name: /^Evidence$/i });
    await user.click(evidenceButtons[0]!);

    const drawer = await waitFor(() => {
      const el = document.querySelector('.drawer') as HTMLElement | null;
      expect(el).not.toBeNull();
      expect(within(el!).getByRole('tab', { name: 'Evidence' })).toHaveAttribute('aria-selected', 'true');
      return el!;
    });
    expect(window.location.pathname).toBe('/operate/dispatch');
    expect(window.location.search).toBe('');
    await expectShipmentContextRead(drawer, shipmentReadSpy);
    await waitFor(() => {
      expect(document.body.textContent).toMatch(/Proof of delivery|No proof of delivery/i);
    });
  });

  it('opens shipment proof from the stop closeout modal without leaving Dispatch', async () => {
    const user = userEvent.setup();
    const shipmentReadSpy = mockSuccessfulShipmentContextRead();
    const realList = ds.ui_list_resource_complete;
    const listSpy = vi.spyOn(ds, 'ui_list_resource_complete');
    listSpy.mockImplementation(async (resource, opts) => {
      const result = await realList(resource, opts);
      if (resource === 'route_runs') {
        return {
          ...result,
          rows: result.rows.map((row) => ({
            ...row,
            metadata: {
              ...((row as Record<string, unknown>).metadata as Record<string, unknown> | undefined),
              route_departure: { confirmed_at: '2026-05-07T09:00:00.000Z' },
            },
          })),
        };
      }
      if (resource !== 'tasks') return result;
      return {
        ...result,
        rows: result.rows.map((row) =>
          String((row as Record<string, unknown>).task_type ?? '') === 'route_stop_execute'
            ? { ...row, status: 'open' }
            : row,
        ),
      };
    });

    try {
      renderWithProviders(<DispatchModule />, { capabilities: ['all'] });
      await waitFor(() => {
        expect(screen.getAllByRole('button', { name: /^Close stop$/i }).length).toBeGreaterThan(0);
      });
      const enabledCloseout = screen
        .getAllByRole('button', { name: /^Close stop$/i })
        .find((button) => !button.hasAttribute('disabled'));
      expect(enabledCloseout).toBeTruthy();
      await user.click(enabledCloseout!);

      expect(await screen.findByTestId('route-stop-closeout-modal')).toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: /View shipment proof/i }));

      const drawer = await waitFor(() => {
        const el = document.querySelector('.drawer') as HTMLElement | null;
        expect(el).not.toBeNull();
        expect(within(el!).getByRole('tab', { name: 'Evidence' })).toHaveAttribute('aria-selected', 'true');
        return el!;
      });
      expect(window.location.pathname).toBe('/operate/dispatch');
      expect(window.location.search).toBe('');
      await expectShipmentContextRead(drawer, shipmentReadSpy);
    } finally {
      listSpy.mockRestore();
      shipmentReadSpy.mockRestore();
    }
  }, 10000);
});
