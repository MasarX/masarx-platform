/** Native offline rows belong to one driver. Synthetic data only. */
import { createMemorySqlite } from "./sqlite-memory-db";

const URL_A = "https://synthetic-ref.supabase.co";
const SESSION_KEY = "sb-synthetic-ref-auth-token";
const A = { userId: "driver-a", organizationId: "org-1" };
const B = { userId: "driver-b", organizationId: "org-1" };
const NOW = "2026-09-06T00:00:00.000Z";

type Native = typeof import("../../../apps/fieldops/src/mobile-native-store");

describe("FieldOps native stores", () => {
  let memory: ReturnType<typeof createMemorySqlite>;
  let readItem: jest.Mock;

  /** A new process on the same phone. */
  function start(savedUserId: string | null | Error): Native {
    jest.resetModules();
    readItem = jest.fn(async (key: string) => {
      if (savedUserId instanceof Error) throw savedUserId;
      return key === SESSION_KEY && savedUserId ? JSON.stringify({ access_token: "t", user: { id: savedUserId } }) : null;
    });
    jest.doMock("expo-sqlite", memory.expoSqlite, { virtual: true });
    jest.doMock("react-native", () => ({ Platform: { OS: "android" } }), { virtual: true });
    jest.doMock("../../../apps/fieldops/src/mobile-storage", () => ({ readSecureItem: readItem }));
    return require("../../../apps/fieldops/src/mobile-native-store");
  }

  function open(native: Native, owner: typeof A | null) {
    const prepare = () => native.prepareNativeStores(URL_A);
    return { outbox: native.createNativeOutboxStore(owner, prepare), cache: native.createNativeKeyValueStore(owner, prepare) };
  }

  async function openReady(native: Native, owner: typeof A) {
    const stores = open(native, owner);
    await stores.outbox.init();
    await stores.cache.init();
    return stores;
  }

  /** Tables as the previous app version wrote them. */
  function legacyRows() {
    memory.db.exec(`CREATE TABLE IF NOT EXISTS outbox (id TEXT PRIMARY KEY NOT NULL, rpc TEXT NOT NULL, args_json TEXT NOT NULL, status TEXT NOT NULL,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, attempt_count INTEGER NOT NULL DEFAULT 0, next_attempt_at TEXT, last_error TEXT);
      CREATE TABLE IF NOT EXISTS kv_store (key TEXT PRIMARY KEY NOT NULL, value_json TEXT NOT NULL, updated_at TEXT NOT NULL)`);
    memory.db.prepare("INSERT INTO outbox (id, rpc, args_json, status, created_at, updated_at) VALUES (?, 'scan', '{}', 'queued', ?, ?)").run("legacy-scan", NOW, NOW);
    memory.db.prepare("INSERT INTO kv_store (key, value_json, updated_at) VALUES ('shipment', '\"private\"', ?)").run(NOW);
  }

  beforeEach(() => { memory = createMemorySqlite(); });
  afterEach(() => {
    memory.db.close();
    for (const name of ["expo-sqlite", "react-native", "../../../apps/fieldops/src/mobile-storage"]) jest.dontMock(name);
    jest.resetModules();
  });

  test("the next driver never sees, counts, claims, changes or clears another driver's work", async () => {
    const native = start(null);
    const a = await openReady(native, A);
    await a.outbox.enqueue({ id: "scan-a", rpc: "scan", args: { parcel: "one" } });
    await a.cache.set("shipment", "private-a");

    for (const other of [B, { ...A, organizationId: "org-2" }]) {
      const b = await openReady(native, other);
      expect(await b.outbox.countPending()).toBe(0);
      expect(await b.outbox.list()).toEqual([]);
      expect(await b.outbox.listPending()).toEqual([]);
      expect(await b.outbox.get("scan-a")).toBeNull();
      expect(await b.outbox.claimPending!({ force: true })).toEqual([]);
      expect(await b.cache.get("shipment")).toBeNull();
      await b.outbox.update("scan-a", { status: "dead" });
      await b.outbox.remove("scan-a");
      await expect(b.outbox.enqueue({ id: "scan-a", rpc: "scan", args: {} })).rejects.toThrow("did not persist");
      await b.cache.set("shipment", "private-b");
      await b.outbox.enqueue({ id: `scan-${other.organizationId}-${other.userId}`, rpc: "scan", args: {} });
      expect(await b.outbox.clear()).toBe(1);
      expect(await b.cache.clear()).toBe(1);
    }

    const back = await openReady(native, A);
    expect(await back.outbox.list()).toMatchObject([{ id: "scan-a", status: "queued", args: { parcel: "one" } }]);
    expect(await back.cache.get("shipment")).toBe("private-a");
  });

  test("stores refuse every use until the owner is known", async () => {
    const { outbox, cache } = open(start(null), null);
    await expect(outbox.init()).rejects.toThrow("authenticated user");
    await expect(outbox.enqueue({ rpc: "scan", args: {} })).rejects.toThrow("authenticated user");
    await expect(outbox.countPending()).rejects.toThrow("authenticated user");
    await expect(cache.get("shipment")).rejects.toThrow("authenticated user");
    await expect(cache.clear()).rejects.toThrow("authenticated user");
  });

  test("an upgrade gives older rows to the driver whose session was saved, offline or not", async () => {
    legacyRows();
    const native = start(A.userId);
    await native.prepareNativeStores(URL_A, { beforeSignIn: true });
    const b = await openReady(native, B);
    expect(await b.outbox.countPending()).toBe(0);
    expect(await b.cache.get("shipment")).toBeNull();
    const a = await openReady(native, A);
    expect(await a.outbox.claimPending!({})).toMatchObject([{ id: "legacy-scan" }]);
    expect(await a.cache.get("shipment")).toBe("private");
    expect(readItem).toHaveBeenCalledTimes(1);
  });

  test("older rows without a saved session are kept but nobody receives them, at this start or later", async () => {
    legacyRows();
    const first = start(null);
    await first.prepareNativeStores(URL_A, { beforeSignIn: true });
    expect(await (await openReady(first, B)).outbox.countPending()).toBe(0);
    const later = start(B.userId);
    await later.prepareNativeStores(URL_A, { beforeSignIn: true });
    expect(await (await openReady(later, B)).outbox.countPending()).toBe(0);
    expect(memory.db.prepare("SELECT status FROM outbox WHERE id = 'legacy-scan'").get()).toEqual({ status: "queued" });
  });

  test("rows written by a rolled-back app version go to the driver saved at the next start", async () => {
    const native = start(A.userId);
    await openReady(native, A);
    legacyRows();
    const next = start(A.userId);
    await next.prepareNativeStores(URL_A, { beforeSignIn: true });
    expect(await (await openReady(next, A)).outbox.countPending()).toBe(1);
  });

  test("an unreadable saved session leaves older rows for the next start, never for the next driver", async () => {
    legacyRows();
    const locked = start(new Error("keychain locked"));
    await expect(locked.prepareNativeStores(URL_A, { beforeSignIn: true })).rejects.toThrow("keychain locked");
    const unlocked = start(A.userId);
    await unlocked.prepareNativeStores(URL_A, { beforeSignIn: true });
    expect(await (await openReady(unlocked, A)).outbox.countPending()).toBe(1);

    memory.db.close();
    memory = createMemorySqlite();
    legacyRows();
    const signedIn = start(new Error("keychain locked"));
    await expect(signedIn.prepareNativeStores(URL_A, { beforeSignIn: true })).rejects.toThrow();
    expect(await (await openReady(signedIn, B)).outbox.countPending()).toBe(0);
    expect(memory.db.prepare("SELECT count(*) AS n FROM outbox").get()).toEqual({ n: 1 });
  });

  test("the background task gets the saved owner only for the user signed in now", async () => {
    const native = start(null);
    const values = new Map<string, string>();
    const storage = {
      getItem: async (key: string) => values.get(key) ?? null,
      setItem: async (key: string, value: string) => { values.set(key, value); },
      removeItem: async (key: string) => { values.delete(key); },
    };
    expect(await native.readNativeStoreOwner(storage, A.userId)).toBeNull();
    await native.saveNativeStoreOwner(storage, A);
    expect(await native.readNativeStoreOwner(storage, A.userId)).toEqual(A);
    expect(await native.readNativeStoreOwner(storage, B.userId)).toBeNull();
  });

  test("prepares owner-scoped indexes for WAL-backed offline reads", async () => {
    const native = start(A.userId);
    await native.prepareNativeStores(URL_A, { beforeSignIn: true });

    const outboxIndexes = memory.db.prepare("PRAGMA index_list(outbox)").all() as Array<{ name: string }>;
    const cacheIndexes = memory.db.prepare("PRAGMA index_list(kv_store)").all() as Array<{ name: string }>;
    expect(outboxIndexes.map((index) => index.name)).toContain("outbox_owner_status_next_idx");
    expect(cacheIndexes.map((index) => index.name)).toContain("kv_store_owner_updated_idx");
  });

  test("preparation rejects asynchronously and resets for a retry after SQLite failure", async () => {
    const retryMemory = createMemorySqlite();
    const openDatabaseAsync = jest.fn()
      .mockRejectedValueOnce(new Error("synthetic SQLite open failure"))
      .mockImplementation(retryMemory.expoSqlite().openDatabaseAsync);
    try {
      jest.resetModules();
      jest.doMock("expo-sqlite", () => ({ openDatabaseAsync }), { virtual: true });
      jest.doMock("react-native", () => ({ Platform: { OS: "android" } }), { virtual: true });
      jest.doMock("../../../apps/fieldops/src/mobile-storage", () => ({
        readSecureItem: jest.fn(async () => JSON.stringify({ access_token: "t", user: { id: A.userId } })),
      }));
      const native = require("../../../apps/fieldops/src/mobile-native-store") as Native;

      const firstPreparation = native.prepareNativeStores(URL_A, { beforeSignIn: true });
      expect(firstPreparation).toBeInstanceOf(Promise);
      await expect(firstPreparation).rejects.toThrow("synthetic SQLite open failure");
      await expect(native.prepareNativeStores(URL_A, { beforeSignIn: true })).resolves.toBeUndefined();

      const indexes = retryMemory.db.prepare("PRAGMA index_list(outbox)").all() as Array<{ name: string }>;
      expect(indexes.map((index) => index.name)).toContain("outbox_owner_status_next_idx");
    } finally {
      retryMemory.db.close();
      for (const name of ["expo-sqlite", "react-native", "../../../apps/fieldops/src/mobile-storage"]) jest.dontMock(name);
      jest.resetModules();
    }
  });
});
