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

let secureStorePromise: Promise<SecureStoreModule | null> | null = null;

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

/** Reads one secure item and rejects when it cannot be read, so "unreadable" is never taken for "absent". */
export async function readSecureItem(key: string): Promise<string | null> {
  const secureStore = await loadSecureStore();
  if (!secureStore) throw new Error("Secure storage is unavailable.");
  return secureStore.getItemAsync(key);
}

const IOS_DEVICE_ONLY_MIGRATED_KEY = "fieldops_ios_keychain_device_only_v1";
const MIGRATION_STAGING_SUFFIX = ".kcmig";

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
  let migratedKeysPromise: Promise<Set<string>> | null = null;

  function loadMigratedKeys(secureStore: SecureStoreModule): Promise<Set<string>> {
    if (!migratedKeysPromise) {
      migratedKeysPromise = secureStore
        .getItemAsync(IOS_DEVICE_ONLY_MIGRATED_KEY)
        .then(parseMigratedKeys)
        .catch(() => new Set<string>());
    }
    return migratedKeysPromise;
  }

  async function markKeyMigrated(
    secureStore: SecureStoreModule,
    key: string,
    options: SecureStoreOptions,
  ): Promise<void> {
    const migrated = await loadMigratedKeys(secureStore);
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

  // expo-secure-store updates kSecValueData without changing kSecAttrAccessible on existing iOS
  // Keychain items. Stage a THIS_DEVICE_ONLY copy first so an interrupted delete+add never loses
  // an existing user's session token.
  async function migrateIosKeychainValue(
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
        const value = await secureStore.getItemAsync(key);
        if (!isIosMigrationEligible(secureStore, key)) return value;

        const options: SecureStoreOptions = {
          keychainAccessible: secureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
        };
        if (value === null) {
          const stagedKey = stagingKeyFor(key);
          const staged = await secureStore.getItemAsync(stagedKey).catch(() => null);
          if (staged === null) return null;
          try {
            await secureStore.setItemAsync(key, staged, options);
            await secureStore.deleteItemAsync(stagedKey).catch(() => undefined);
            await markKeyMigrated(secureStore, key, options);
          } catch {
            // Keep the staged value and return it so the user is never signed out.
          }
          return staged;
        }

        const migrated = await loadMigratedKeys(secureStore);
        if (!migrated.has(key)) {
          try {
            await migrateIosKeychainValue(secureStore, key, value, options);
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
      try {
        if (typeof secureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY === "number") {
          const options: SecureStoreOptions = {
            keychainAccessible: secureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
          };
          if (isIosMigrationEligible(secureStore, key)) {
            const migrated = await loadMigratedKeys(secureStore);
            if (!migrated.has(key)) {
              await migrateIosKeychainValue(secureStore, key, value, options);
              blockedKeys.delete(key);
              return;
            }
          }
          await secureStore.setItemAsync(key, value, options);
        } else {
          await secureStore.setItemAsync(key, value);
        }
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
      try {
        await secureStore.deleteItemAsync(key);
        if (isIosMigrationEligible(secureStore, key)) {
          await secureStore.deleteItemAsync(stagingKeyFor(key)).catch(() => undefined);
        }
        blockedKeys.delete(key);
      } catch {
        blockedKeys.add(key);
      }
    },
  };
}

