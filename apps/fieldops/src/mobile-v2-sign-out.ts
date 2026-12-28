import type { MobileStorageAdapter } from "@masarx/auth/mobile";
import type { KeyValueStore, OutboxStore } from "@masarx/mobile-core";

import { clearCompletionReadbacks } from "./mobile-completion-readback-storage";
import { clearEvidenceLocalState } from "./mobile-pending-evidence";
import {
  clearOrQueuePushTokenOnSignOut,
  clearStoredDeviceState,
  queuePendingPushTokenClear,
  runFieldOpsLocalSignOut,
  type FieldOpsPushClearRpc,
} from "./mobile-sign-out";
import { MOBILE_V2_ACTIVE_OPS_SESSION_STORAGE_KEY } from "./mobile-v2-driver-shift";

/** The app-owned stores the V2 shell clears on sign-out (#986). */
export interface MobileV2LocalStores {
  readonly outboxStore: Pick<OutboxStore, "clear" | "list" | "remove">;
  readonly cacheStore: Pick<KeyValueStore, "clear">;
  /** The app's query cache. The V2 shell's own cache is cleared as well. */
  readonly appQueryClient: { clear: () => void };
}

// V2 keeps proof captures in screen state, not in a pending-evidence manager, so none is running.
const NO_PENDING_EVIDENCE = { invalidate: async () => undefined };

export const MOBILE_V2_SIGN_OUT_INCOMPLETE = "mobile_v2_sign_out_incomplete";

/** Runs the shared FieldOps sign-out lifecycle for the V2 shell. Rejects while the driver is still signed in. */
export async function signOutMobileV2(params: {
  readonly auth: { signOut: (options: { scope: "local" }) => Promise<{ error: unknown }> };
  readonly rpc?: FieldOpsPushClearRpc;
  readonly stores: MobileV2LocalStores;
  readonly storage: MobileStorageAdapter;
  readonly shellQueryClient: { clear: () => void };
}): Promise<void> {
  const { stores, storage, rpc } = params;
  const signedOut = await runFieldOpsLocalSignOut({
    clearServerPushToken: () =>
      rpc
        ? clearOrQueuePushTokenOnSignOut(storage, rpc)
        : queuePendingPushTokenClear(storage, { requirePushToken: true }),
    clearLocalData: () => clearCompletionReadbacks(() => clearEvidenceLocalState(NO_PENDING_EVIDENCE,
      () => stores.outboxStore.clear(), () => stores.cacheStore.clear()), async () => null),
    signOutLocal: () => params.auth.signOut({ scope: "local" }),
    clearStoredState: async () => {
      await clearStoredDeviceState(storage);
      // The older screens keep the open shift in the cache store; V2 keeps it in device storage.
      await storage.removeItem(MOBILE_V2_ACTIVE_OPS_SESSION_STORAGE_KEY);
    },
    clearQueryCache: () => {
      params.shellQueryClient.clear();
      stores.appQueryClient.clear();
    },
  });
  if (!signedOut) throw new Error(MOBILE_V2_SIGN_OUT_INCOMPLETE);
}
