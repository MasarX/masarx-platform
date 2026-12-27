// Takes away the value a setting has at one level, so the level above applies again.
import { liveRpc, seed, sleep } from '../data-source';

export interface SettingsOverride {
  category: string;
  /** The default for everyone cannot be taken away. */
  scopeType: 'tenant' | 'client' | 'sender' | 'source';
  scopeId: string;
}

/** `requested` waits for approval; `not_set` means the level had no value of its own. */
export type OverrideRemoval = 'removed' | 'requested' | 'not_set';

export async function removeSettingsOverride(
  override: SettingsOverride,
  reason: string,
): Promise<OverrideRemoval> {
  const live = await liveRpc<{ outcome: OverrideRemoval }>('remove_settings_override_v1', {
    p_args: {
      category: override.category,
      scope_type: override.scopeType,
      scope_id: override.scopeId,
      reason,
    },
  });
  if (live) {
    if (!live.data?.outcome) throw new Error('The setting could not be removed.');
    return live.data.outcome;
  }
  await sleep(20);
  const kept = (seed.settings_versions as Array<Record<string, unknown>>).filter(
    (row) =>
      row.category === override.category &&
      row.scope_type === override.scopeType &&
      row.scope_id === override.scopeId &&
      row.status === 'active',
  );
  for (const row of kept) row.status = 'superseded';
  return kept.length ? 'removed' : 'not_set';
}
