import { Platform } from "react-native";

import type { MobileStorageAdapter } from "@masarx/auth/mobile";

type SecureStoreOptions = {
  keychainAccessible?: number;
};

type SecureStoreModule = {
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY?: number;
  getItemAsync: (key: string) => Promise<string | null>;
  setItemAsync: (key: string, value: string, options?: SecureStoreOptions) => Promise<void>;
  deleteItemAsync: (key: string) => Promise<void>;
};

const IOS_DEVICE_ONLY_MIGRATED_KEY = "fieldops_ios_keychain_device_only_v1";
const MIGRATION_STAGING_SUFFIX = ".kcmig";

let secureStorePromise: Promise<SecureStoreModule | null> | null = null;
let sharedMigratedKeysPromise: Promise<Set<string>> | null = null;
const sharedKeyLocks = new Map<string, Promise<unknown>>();
const sharedKeyVersions = new Map<string, number>();

function stagingKeyFor(key: string): string {
  return `${key}${MIGRATION_STAGING_SUFFIX}`;
}

function isIosMigrationEligible(secureStore: SecureStoreModule, key: string): boolean {
  return (
    Platform.OS === "ios" &&
    typeof secureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY === "number" &&
    key !== IOS_DEVICE_ONLY_MIGRATED_KEY &&
    !key.endsWith(MIGRATION_STAGING_SUFFIX)
  );
}

function parseMigratedKeys(raw: string | null): Set<string> {
  if (!raw) return new Set<string>();
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set<string>();
    return new Set(parsed.filter((item): item is string => typeof item === "string" && item.length > 0));
  } catch {
    return new Set<string>();
  }
}

function withKeyLock<T>(key: string, operation: () => Promise<T>): Promise<T> {
  const prev = sharedKeyLocks.get(key) ?? Promise.resolve();
  const next = prev.then(operation, operation);
  const cleanup = next.then(() => undefined, () => undefined);
  sharedKeyLocks.set(key, cleanup);
  void cleanup.then(() => {
    if (sharedKeyLocks.get(key) === cleanup) sharedKeyLocks.delete(key);
  });
  return next;
}

function bumpKeyVersion(key: string): number {
  const next = (sharedKeyVersions.get(key) ?? 0) + 1;
  sharedKeyVersions.set(key, next);
  return next;
}

async function loadSecureStore(): Promise<SecureStoreModule | null> {
  if (secureStorePromise) return secureStorePromise;
  secureStorePromise = (async () => {
    try {
      const mod = (await import("expo-secure-store")) as unknown as Partial<SecureStoreModule>;
      if (
        typeof mod.getItemAsync !== "function" ||
        typeof mod.setItemAsync !== "function" ||
        typeof mod.deleteItemAsync !== "function"
      ) {
        return null;
      }
      return mod as SecureStoreModule;
    } catch {
      return null;
    }
  })();
  return secureStorePromise;
}

function loadSharedMigratedKeys(secureStore: SecureStoreModule): Promise<Set<string>> {
  if (!sharedMigratedKeysPromise) {
    sharedMigratedKeysPromise = secureStore
      .getItemAsync(IOS_DEVICE_ONLY_MIGRATED_KEY)
      .then(parseMigratedKeys)
      .catch(() => new Set<string>());
  }
  return sharedMigratedKeysPromise;
}

async function markKeyMigrated(
  secureStore: SecureStoreModule,
  key: string,
  options: SecureStoreOptions,
): Promise<void> {
  const migrated = await loadSharedMigratedKeys(secureStore);
  if (migrated.has(key)) return;
  migrated.add(key);
  try {
    await secureStore.setItemAsync(
      IOS_DEVICE_ONLY_MIGRATED_KEY,
      JSON.stringify([...migrated]),
      options,
    );
  } catch {
    // Best-effort persistence of the migration set; key itself is already migrated.
  }
}

async function recoverStagedIosValue(
  secureStore: SecureStoreModule,
  key: string,
): Promise<string | null> {
  if (!isIosMigrationEligible(secureStore, key)) return null;
  const stagedKey = stagingKeyFor(key);
  const staged = await secureStore.getItemAsync(stagedKey).catch(() => null);
  if (staged === null) return null;

  const options: SecureStoreOptions = {
    keychainAccessible: secureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
  };
  await withKeyLock(key, async () => {
    const current = await secureStore.getItemAsync(key).catch(() => null);
    if (current !== null) return;
    try {
      await secureStore.setItemAsync(key, staged, options);
      await secureStore.deleteItemAsync(stagedKey).catch(() => undefined);
      await markKeyMigrated(secureStore, key, options);
    } catch {
      // Keep the staged value intact and still return it so the user is never signed out.
    }
  });
  return staged;
}

/**
 * Reads one secure item and rejects when it cannot be read, so "unreadable" is never taken for
 * "absent". Falls back to the iOS accessibility migration staging key if a prior migration was
 * interrupted between delete and re-add.
 */
export async function readSecureItem(key: string): Promise<string | null> {
  const secureStore = await loadSecureStore();
  if (!secureStore) throw new Error("Secure storage is unavailable.");
  const value = await secureStore.getItemAsync(key);
  if (value !== null) return value;
  return recoverStagedIosValue(secureStore, key);
}

