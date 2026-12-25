import { describe, it, expect, vi } from 'vitest';
import { installDispatchLifecycleMocks, openFirstStopMenu } from './dispatch.lifecycle.fixtures';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { renderWithProviders } from '@/test/render';
import { DispatchModule, buildRouteStopCloseoutPayload, fieldopsReassignRequestsForRun, parseProofGeostamp, routeStopCodPreview, routeRunDepartureConfirmedAt, routeRunAssignmentIsVisibleInDispatch, routeRunDispatchGateFingerprint, routeStopReassignOwnerTargetForRun, routeStopCloseoutActionMatches, routeStopCloseoutDisabledReason, routeStopLoadScanStatus, routeStopPodProofRequirements, sanitizeLast4 } from '@/modules/operate/dispatch';
import userEvent from '@testing-library/user-event';
import * as api from '@/lib/api';
import * as ds from '@/lib/data-source';

describe('DispatchModule lifecycle wiring', () => {
  installDispatchLifecycleMocks();

  it('builds canonical delivery closeout proof payloads for route-stop completion', () => {
    const signatureArtifactId = '4d1fbd36-6b6e-4c35-acc4-5e3ad9043830';
    const photoArtifactId = '22222222-2222-4222-8222-222222222222';

    const { payload, deliveryCompletion, paymentCollection } = buildRouteStopCloseoutPayload({
      stopId: 'rs_44000',
      shipmentId: 'shp_9381201',
      completionKind: 'full',
      deliveredBoxNumbers: '1 2',
      expectedCod: 580,
      currency: 'SAR',
      paymentOutcome: 'collected',
      paymentMethod: 'cash',
      paymentAmount: '580',
      receiptContext: 'cashier-count-77',
      notes: 'Recipient signed at front door',
      handoverMode: 'named_recipient',
      handoverModeRow: {
        value: 'named_recipient',
        label: 'Named recipient',
        metadata: { requires_signature: true },
      },
      recipientName: 'Noura Al Saud',
      recipientIdentityKind: 'national_id',
      recipientIdentityLast4: 'ID-009876',
      otpLast4: 'OTP-4321',
      signatureArtifactId,
      photoArtifactId,
      capturedAt: '2026-05-07T09:30:00.000Z',
      latitude: '24.7136',
      longitude: '46.6753',
      accuracyM: '8',
    });

    expect(paymentCollection).toMatchObject({
      required: true,
      outcome: 'collected',
      method: 'cash',
      expected_amount: 580,
      collected_amount: 580,
      variance_amount: 0,
      has_discrepancy: false,
      discrepancy_kind: 'matched',
      currency: 'SAR',
      receipt_context: 'cashier-count-77',
    });
    expect(deliveryCompletion).toMatchObject({
      completion_kind: 'full',
      delivered_box_numbers: [1, 2],
      handover_mode: 'named_recipient',
      recipient_name: 'Noura Al Saud',
      recipient_identity_kind: 'national_id',
      recipient_identity_last4: '9876',
      otp_confirmed: true,
      otp_last4: '4321',
      signature_artifact_id: signatureArtifactId,
      photo_artifact_id: photoArtifactId,
      artifact_ids: [signatureArtifactId, photoArtifactId],
      captured_at: '2026-05-07T09:30:00.000Z',
      geostamp: { latitude: 24.7136, longitude: 46.6753, accuracy_m: 8 },
      notes: 'Recipient signed at front door',
      completion_notes: 'Recipient signed at front door',
    });
    expect(payload).toMatchObject({
      route_stop_id: 'rs_44000',
      shipment_id: 'shp_9381201',
      completion_kind: 'full',
      handover_mode: 'named_recipient',
      signature_artifact_id: signatureArtifactId,
      artifact_ids: [signatureArtifactId, photoArtifactId],
      pod: expect.objectContaining({
        signature_artifact_id: signatureArtifactId,
        recipient_identity_last4: '9876',
        otp_last4: '4321',
        geostamp: { latitude: 24.7136, longitude: 46.6753, accuracy_m: 8 },
      }),
      delivery_completion: expect.objectContaining({
        pod: expect.objectContaining({ signature_artifact_id: signatureArtifactId }),
      }),
      route_stop_completion: expect.objectContaining({
        payment_collection: expect.objectContaining({ collected_amount: 580 }),
      }),
    });
  });

  it('builds canonical failed-attempt payloads for route-stop exception closeout', () => {
    const { payload, deliveryCompletion, paymentCollection } = buildRouteStopCloseoutPayload({
      stopId: 'rs_44000',
      shipmentId: 'shp_9381201',
      failureReason: 'phone_unreachable',
      expectedCod: 580,
      handoverMode: 'named_recipient',
      handoverModeRow: {
        value: 'named_recipient',
        label: 'Named recipient',
        metadata: { requires_signature: true },
      },
      notes: 'Browser failed attempt proof',
      capturedAt: '2026-05-22T09:30:00.000Z',
    });

    expect(paymentCollection).toMatchObject({
      required: true,
      outcome: 'refused',
      expected_amount: 580,
      collected_amount: 0,
      variance_amount: 580,
      discrepancy_kind: 'refused',
    });
    expect(deliveryCompletion).toMatchObject({
      completion_kind: 'not_delivered',
      status_reason: 'phone_unreachable',
      exception_reason: 'phone_unreachable',
      delivery_attempt: expect.objectContaining({
        outcome: 'not_delivered',
        reason: 'phone_unreachable',
        dispatch_exception_reason: 'phone_unreachable',
        route_stop_outcome: 'attempted',
      }),
    });
    expect(payload).toMatchObject({
      route_stop_id: 'rs_44000',
      shipment_id: 'shp_9381201',
      route_stop_completion: expect.objectContaining({
        payment_collection: expect.objectContaining({
          outcome: 'refused',
          collected_amount: 0,
        }),
        delivery_attempt: expect.objectContaining({
          dispatch_exception_reason: 'phone_unreachable',
        }),
      }),
      status_reason: 'phone_unreachable',
      outcome_reason: 'phone_unreachable',
      exception_reason: 'phone_unreachable',
      payment_outcome: 'refused',
      delivery_attempt: expect.objectContaining({
        reason: 'phone_unreachable',
      }),
    });
    expect(payload.delivery_completion).toBeUndefined();
    expect(payload).not.toHaveProperty('handover_mode');
    expect(payload.pod).not.toHaveProperty('handover_mode');
    expect(payload.route_stop_completion).not.toHaveProperty('handover_mode');
    expect((payload.route_stop_completion as Record<string, unknown>).pod).not.toHaveProperty('handover_mode');
  });

  it('matches failed-attempt closeout shipment actions during backend readback', () => {
    expect(routeStopCloseoutActionMatches({
      shipment_id: 'shipment-1',
      action_data: {
        route_stop_completion: {
          route_stop_id: 'route-stop-1',
          completion_kind: 'not_delivered',
          delivery_attempt: {
            outcome: 'not_delivered',
            reason: 'phone_unreachable',
          },
        },
      },
    }, 'route-stop-1')).toBe(true);
  });

  it('keeps proof helpers strict for signatures, identity last-4, geostamp, and departure gating', () => {
    expect(sanitizeLast4('ID-009876')).toBe('9876');
    expect(parseProofGeostamp('24.7136', '46.6753', '8')).toEqual({
      latitude: 24.7136,
      longitude: 46.6753,
      accuracy_m: 8,
    });
    expect(() => parseProofGeostamp('24.7136', '', '')).toThrow(/both latitude and longitude/i);
    expect(() =>
      buildRouteStopCloseoutPayload({
        stopId: 'rs_44000',
        shipmentId: 'shp_9381201',
        completionKind: 'full',
        expectedCod: 580,
        handoverMode: 'named_recipient',
        handoverModeRow: {
          value: 'named_recipient',
          label: 'Named recipient',
          metadata: { requires_signature: true },
        },
      }),
    ).toThrow(/Payment outcome is required/i);
    expect(() =>
      buildRouteStopCloseoutPayload({
        stopId: 'rs_44000',
        shipmentId: 'shp_9381201',
        completionKind: 'full',
        expectedCod: 580,
        paymentOutcome: 'collected',
        paymentMethod: 'cash',
        paymentAmount: '580',
        handoverMode: 'named_recipient',
        handoverModeRow: {
          value: 'named_recipient',
          label: 'Named recipient',
          metadata: { requires_signature: true },
        },
      }),
    ).toThrow(/Receipt context is required/i);
    expect(() =>
      buildRouteStopCloseoutPayload({
        stopId: 'rs_44000',
        shipmentId: 'shp_9381201',
        completionKind: 'full',
        handoverMode: 'named_recipient',
        handoverModeRow: {
          value: 'named_recipient',
          label: 'Named recipient',
          metadata: { requires_signature: true },
        },
      }),
    ).toThrow(/requires a signature artifact ID/i);
    expect(routeStopCodPreview(580, 'SAR', 'collected', '580')).toMatchObject({
      label: expect.stringMatching(/Add receipt context/i),
      tone: 'warn',
    });
    expect(routeStopCodPreview(580, 'SAR', 'collected', '500', 'cashier-count-77')).toMatchObject({
      varianceAmount: 80,
      discrepancyKind: 'shortfall',
      hasDiscrepancy: true,
      tone: 'danger',
    });
    expect(routeStopCloseoutDisabledReason({
      task: { id: 'tsk_route_stop_44000' },
      departureConfirmedAt: null,
    })).toMatch(/Confirm departure before closing stops/i);
    expect(routeStopCloseoutDisabledReason({
      task: { id: 'tsk_route_stop_44000' },
      departureConfirmedAt: '2026-05-07T09:00:00.000Z',
    })).toBeNull();
    expect(routeStopCloseoutDisabledReason({
      task: { id: 'tsk_route_stop_44000', status: 'completed' },
      departureConfirmedAt: '2026-05-07T09:00:00.000Z',
    })).toMatch(/already closed/i);
  });

  it('derives route-stop proof requirements from row-driven POD policy', () => {
    expect(routeStopPodProofRequirements({
      requirements: {
        completed: {
          photo_required: true,
          signature_required: true,
          otp_required: false,
          identity_confirmation_required: true,
          min_artifact_count: 2,
        },
      },
    })).toEqual({
      photoRequired: true,
      signatureRequired: true,
      otpRequired: false,
      identityRequired: true,
      minArtifactCount: 2,
      label: 'Full delivery needs photo proof, signature proof, recipient identity, 2 proof artifacts.',
    });
  });

  it('requires assignment and route-stop execute task readback before assignment is visibly complete', () => {
    const assignments = [
      { route_run_id: 'run_1', assignment_status: 'assigned' },
    ];
    const tasks = [
      { task_type_key: 'route_stop_execute', resource_type: 'route_stop', resource_id: 'stop_1' },
    ];

    expect(routeRunAssignmentIsVisibleInDispatch('run_1', ['stop_1'], assignments, tasks)).toBe(true);
    expect(routeRunAssignmentIsVisibleInDispatch('run_1', ['stop_1', 'stop_2'], assignments, tasks)).toBe(false);
    expect(routeRunAssignmentIsVisibleInDispatch('run_1', ['stop_2'], assignments, tasks)).toBe(false);
    expect(routeRunAssignmentIsVisibleInDispatch('run_1', ['stop_1'], [], tasks)).toBe(false);
    expect(routeRunAssignmentIsVisibleInDispatch(
      'run_1',
      ['stop_1'],
      [{ route_run_id: 'run_1', assignment_status: 'cancelled' }],
      tasks,
    )).toBe(false);
  });

  it('surfaces only pending Mobile V2 reassignment recovery tasks for the active run', () => {
    const tasks = [
      {
        id: 'task_mobile_pending',
        task_type_key: 'dispatch_exception_review',
        resource_type: 'route_stop',
        resource_id: 'stop_1',
        status: 'open',
        created_at: '2026-06-01T08:00:00.000Z',
        metadata: {
          mobile_v2_reassign_request: true,
          source_route_run_id: 'run_1',
          target_driver_user_id: 'driver_2',
          reason: 'Vehicle issue',
        },
      },
      {
        id: 'task_driver_request',
        task_type_key: 'dispatch_exception_review',
        resource_type: 'route_stop',
        resource_id: 'stop_3',
        status: 'open',
        created_at: '2026-06-01T07:00:00.000Z',
        metadata: {
          fieldops_reassignment_request_id: 'request_1',
          source_route_run_id: 'run_1',
          target_driver_user_id: 'driver_3',
        },
      },
      {
        id: 'task_mobile_done',
        task_type_key: 'dispatch_exception_review',
        resource_type: 'route_stop',
        resource_id: 'stop_2',
        status: 'completed',
        created_at: '2026-06-01T08:05:00.000Z',
        metadata: {
          mobile_v2_reassign_request: true,
          source_route_run_id: 'run_1',
        },
      },
      {
        id: 'task_other_review',
        task_type_key: 'dispatch_exception_review',
        resource_type: 'route_stop',
        resource_id: 'stop_4',
        status: 'open',
        metadata: { source_route_run_id: 'run_1' },
      },
      {
        id: 'task_ndr',
        task_type_key: 'dispatch_exception_review',
        resource_type: 'shipment',
        resource_id: 'shipment_1',
        status: 'open',
        metadata: { source_route_run_id: 'run_1' },
      },
    ];

    expect(fieldopsReassignRequestsForRun('run_1', tasks).map((task) => task.id)).toEqual([
      'task_mobile_pending',
      'task_driver_request',
    ]);
    expect(fieldopsReassignRequestsForRun('run_2', tasks)).toEqual([]);
  });

  it('derives visible stop-level load scan status for operators', () => {
    expect(routeStopLoadScanStatus({ load_scan_count: 0 })).toMatchObject({
      label: 'Not scanned',
      tone: 'neutral',
    });
    expect(routeStopLoadScanStatus({ load_scan_count: 1, last_load_scanned_at: '2026-05-07T10:00:00.000Z' })).toMatchObject({
      label: 'Loaded',
      tone: 'good',
    });
    expect(routeStopLoadScanStatus({ load_scan_count: 2, load_scan_status: 'duplicate' })).toMatchObject({
      label: 'Scanned 2 times',
      tone: 'warn',
    });
  });

  it('keeps scan-out freshness tied to load-critical route changes only', () => {
    const assignedRun = {
      id: 'run_1',
      status: 'assigned',
      driver_user_id: 'driver_1',
      vehicle_id: 'veh_1',
    };
    const departedRun = { ...assignedRun, status: 'departed' };
    const assignment = {
      assignment_status: 'assigned',
      assignment_version: 2,
      driver_user_id: 'driver_1',
      vehicle_id: 'veh_1',
    };

    expect(routeRunDispatchGateFingerprint(assignedRun, assignment, 'stop_a')).toEqual(
      routeRunDispatchGateFingerprint(departedRun, assignment, 'stop_a'),
    );
    expect(routeRunDispatchGateFingerprint(assignedRun, assignment, 'stop_a')).not.toEqual(
      routeRunDispatchGateFingerprint(
        { ...assignedRun, driver_user_id: 'driver_2' },
        { ...assignment, driver_user_id: 'driver_2', assignment_version: 3 },
        'stop_a',
      ),
    );
    expect(routeRunDispatchGateFingerprint(assignedRun, assignment, 'stop_a')).not.toEqual(
      routeRunDispatchGateFingerprint(assignedRun, assignment, 'stop_a|stop_b'),
    );
  });

  it('builds stop reassignment targets from the target run owner contract', () => {
    expect(routeStopReassignOwnerTargetForRun(
      { driver_user_id: null, vehicle_id: null },
      {
        assignment_mode: 'internal_driver',
        driver_user_id: 'driver_2',
        vehicle_id: 'veh_2',
        partner: null,
      },
    )).toEqual({
      driver_user_id: 'driver_2',
      vehicle_id: 'veh_2',
    });

    expect(routeStopReassignOwnerTargetForRun(
      { driver_user_id: null, vehicle_id: null },
      {
        assignment_mode: 'internal_driver',
        driver_user_id: null,
        vehicle_id: null,
        partner: null,
      },
    )).toBeNull();
  });

  it('resolves departure confirmation from route departure metadata', () => {
    expect(routeRunDepartureConfirmedAt(null)).toBeNull();
    expect(routeRunDepartureConfirmedAt({ metadata: {} })).toBeNull();
    expect(
      routeRunDepartureConfirmedAt({
        metadata: { route_departure: { confirmed_at: '2026-05-07T14:59:00.000Z' } },
      }),
    ).toBe('2026-05-07T14:59:00.000Z');
  });

  it('locks stop closeout buttons until route departure is confirmed', async () => {
    const realComplete = ds.ui_list_resource_complete;
    const listSpy = vi.spyOn(ds, 'ui_list_resource_complete').mockImplementation(async (resource, opts) => {
      const result = await realComplete(resource, opts);
      if (resource !== 'route_stops' || result.rows.length > 0) return result;
      return {
        ...result,
        total: 3,
        rows: [0, 1, 2].map((index) => ({
          id: `rs_${44000 + index}`,
          organization_id: 'org_rashed',
          route_run_id: 'run_2841',
          client_id: 'client_demo',
          shipment_id: `shp_938${String(1201 + index).padStart(4, '0')}`,
          stop_kind: 'delivery',
          sequence_order: index + 1,
          planned_window_start_at: '2026-04-25T11:00:00Z',
          planned_window_end_at: '2026-04-25T13:00:00Z',
          metadata: {},
          created_at: '2026-04-25T07:30:00Z',
          updated_at: '2026-04-25T08:12:00Z',
        })),
      };
    });

    try {
      renderWithProviders(<DispatchModule />, { capabilities: ['all'] });

      const closeStop = (await openFirstStopMenu()).getByRole('menuitem', { name: /Close stop/i });
      expect(closeStop).toHaveAttribute('aria-disabled', 'true');
      await waitFor(() =>
        expect(closeStop).toHaveTextContent(/Confirm departure before closing stops/i),
      );
      fireEvent.click(closeStop);
      expect(screen.queryByTestId('route-stop-closeout-modal')).not.toBeInTheDocument();
    } finally {
      listSpy.mockRestore();
    }
  });

  it('keeps stop closeout permission-gated after route departure is confirmed', async () => {
    const user = userEvent.setup();
    vi.mocked(api.resolveMobilePolicy).mockResolvedValue({
      category: 'pod_policy',
      value: { requirements: {} },
      resolved_from: 'global',
      ladder_path: [],
      settings_resolution_id: 'srlv_pod_empty',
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
      renderWithProviders(<DispatchModule />, {
        capabilities: ['routes.read', 'routes.write', 'shipments.read'],
      });
      await waitFor(() => {
        expect(api.resolveMobilePolicy).toHaveBeenCalled();
      });
      await waitFor(() => {
        expect(screen.getAllByRole('button', { name: /Close stop/i }).length).toBeGreaterThan(0);
      });
      const closeoutButtons = screen.getAllByRole('button', { name: /Close stop/i });
      expect(closeoutButtons.every((button) => button.hasAttribute('disabled'))).toBe(true);
      expect(screen.getAllByText(/Task Completion permission required/i).length).toBeGreaterThan(0);
      await user.click(closeoutButtons[0]);
      expect(screen.queryByTestId('route-stop-closeout-modal')).not.toBeInTheDocument();
      expect(transitionSpy).not.toHaveBeenCalled();
    } finally {
      listSpy.mockRestore();
    }
  });

  it('keeps cross-tenant dispatch lifecycle actions inspectable but not mutable', async () => {
    const user = userEvent.setup();
    const runReason = 'Switch to the organization that owns this run before changing it.';
    const stopReason = 'Switch to the organization that owns this stop before changing it.';
    const bulkStopReason = 'Switch to the organization that owns the selected stops before moving them.';
    const realComplete = ds.ui_list_resource_complete;
    vi.spyOn(ds, 'ui_list_resource_complete').mockImplementation(async (resource, opts) => {
      const result = await realComplete(resource, opts);
      if (resource === 'route_runs' || resource === 'route_run_directory') {
        return {
          ...result,
          rows: result.rows.map((row) => ({
            ...row,
            organization_id: 'org_other_tenant',
          })),
        };
      }
      if (resource === 'route_stops') {
        return {
          ...result,
          rows: result.rows.map((row) => ({
            ...row,
            organization_id: 'org_other_tenant',
          })),
        };
      }
      return result;
    });
    const reconcileSpy = vi.spyOn(ds, 'route_run_scan_out_reconciliation_v1');
    const confirmSpy = vi.spyOn(ds, 'ui_confirm_route_run_departure_v1');
    const assignSpy = vi.spyOn(ds, 'ui_execute_route_run_assign_v1');
    const reassignSpy = vi.spyOn(ds, 'ui_execute_route_stop_reassign_v1');
    const scanSpy = vi.spyOn(ds, 'record_scan_event_v1');
    const transitionSpy = vi.spyOn(ds, 'transition_task_v1');

    renderWithProviders(<DispatchModule />, {
      identity: {
        capabilities: ['all'],
        user: { organization_id: 'org_platform_home', access_scope_type: 'platform' },
        scope: { tenant: { id: 'org_rashed', label: 'First Tenant', rank: 2 } },
      },
    });

    const reconcile = await screen.findByRole('button', { name: /Check load/i });
    const confirm = screen.getByRole('button', { name: /Confirm departure/i });
    await waitFor(() => {
      expect(reconcile).toBeDisabled();
      expect(reconcile).toHaveAttribute('title', runReason);
      expect(confirm).toBeDisabled();
      expect(confirm).toHaveAttribute('title', runReason);
    });
    await user.click(reconcile).catch(() => undefined);
    await user.click(confirm).catch(() => undefined);

    const assignButtons = await screen.findAllByRole('button', { name: /Assign driver/i });
    expect(assignButtons.length).toBeGreaterThan(0);
    expect(assignButtons[0]).toBeDisabled();
    expect(assignButtons[0]).toHaveAttribute('title', runReason);
    await user.click(assignButtons[0]).catch(() => undefined);

    const scanButtons = await screen.findAllByRole('button', { name: /Scan load/i });
    expect(scanButtons.length).toBeGreaterThan(0);
    expect(scanButtons[0]).toBeDisabled();
    expect(scanButtons[0]).toHaveAttribute('title', stopReason);
    await user.click(scanButtons[0]).catch(() => undefined);

    const menu = await openFirstStopMenu();
    for (const name of [/Close stop/i, /Move to another run/i]) {
      const item = menu.getByRole('menuitem', { name });
      expect(item).toHaveAttribute('aria-disabled', 'true');
      expect(item).toHaveTextContent(stopReason);
      fireEvent.click(item);
    }

    await user.click(screen.getAllByLabelText(/Select stop/i)[0]!);
    const reassign = screen.getByRole('button', { name: /Move stops/i });
    expect(reassign).toBeDisabled();
    expect(reassign).toHaveAttribute('title', bulkStopReason);
    await user.click(reassign).catch(() => undefined);

    expect(reconcileSpy).not.toHaveBeenCalled();
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(assignSpy).not.toHaveBeenCalled();
    expect(reassignSpy).not.toHaveBeenCalled();
    expect(scanSpy).not.toHaveBeenCalled();
    expect(transitionSpy).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog', { name: /Assign driver/i })).not.toBeInTheDocument();
    expect(screen.queryByTestId('route-stop-closeout-modal')).not.toBeInTheDocument();
  });

  it('keeps read-only dispatch operators visible but unable to mutate route runs or stops', async () => {
    const confirmSpy = vi.spyOn(ds, 'ui_confirm_route_run_departure_v1');
    const assignSpy = vi.spyOn(ds, 'ui_execute_route_run_assign_v1');
    const assignmentResponseSpy = vi.spyOn(ds, 'ui_execute_route_run_assignment_response_v1');
    const reassignSpy = vi.spyOn(ds, 'ui_execute_route_stop_reassign_v1');
    const scanSpy = vi.spyOn(ds, 'record_scan_event_v1');
    const transitionSpy = vi.spyOn(ds, 'transition_task_v1');

    renderWithProviders(<DispatchModule />, { capabilities: ['routes.read', 'shipments.read'] });

    await waitFor(() => {
      expect(document.querySelector('.run-row.is-active')).not.toBeNull();
    });

    const confirm = screen.getByRole('button', { name: /Confirm departure/i });
    expect(confirm).toBeDisabled();
    expect(screen.getAllByText(/Route update permission required/i).length).toBeGreaterThan(0);
    fireEvent.click(confirm);

    const assignButtons = await screen.findAllByRole('button', { name: /Assign driver/i });
    expect(assignButtons.length).toBeGreaterThan(0);
    expect(assignButtons.every((button) => button.hasAttribute('disabled'))).toBe(true);
    fireEvent.click(assignButtons[0]!);

    const capacityButtons = screen.queryAllByRole('button', { name: /Assign capacity|Capacity assigned/i });
    expect(capacityButtons.every((button) => button.hasAttribute('disabled'))).toBe(true);
    if (capacityButtons[0]) {
      fireEvent.click(capacityButtons[0]);
    }

    const scanButtons = await screen.findAllByRole('button', { name: /Scan load/i });
    expect(scanButtons.length).toBeGreaterThan(0);
    expect(scanButtons.every((button) => button.hasAttribute('disabled'))).toBe(true);
    fireEvent.click(scanButtons[0]!);

    const menu = await openFirstStopMenu();
    for (const name of [/Close stop/i, /Move to another run/i]) {
      const item = menu.getByRole('menuitem', { name });
      expect(item).toHaveAttribute('aria-disabled', 'true');
      expect(item).toHaveTextContent(/permission required/i);
      fireEvent.click(item);
    }

    fireEvent.click(screen.getAllByLabelText(/Select stop/i)[0]!);
    const reassign = screen.getByRole('button', { name: /Move stops/i });
    expect(reassign).toBeDisabled();
    expect(screen.getAllByText(/Route update permission required/i).length).toBeGreaterThan(0);
    fireEvent.click(reassign);
    expect(reassign).toHaveAttribute('title', expect.stringMatching(/Routes Write permission required/i));
    expect(screen.queryByTestId('dispatch-move-panel')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Move here/i })).not.toBeInTheDocument();

    expect(confirmSpy).not.toHaveBeenCalled();
    expect(assignSpy).not.toHaveBeenCalled();
    expect(assignmentResponseSpy).not.toHaveBeenCalled();
    expect(reassignSpy).not.toHaveBeenCalled();
    expect(scanSpy).not.toHaveBeenCalled();
    expect(transitionSpy).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog', { name: /Assign driver/i })).not.toBeInTheDocument();
    expect(screen.queryByTestId('route-stop-closeout-modal')).not.toBeInTheDocument();
  }, 10000);

  it('shows restricted stop details when route rows are readable but stop manifest rows are hidden', async () => {
    const reconcileSpy = vi.spyOn(ds, 'route_run_scan_out_reconciliation_v1');
    const realComplete = ds.ui_list_resource_complete;
    vi.spyOn(ds, 'ui_list_resource_complete').mockImplementation(async (resource, opts) => {
      const result = await realComplete(resource, opts);
      if (resource === 'route_stops') {
        return {
          ...result,
          rows: [],
          total: 0,
        };
      }
      if (resource === 'route_run_directory') {
        return {
          ...result,
          rows: result.rows.map((row) => ({
            ...row,
            stop_count: 2,
          })),
        };
      }
      return result;
    });

    renderWithProviders(<DispatchModule />, { capabilities: ['routes.read', 'shipments.read'] });

    expect(
      await screen.findByText('This run has 2 stops, but you cannot see their details.'),
    ).toBeInTheDocument();
    expect(screen.queryByText('No stops on this run.')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Move stops/i })).toBeDisabled();
    const reconcile = screen.getByRole('button', { name: /Check load/i });
    expect(reconcile).toBeDisabled();
    expect(reconcile).toHaveAttribute('title', 'You cannot see the stop details of this run.');
    expect(reconcile).toHaveTextContent(/Stop details hidden/i);
    fireEvent.click(reconcile);
    expect(reconcileSpy).not.toHaveBeenCalled();
  });
});
