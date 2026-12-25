// Proof-of-delivery files of one shipment: the list, and one file fetched through a short-lived signed URL.
import {
  liveBackendUnavailableError,
  liveRpc,
  liveRpcTarget,
  resolve_resource_download_url_v1,
  seed,
} from '../data-source';
import { SEED_MODE_ENABLED } from '../seed-loader';

export interface ShipmentPodAsset {
  artifact_id: string;
  shipment_id: string;
  asset_kind: 'signature' | 'photo' | 'file';
  file_name?: string | null;
  mime_type?: string | null;
  created_at?: string | null;
}

const sampleDrawing = (body: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 480 300"><rect width="480" height="300" fill="white"/>${body}</svg>`;
const SAMPLE_DRAWINGS: Record<string, string> = {
  signature: sampleDrawing(
    '<path d="M60 190c40-120 70-120 60-20s40 40 70-30 50-40 40 20 60 40 90-10 60-20 100 0" fill="none" stroke="black" stroke-width="5"/>',
  ),
  photo: sampleDrawing(
    '<rect x="130" y="90" width="220" height="150" fill="tan" stroke="black" stroke-width="4"/><path d="M130 140h220M240 90v50" stroke="black" stroke-width="4"/>',
  ),
};

function seedAssets(shipmentId: string): ShipmentPodAsset[] {
  const shipment = ((seed.shipments ?? []) as Array<Record<string, unknown>>).find(
    (row) => row.id === shipmentId,
  );
  if (shipment?.status !== 'delivered') return [];
  return (['signature', 'photo'] as const).map((kind) => ({
    artifact_id: `art_${shipmentId}_${kind}`,
    shipment_id: shipmentId,
    asset_kind: kind,
    file_name: `${String(shipment.tracking_number)}-${kind}.svg`,
    mime_type: 'image/svg+xml',
    created_at: String(shipment.updated_at),
  }));
}

export async function listShipmentPodAssets(shipmentId: string): Promise<ShipmentPodAsset[]> {
  const live = await liveRpc<ShipmentPodAsset[]>('ui_list_shipment_pod_assets_v1', {
    p_shipment_id: shipmentId,
  });
  if (live) return Array.isArray(live.data) ? live.data : [];
  return seedAssets(shipmentId);
}

/** The server checks access to the shipment again here, then signs the URL. */
export async function fetchShipmentPodAsset(asset: ShipmentPodAsset): Promise<Blob> {
  if (!liveRpcTarget()) {
    if (!SEED_MODE_ENABLED) throw liveBackendUnavailableError('ui-resource-download');
    return new Blob([SAMPLE_DRAWINGS[asset.asset_kind] ?? ''], { type: 'image/svg+xml' });
  }
  const { url } = await resolve_resource_download_url_v1({
    resource: 'shipment_pod_asset',
    id: asset.artifact_id,
    shipment_id: asset.shipment_id,
  });
  const response = await fetch(url);
  if (!response.ok) throw new Error('The proof file could not be read');
  return response.blob();
}
