import { liveRpc } from '../data-source';

export interface EffectiveSettingHierarchy {
  target_node_id: string;
  settings_version_id: string;
  value: unknown;
  value_redacted: boolean;
  schema_version: number;
  lineage: {
    node_id: string;
    layer: string;
    label_en?: string;
    label_ar?: string;
    has_value: boolean;
    is_locked: boolean;
    is_pinned: boolean;
  }[];
  winning_node_id: string;
  inherited: boolean;
  locked: boolean;
  lock_node_id: string | null;
  can_override: boolean;
  can_reset: boolean;
  can_govern: boolean;
}

export async function readOrganizationSettingsHierarchy(categories: string[]) {
  type Row = EffectiveSettingHierarchy & { category: string };
  const live = await liveRpc<Row[]>('organization_settings_hierarchy_read_v1', { p_categories: categories });
  const result: Record<string, EffectiveSettingHierarchy> = {};
  if (!live) return result; // Seed mode only has the organization settings store.
  if (!Array.isArray(live.data)) throw new Error('Missing settings hierarchy');
  for (const row of live.data) {
    if (row.settings_version_id === null && row.winning_node_id === null) continue;
    if (
      !categories.includes(row.category) ||
      typeof row.target_node_id !== 'string' ||
      !row.target_node_id ||
      !row.winning_node_id ||
      typeof row.settings_version_id !== 'string' ||
      !row.settings_version_id ||
      !Number.isInteger(row.schema_version) ||
      row.schema_version < 1 ||
      !('value' in row) ||
      typeof row.value_redacted !== 'boolean' ||
      !Array.isArray(row.lineage) ||
      !row.lineage.some((step) => step.node_id === row.winning_node_id) ||
      [row.locked, row.inherited, row.can_override, row.can_reset, row.can_govern].some(
        (v) => typeof v !== 'boolean',
      )
    )
      throw new Error('Invalid settings hierarchy');
    result[row.category] = row;
  }
  return result;
}

type Change =
  | { action: 'governance'; p_is_locked: boolean; p_is_pinned: boolean }
  | { action: 'override'; p_value: unknown; p_change_reason?: string }
  | { action: 'reset' };

export async function changeEffectiveSetting(
  category: string,
  hierarchy: EffectiveSettingHierarchy,
  { action, ...args }: Change,
) {
  const live = await liveRpc(`effective_setting_${action}_v1`, {
    p_category: category,
    p_target_node_id: hierarchy.target_node_id,
    p_expected_version_id: hierarchy.settings_version_id,
    ...(action === 'override' && { p_schema_version: hierarchy.schema_version }),
    ...args,
  });
  const data = live?.data;
  if (
    action === 'reset'
      ? (data as { outcome?: string })?.outcome !== 'removed'
      : !Array.isArray(data) || !data[0]?.settings_version_id
  )
    throw new Error('Missing settings change result');
  return data;
}