export function createFieldOpsStorage(): MobileStorageAdapter {
  if (Platform.OS === "web") {
    const memory = new Map<string, string>();
    let memoryOnly = typeof window === "undefined";

    function browserStorage(): Storage | null {
      if (memoryOnly) return null;
      try {
        return window.localStorage ?? null;
      } catch {
        memoryOnly = true;
        return null;
      }
    }

    return {
      getItem: async (key) => {
        try {
          const storage = browserStorage();
          if (storage) {
            const value = storage.getItem(key);
            if (value === null) memory.delete(key);
            else memory.set(key, value);
            return value;
          }
        } catch {
          memoryOnly = true;
        }
        return memory.get(key) ?? null;
      },
      setItem: async (key, value) => {
        memory.set(key, value);
        try {
          browserStorage()?.setItem(key, value);
        } catch {
          // Keep this adapter in memory mode so stale persisted tokens cannot
          // replace a refreshed session after a failed write.
          memoryOnly = true;
        }
      },
      removeItem: async (key) => {
        memory.delete(key);
        try {
          browserStorage()?.removeItem(key);
        } catch {
          memoryOnly = true;
        }
      },
    };
  }

  const blockedKeys = new Set<string>();

  // expo-secure-store updates kSecValueData without changing kSecAttrAccessible on existing iOS
  // Keychain items. Stage a THIS_DEVICE_ONLY copy first, then take the shared per-key lock and
  // verify no concurrent write superseded the value before replacing the entry.
  async function migrateExistingIosKey(
    secureStore: SecureStoreModule,
    key: string,
    value: string,
    startVersion: number,
    options: SecureStoreOptions,
  ): Promise<void> {
    const stagedKey = stagingKeyFor(key);
    await secureStore.setItemAsync(stagedKey, value, options);
    await withKeyLock(key, async () => {
      if ((sharedKeyVersions.get(key) ?? 0) !== startVersion) {
        const stagedNow = await secureStore.getItemAsync(stagedKey).catch(() => null);
        if (stagedNow === value) {
          await secureStore.deleteItemAsync(stagedKey).catch(() => undefined);
        }
        return;
      }
      const latest = await secureStore.getItemAsync(key);
      if (latest !== value) {
        const stagedNow = await secureStore.getItemAsync(stagedKey).catch(() => null);
        if (stagedNow === value) {
          await secureStore.deleteItemAsync(stagedKey).catch(() => undefined);
        }
        return;
      }
      await secureStore.deleteItemAsync(key);
      await secureStore.setItemAsync(key, value, options);
      await secureStore.deleteItemAsync(stagedKey).catch(() => undefined);
      await markKeyMigrated(secureStore, key, options);
    });
  }

  async function migrateAndWriteIosKey(
    secureStore: SecureStoreModule,
    key: string,
    value: string,
    options: SecureStoreOptions,
  ): Promise<void> {
    const stagedKey = stagingKeyFor(key);
    await secureStore.setItemAsync(stagedKey, value, options);
    await secureStore.deleteItemAsync(key);
    await secureStore.setItemAsync(key, value, options);
    await secureStore.deleteItemAsync(stagedKey).catch(() => undefined);
    await markKeyMigrated(secureStore, key, options);
  }

  return {
    getItem: async (key) => {
      if (blockedKeys.has(key)) return null;
      const secureStore = await loadSecureStore();
      if (!secureStore) {
        blockedKeys.add(key);
        return null;
      }
      try {
        const startVersion = sharedKeyVersions.get(key) ?? 0;
        const value = await secureStore.getItemAsync(key);
        if (!isIosMigrationEligible(secureStore, key)) return value;

        if (value === null) {
          return await recoverStagedIosValue(secureStore, key);
        }

        const options: SecureStoreOptions = {
          keychainAccessible: secureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
        };
        const migrated = await loadSharedMigratedKeys(secureStore);
        if (!migrated.has(key)) {
          try {
            await migrateExistingIosKey(secureStore, key, value, startVersion, options);
          } catch {
            // Never lose or block an existing readable token if accessibility migration fails.
          }
        }
        return value;
      } catch {
        blockedKeys.add(key);
        return null;
      }
    },
    setItem: async (key, value) => {
      const secureStore = await loadSecureStore();
      if (!secureStore) {
        blockedKeys.add(key);
        return;
      }
      bumpKeyVersion(key);
      try {
        await withKeyLock(key, async () => {
          if (typeof secureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY === "number") {
            const options: SecureStoreOptions = {
              keychainAccessible: secureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
            };
            if (isIosMigrationEligible(secureStore, key)) {
              const migrated = await loadSharedMigratedKeys(secureStore);
              if (!migrated.has(key)) {
                await migrateAndWriteIosKey(secureStore, key, value, options);
                return;
              }
            }
            await secureStore.setItemAsync(key, value, options);
          } else {
            await secureStore.setItemAsync(key, value);
          }
        });
        blockedKeys.delete(key);
      } catch {
        blockedKeys.add(key);
      }
    },
    removeItem: async (key) => {
      const secureStore = await loadSecureStore();
      if (!secureStore) {
        blockedKeys.add(key);
        return;
      }
      bumpKeyVersion(key);
      try {
        await withKeyLock(key, async () => {
          await secureStore.deleteItemAsync(key);
          if (isIosMigrationEligible(secureStore, key)) {
            await secureStore.deleteItemAsync(stagingKeyFor(key)).catch(() => undefined);
          }
        });
        blockedKeys.delete(key);
      } catch {
        blockedKeys.add(key);
      }
    },
  };
}
