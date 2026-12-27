import { useMutation, useQueryClient } from '@tanstack/react-query';
import { removeSettingsOverride, type SettingsOverride } from './data-source/settings-overrides';

export type { OverrideRemoval, SettingsOverride } from './data-source/settings-overrides';

export function useRemoveSettingsOverride(override: SettingsOverride) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (reason: string) => removeSettingsOverride(override, reason),
    onSettled: () => {
      for (const queryKey of [
        ['settings_resolution', override.category],
        ['workflow_stage_bindings'],
        ['list', 'settings_versions'],
      ]) {
        void client.invalidateQueries({ queryKey });
      }
    },
  });
}

/** The message key for a refused removal. */
export function overrideRemovalFailure(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  if (message.includes('settings_override_in_use')) return 'settingsOverrides.failed.inUse';
  if (message.includes('settings_override_not_removable')) return 'settingsOverrides.failed.notRemovable';
  if (message.includes('settings_override_changed')) return 'settingsOverrides.failed.changed';
  if (/denied|permission/i.test(message)) return 'settingsOverrides.failed.denied';
  return 'settingsOverrides.failed.other';
}
