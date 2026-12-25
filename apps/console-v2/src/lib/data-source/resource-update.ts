// Generic single-record edit through ui_update_resource_v1. The server accepts only columns the read registry marks
// editable (`edit_mode` inline, modal or form) and checks the resource and column capabilities on every call.
import {
  hasCapability,
  liveRpcTarget,
  liveBackendUnavailableError,
  objectRecord,
  RESOURCE_DATA,
  seed,
} from '../data-source';
import { SEED_MODE_ENABLED } from '../seed-loader';

const EDITABLE_MODES = new Set(['inline', 'modal', 'form']);

export interface RegistryColumn extends Record<string, unknown> {
  key: string;
  edit_mode?: string | null;
  edit_permission?: string | null;
}

/** The columns of a resource that the registry lets the console edit. */
export function editableColumns(registry: unknown, resource: string): RegistryColumn[] {
  const columns = objectRecord(objectRecord(registry)[resource]).columns;
  if (!Array.isArray(columns)) return [];
  return (columns as RegistryColumn[]).filter((column) =>
    EDITABLE_MODES.has(String(column?.edit_mode ?? '').toLowerCase()),
  );
}

function denied(message: string): Error {
  return Object.assign(new Error(message), { code: '42501' });
}

/** Saves `patch` on one record and returns the record as the server stored it. */
export async function updateResource<T extends Record<string, unknown> = Record<string, unknown>>(
  resource: string,
  id: string,
  patch: Record<string, unknown>,
): Promise<T> {
  const target = liveRpcTarget();
  if (target) {
    const { data, error } = await target.rpc<T>('ui_update_resource_v1', {
      p_resource: resource,
      p_id: id,
      p_patch: patch,
    });
    if (error) {
      const { message, code } = error as { message?: string; code?: string };
      throw Object.assign(new Error(message ?? 'ui_update_resource_v1 failed'), { code });
    }
    if (!data || typeof data !== 'object') throw new Error('ui_update_resource_v1 returned no record');
    return data;
  }

  if (!SEED_MODE_ENABLED) throw liveBackendUnavailableError('ui_update_resource_v1');
  const registry = objectRecord(seed.ui_read_registry);
  const capability = objectRecord(registry[resource]).capability_write as string | undefined;
  const columns = editableColumns(registry, resource);
  for (const key of Object.keys(patch)) {
    const column = columns.find((item) => item.key === key);
    if (!column) throw new Error(`ui_update_resource_v1 column not editable: ${key}`);
    if (!hasCapability(column.edit_permission)) throw denied('ui_update_resource_v1 resource not available');
  }
  const row = (RESOURCE_DATA()[resource] ?? []).find((item) => objectRecord(item).id === id) as T | undefined;
  if (!row || !hasCapability(capability)) throw denied('ui_update_resource_v1 resource not available');
  return { ...Object.assign(row, patch) };
}
