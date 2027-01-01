import { liveRpc, seed, state } from '../data-source';

export interface EffectiveSettingHierarchyStep {
  node_id: string;
  node_type: string;
  layer: string;
  depth: number;
  label_en?: string;
  label_ar?: string;
  has_value: boolean;
  is_locked: boolean;
  is_pinned: boolean;
}

export interface EffectiveSettingHierarchy {
  target_node_id: string;
  lineage: EffectiveSettingHierarchyStep[];
  winning_node_id: string | null;
  winning_layer: string | null;
  inherited: boolean;
  locked: boolean;
  lock_node_id: string | null;
  lock_layer: string | null;
  pinned: boolean;
  pin_node_id: string | null;
  pin_layer: string | null;
  can_override: boolean;
  can_reset: boolean;
  can_govern: boolean;
}

export async function readOrganizationSettingsHierarchy(
  categories: string[],
): Promise<Record<string, EffectiveSettingHierarchy>> {
  const live = await liveRpc<Array<Record<string, unknown>>>('organization_settings_hierarchy_read_v1', {
    p_categories: categories,
  });
  if (live) {
    if (!Array.isArray(live.data)) throw new Error('Missing settings hierarchy');
    return Object.fromEntries(live.data.map((row) => [String(row.category), normalizeHierarchy(row)]));
  }
  return Object.fromEntries(categories.map((category) => [category, seedHierarchy(category)]));
}

export async function resetEffectiveSettingOverride(
  category: string,
  nodeId: string,
  reason?: string,
): Promise<'removed' | 'not_set'> {
  const live = await liveRpc<{ outcome?: 'removed' | 'not_set' }>('effective_setting_reset_v1', {
    p_category: category,
    p_target_node_id: nodeId,
    p_change_reason: reason ?? null,
  });
  if (!live?.data?.outcome) throw new Error('Missing settings reset result');
  return live.data.outcome;
}

export async function governEffectiveSetting(
  category: string,
  nodeId: string,
  isLocked: boolean,
  isPinned: boolean,
  reason?: string,
): Promise<void> {
  const live = await liveRpc('effective_setting_governance_v1', {
    p_category: category,
    p_target_node_id: nodeId,
    p_is_locked: isLocked,
    p_is_pinned: isPinned,
    p_change_reason: reason ?? null,
  });
  if (!Array.isArray(live?.data) || !live.data.length) throw new Error('Missing governance result');
}

function normalizeHierarchy(row: Record<string, unknown>): EffectiveSettingHierarchy {
  if (
    typeof row.target_node_id !== 'string' ||
    !Array.isArray(row.lineage) ||
    typeof row.locked !== 'boolean'
  ) {
    throw new Error('Invalid settings hierarchy');
  }
  const lineage = row.lineage;
  return {
    target_node_id: String(row.target_node_id ?? ''),
    lineage: lineage.map((step) => {
      const item = (step ?? {}) as Record<string, unknown>;
      return {
        node_id: String(item.node_id ?? ''),
        node_type: String(item.node_type ?? ''),
        layer: String(item.layer ?? item.node_type ?? ''),
        depth: Number(item.depth ?? 0),
        label_en: typeof item.label_en === 'string' ? item.label_en : undefined,
        label_ar: typeof item.label_ar === 'string' ? item.label_ar : undefined,
        has_value: item.has_value === true,
        is_locked: item.is_locked === true,
        is_pinned: item.is_pinned === true,
      };
    }),
    winning_node_id: typeof row.winning_node_id === 'string' ? row.winning_node_id : null,
    winning_layer: typeof row.winning_layer === 'string' ? row.winning_layer : null,
    inherited: row.inherited === true,
    locked: row.locked === true,
    lock_node_id: typeof row.lock_node_id === 'string' ? row.lock_node_id : null,
    lock_layer: typeof row.lock_layer === 'string' ? row.lock_layer : null,
    pinned: row.pinned === true,
    pin_node_id: typeof row.pin_node_id === 'string' ? row.pin_node_id : null,
    pin_layer: typeof row.pin_layer === 'string' ? row.pin_layer : null,
    can_override: row.can_override === true,
    can_reset: row.can_reset === true,
    can_govern: row.can_govern === true,
  };
}

function seedHierarchy(category: string): EffectiveSettingHierarchy {
  const organizationId = String(state.user.organization_id ?? '');
  const versions = seed.settings_versions as Array<Record<string, unknown>>;
  const own = versions.some(
    (row) =>
      row.category === category &&
      row.scope_type === 'tenant' &&
      row.scope_id === organizationId &&
      row.status === 'active',
  );
  const global = versions.some(
    (row) => row.category === category && row.scope_type === 'global' && row.status === 'active',
  );
  return {
    target_node_id: organizationId,
    lineage: [
      {
        node_id: 'platform',
        node_type: 'platform',
        layer: 'system',
        depth: 1,
        has_value: global,
        is_locked: false,
        is_pinned: false,
      },
      {
        node_id: organizationId,
        node_type: 'org',
        layer: 'org',
        depth: 0,
        has_value: own,
        is_locked: false,
        is_pinned: false,
      },
    ],
    winning_node_id: own ? organizationId : global ? 'platform' : null,
    winning_layer: own ? 'org' : global ? 'system' : null,
    inherited: !own && global,
    locked: false,
    lock_node_id: null,
    lock_layer: null,
    pinned: false,
    pin_node_id: null,
    pin_layer: null,
    can_override: false,
    can_reset: false,
    can_govern: false,
  };
}
