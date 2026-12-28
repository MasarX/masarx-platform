async function flushMicrotasks(turns = 8) {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

describe("FieldOps iOS Keychain accessibility migration", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test("native SecureStore writes set AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY and migrate legacy iOS entries without losing tokens", async () => {
    // Model real iOS SecureStoreModule.swift: SecItemUpdate keeps the original kSecAttrAccessible
    // unless the key is deleted and re-added.
    const keychain = new Map<string, { value: string; accessible: number }>();
    const WHEN_UNLOCKED = 6;
    const AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY = 2;
    keychain.set("sb-synthetic-auth-token", {
      value: JSON.stringify({ access_token: "existing-ios-token" }),
      accessible: WHEN_UNLOCKED,
    });

    const secureStore = {
      AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
      getItemAsync: jest.fn(async (key: string) => keychain.get(key)?.value ?? null),
      setItemAsync: jest.fn(async (key: string, value: string, options?: { keychainAccessible?: number }) => {
        const existing = keychain.get(key);
        if (existing) {
          keychain.set(key, { value, accessible: existing.accessible });
        } else {
          keychain.set(key, { value, accessible: options?.keychainAccessible ?? WHEN_UNLOCKED });
        }
      }),
      deleteItemAsync: jest.fn(async (key: string) => {
        keychain.delete(key);
      }),
    };

    await jest.isolateModulesAsync(async () => {
      jest.doMock("react-native", () => ({ Platform: { OS: "ios" } }), { virtual: true });
      jest.doMock("expo-secure-store", () => secureStore, { virtual: true });
      const { createFieldOpsStorage } =
        require("../../../apps/fieldops/src/mobile-storage") as typeof import("../../../apps/fieldops/src/mobile-storage");
      try {
        const storage = createFieldOpsStorage();

        // Reading an existing iOS token returns it (no sign-out) AND migrates accessibility in place.
        const readValue = await storage.getItem("sb-synthetic-auth-token");
        expect(readValue).toBe(JSON.stringify({ access_token: "existing-ios-token" }));
        expect(keychain.get("sb-synthetic-auth-token")).toEqual({
          value: JSON.stringify({ access_token: "existing-ios-token" }),
          accessible: AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
        });
        expect(keychain.has("sb-synthetic-auth-token.kcmig")).toBe(false);

        // Subsequent write updates directly without re-running delete+add migration.
        const deleteCallsAfterMigration = secureStore.deleteItemAsync.mock.calls.length;
        await storage.setItem("sb-synthetic-auth-token", JSON.stringify({ access_token: "refreshed-token" }));
        expect(keychain.get("sb-synthetic-auth-token")).toEqual({
          value: JSON.stringify({ access_token: "refreshed-token" }),
          accessible: AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
        });
        expect(secureStore.deleteItemAsync.mock.calls.length).toBe(deleteCallsAfterMigration);
      } finally {
        jest.dontMock("react-native");
        jest.dontMock("expo-secure-store");
      }
    });
  });

  test("readSecureItem recovers interrupted iOS migration, concurrent refresh keeps new token, and sign-out during migration never resurrects token", async () => {
    const keychain = new Map<string, string>([
      ["sb-startup-token.kcmig", JSON.stringify({ user: { id: "driver-a" } })],
      ["sb-concurrent-token", "old-token"],
      ["sb-signout-token", "old-signout-token"],
      ["sb-readonly-token", JSON.stringify({ access_token: "kept-token" })],
    ]);

    let releaseMigrationStage!: () => void;
    const holdMigrationStage = new Promise<void>((resolve) => {
      releaseMigrationStage = resolve;
    });
    let stageEntered!: () => void;
    const migrationStageEntered = new Promise<void>((resolve) => {
      stageEntered = resolve;
    });
    let firstConcurrentStage = true;

    let releaseSignOutStage!: () => void;
    const holdSignOutStage = new Promise<void>((resolve) => {
      releaseSignOutStage = resolve;
    });
    let signOutStageEntered!: () => void;
    const signOutMigrationEntered = new Promise<void>((resolve) => {
      signOutStageEntered = resolve;
    });
    let firstSignOutStage = true;

    const secureStore = {
      AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 2,
      getItemAsync: jest.fn(async (key: string) => keychain.get(key) ?? null),
      setItemAsync: jest.fn(async (key: string, value: string) => {
        if (key === "sb-readonly-token.kcmig") throw new Error("temporary keychain busy");
        if (firstConcurrentStage && key === "sb-concurrent-token.kcmig") {
          firstConcurrentStage = false;
          stageEntered();
          await holdMigrationStage;
        }
        if (firstSignOutStage && key === "sb-signout-token.kcmig") {
          firstSignOutStage = false;
          signOutStageEntered();
          await holdSignOutStage;
        }
        keychain.set(key, value);
      }),
      deleteItemAsync: jest.fn(async (key: string) => {
        keychain.delete(key);
      }),
    };

    await jest.isolateModulesAsync(async () => {
      jest.doMock("react-native", () => ({ Platform: { OS: "ios" } }), { virtual: true });
      jest.doMock("expo-secure-store", () => secureStore, { virtual: true });
      const { createFieldOpsStorage, readSecureItem } =
        require("../../../apps/fieldops/src/mobile-storage") as typeof import("../../../apps/fieldops/src/mobile-storage");

      try {
        // Start-up readSecureItem recovers the staged token if a prior migration was interrupted.
        await expect(readSecureItem("sb-startup-token")).resolves.toBe(
          JSON.stringify({ user: { id: "driver-a" } }),
        );
        expect(keychain.get("sb-startup-token")).toBe(JSON.stringify({ user: { id: "driver-a" } }));
        expect(keychain.has("sb-startup-token.kcmig")).toBe(false);

        // Concurrent background refresh during app read migration must keep the refreshed token.
        const appStorage = createFieldOpsStorage();
        const bgStorage = createFieldOpsStorage();
        const reading = appStorage.getItem("sb-concurrent-token");
        await migrationStageEntered;
        const refreshing = bgStorage.setItem("sb-concurrent-token", "new-token");
        await flushMicrotasks(2);
        releaseMigrationStage();
        await Promise.all([reading, refreshing]);
        expect(keychain.get("sb-concurrent-token")).toBe("new-token");
        expect(keychain.has("sb-concurrent-token.kcmig")).toBe(false);

        // Sign-out overlapping first migration and a concurrent read must never resurrect the token or staging copy.
        const migrating = appStorage.getItem("sb-signout-token");
        await signOutMigrationEntered;
        const removing = bgStorage.removeItem("sb-signout-token");
        const concurrentRead = bgStorage.getItem("sb-signout-token");
        await flushMicrotasks(2);
        releaseSignOutStage();
        await Promise.all([migrating, removing, concurrentRead]);
        expect(keychain.has("sb-signout-token")).toBe(false);
        expect(keychain.has("sb-signout-token.kcmig")).toBe(false);

        // Failed staging never drops an existing readable token.
        await expect(appStorage.getItem("sb-readonly-token")).resolves.toBe(
          JSON.stringify({ access_token: "kept-token" }),
        );
        expect(keychain.get("sb-readonly-token")).toBe(JSON.stringify({ access_token: "kept-token" }));
      } finally {
        jest.dontMock("react-native");
        jest.dontMock("expo-secure-store");
      }
    });
  });
});
