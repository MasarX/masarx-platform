// Queries and writes behind the shipment panel's proof files, inline fields and return request.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { updateResource } from './data-source/resource-update';
import { listShipmentPodAssets } from './data-source/shipment-pod-assets';
import { requestShipmentReturn } from './data-source/shipment-return';
import { qk, refreshShipmentOperationReadModels } from './queries';

export function useShipmentPodAssets(shipmentId: string) {
  return useQuery({
    queryKey: ['shipment_pod_assets', shipmentId],
    queryFn: () => listShipmentPodAssets(shipmentId),
  });
}

export function useUpdateShipmentFields(shipmentId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (patch: Record<string, unknown>) => updateResource('shipments', shipmentId, patch),
    onSuccess: () => refreshShipmentOperationReadModels(qc, shipmentId),
  });
}

export function useRequestShipmentReturn() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: requestShipmentReturn,
    onSuccess: (_result, { shipmentId }) => refreshShipmentOperationReadModels(qc, shipmentId),
    // A refusal may mean the shipment moved on, so read again whether it can still be returned.
    onSettled: (_result, _error, { shipmentId }) =>
      qc.invalidateQueries({ queryKey: qk.shipmentOperationOptions(shipmentId), refetchType: 'active' }),
  });
}
