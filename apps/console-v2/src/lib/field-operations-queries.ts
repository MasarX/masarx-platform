// field-operations-queries.ts: query hooks over lib/data-source/field-operations.ts.
import { useMemo } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  acceptRouteStopReschedule,
  pickupAssignmentChoices,
  pickupRelationshipLabels,
  type PickupLabelKind,
} from './data-source/field-operations';

export function usePickupAssignmentChoices(organizationId: string | null) {
  return useQuery({
    queryKey: ['pickups', 'assignment-choices', organizationId],
    enabled: !!organizationId,
    queryFn: () => pickupAssignmentChoices(organizationId!),
  });
}

/** The same rows with `*_label` names added. Rows show at once; names follow, and stay out if their read fails. */
export function useLabelledPickupRows<T extends Record<string, unknown>>(
  kind: PickupLabelKind,
  rows: T[] | undefined,
): T[] | undefined {
  const idKey = kind === 'shipment' ? 'shipment_id' : 'route_run_id';
  // Owners are part of the key: a reassigned wave needs its names read again.
  const signature = (rows ?? []).map((row) => [
    row[idKey],
    row.branch_id,
    row.driver_user_id,
    row.vehicle_id,
  ]);
  const labels = useQuery({
    queryKey: ['pickups', 'labels', kind, signature],
    enabled: signature.length > 0,
    queryFn: () => pickupRelationshipLabels(kind, rows ?? []),
  }).data;
  return useMemo(
    () => (labels ? rows?.map((row) => ({ ...row, ...labels[`${kind}:${row[idKey]}`] })) : rows),
    [rows, labels, kind, idKey],
  );
}

export function useAcceptRouteStopReschedule() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: acceptRouteStopReschedule,
    // The shipment, its actions, the stop and the task all change.
    onSuccess: () => queryClient.invalidateQueries(),
  });
}
