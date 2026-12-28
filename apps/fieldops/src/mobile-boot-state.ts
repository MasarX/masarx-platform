import type { KeyValueStore } from "@masarx/mobile-core";

export const FIELDOPS_BOOT_STATE_KEYS = [
  "diagnostics_enabled_v1",
  "visibility_mode_v1",
  "route_view_v1",
  "scan_input_mode_v1",
  "platform_override_v1",
  "simulated_speed_kph_v1",
  "simulated_offline_v1",
  "locale_mode_v1",
  "direction_mode_v1",
  "fieldops_active_ops_session_v1",
] as const;

export type FieldOpsBootState = Partial<Record<(typeof FIELDOPS_BOOT_STATE_KEYS)[number], unknown>>;

export type FieldOpsAuthOfflineReadiness = {
  authReady: boolean;
  hasSession: boolean;
  offlineScopeBound: boolean;
};

/** The shell must never expose offline actions before auth and scope binding are complete. */
export function isFieldOpsAuthOfflineReady(input: FieldOpsAuthOfflineReadiness): boolean {
  return input.authReady && input.hasSession && input.offlineScopeBound;
}

/**
 * Reads all local boot preferences through one query. The store remains the
 * source of truth and each read is independent, so a missing preference never
 * prevents the other preferences from loading.
 */
export async function loadFieldOpsBootState(store: KeyValueStore): Promise<FieldOpsBootState> {
  const entries = await Promise.all(
    FIELDOPS_BOOT_STATE_KEYS.map(async (key) => [key, await store.get(key).catch(() => null)] as const),
  );
  return Object.fromEntries(entries) as FieldOpsBootState;
}
