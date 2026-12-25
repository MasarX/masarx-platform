import { createUiClient } from "@masarx/api";
import { downloadTrustedFile } from "../../../../../../packages/ui/src/file-download";
import { safeDownloadUrls } from "../../../../../../packages/ui/src/url-guard";
import { buildListFilters } from "../../../_kit/workbench-state";

/** The download route answers at most this many files in one call. */
export const LABEL_BATCH = 20;

export type LabelResult = { saved: number; failed: number; missing: number };

/** The newest label of each shipment. */
export async function readLabelIds(
  shipmentIds: string[],
): Promise<Map<string, string>> {
  const list = await createUiClient().listResource(
    "labels",
    buildListFilters({ picked: { shipment_id: shipmentIds }, q: "" }),
    200,
    0,
    { key: "created_at", direction: "desc" },
  );
  const newest = new Map<string, string>();
  for (const label of list.items) {
    const shipment = String(label.shipment_id ?? "");
    if (shipment && label.id && !newest.has(shipment))
      newest.set(shipment, String(label.id));
  }
  return newest;
}

/** Signed addresses from the Portal's own download route, which checks access to each label. */
async function labelUrls(
  labelIds: string[],
  basePath: string,
): Promise<string[]> {
  const query = new URLSearchParams({
    resource: "labels",
    ids: labelIds.join(","),
  });
  const response = await fetch(`${basePath}/api/resource-download?${query}`, {
    headers: { accept: "application/json" },
    credentials: "include",
  });
  const answer = (await response.json().catch(() => null)) as {
    urls?: string[];
  } | null;
  return safeDownloadUrls(answer?.urls ?? []);
}

export async function labelUrl(
  labelId: string,
  basePath: string,
): Promise<string> {
  const [url] = await labelUrls([labelId], basePath);
  if (!url) throw new Error("label_unavailable");
  return url;
}

export async function saveLabels(
  labelIds: string[],
  basePath: string,
): Promise<{ saved: number; failed: number }> {
  let saved = 0;
  for (let start = 0; start < labelIds.length; start += LABEL_BATCH) {
    for (const url of await labelUrls(
      labelIds.slice(start, start + LABEL_BATCH),
      basePath,
    )) {
      if (await downloadTrustedFile(url)) saved += 1;
    }
  }
  return { saved, failed: labelIds.length - saved };
}

export async function saveShipmentLabels(
  shipmentIds: string[],
  basePath: string,
): Promise<LabelResult> {
  const labels = await readLabelIds(shipmentIds);
  return {
    ...(await saveLabels([...labels.values()], basePath)),
    missing: shipmentIds.length - labels.size,
  };
}
