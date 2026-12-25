import { Platform } from "react-native";

import type { MobileStorageAdapter } from "@masarx/auth/mobile";
import type { StoreScope } from "@masarx/mobile-core";

import { MOBILE_ATTESTATION_KEY_ID_STORAGE_KEY } from "./mobile-attestation-envelope";
import {
  MOBILE_V2_ACTIVE_OPS_SESSION_STORAGE_KEY,
  MOBILE_V2_DEVICE_ID_STORAGE_KEY,
  MOBILE_V2_DEVICE_INSTALL_ID_STORAGE_KEY,
} from "./mobile-v2-driver-shift";

type SecureStoreModule = {
  getItemAsync: (key: string) => Promise<string | null>;
  setItemAsync: (key: string, value: string) => Promise<void>;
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

/** Values the server binds to one user and organization. Display choices and the auth session stay shared. */
export const IDENTITY_STORAGE_KEYS: readonly string[] = [
  MOBILE_V2_DEVICE_ID_STORAGE_KEY,
  MOBILE_V2_DEVICE_INSTALL_ID_STORAGE_KEY,
  MOBILE_V2_ACTIVE_OPS_SESSION_STORAGE_KEY,
  MOBILE_ATTESTATION_KEY_ID_STORAGE_KEY,
];

/** With an owner, the identity-bound keys are kept separately for each user and organization. */
export function createFieldOpsStorage(owner: StoreScope | null = null): MobileStorageAdapter {
  const storage = createDeviceStorage();
  if (owner === null) return storage;
  // SecureStore accepts only letters, digits, ".", "-" and "_" in a key.
  const ownedKey = (key: string) =>
    IDENTITY_STORAGE_KEYS.includes(key) ? `${key}.${owner.userId}.${owner.organizationId}` : key;
  return {
    getItem: (key) => storage.getItem(ownedKey(key)),
    setItem: (key, value) => storage.setItem(ownedKey(key), value),
    removeItem: (key) => storage.removeItem(ownedKey(key)),
  };
}

function createDeviceStorage(): MobileStorageAdapter {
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

  return {
    getItem: async (key) => {
      if (blockedKeys.has(key)) return null;
      const secureStore = await loadSecureStore();
      if (!secureStore) {
        blockedKeys.add(key);
        return null;
      }
      try {
        return await secureStore.getItemAsync(key);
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
        await secureStore.setItemAsync(key, value);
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
        blockedKeys.delete(key);
      } catch {
        blockedKeys.add(key);
      }
    },
  };
}

