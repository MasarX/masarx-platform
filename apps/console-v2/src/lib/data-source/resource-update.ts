import { liveRpc, objectRecord, RESOURCE_DATA, sleep } from '../data-source';
import type { ResourceRow } from './shared';

/**
 * Changes fields of one registry record through `ui_update_resource_v1` and returns the row the server
 * read back. The server accepts only columns the registry marks editable and checks the write permission.
 */
export async function updateResource(resource: string, id: string, patch: ResourceRow): Promise<ResourceRow> {
  const live = await liveRpc<ResourceRow>('ui_update_resource_v1', {
    p_resource: resource,
    p_id: id,
    p_patch: patch,
  });
  if (live) {
    const row = objectRecord(live.data);
    if (!Object.keys(row).length) throw new Error('ui_update_resource_v1 returned no record');
    return row;
  }
  await sleep(40);
  const row = (RESOURCE_DATA()[resource] ?? []).find((candidate) => String(candidate.id) === id);
  if (!row) throw new Error('ui_update_resource_v1 resource not available');
  return Object.assign(row, patch);
}
