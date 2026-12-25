// Two drivers of different tenants share one phone. The first session ends without the Sign out button.
import { createOutbox, type StoreScope } from "@masarx/mobile-core";

import {
  adoptOwnedLegacyIncidents,
  listIncidentReadbacks,
} from "../../../apps/fieldops/src/mobile-completion-readback-storage";
import {
  drainMobileV2Outbox,
  type MobileV2SupabaseClient,
} from "../../../apps/fieldops/src/mobile-v2-rpc-hooks";
import {
  adoptLegacyMobileV2DriverShift,
  MOBILE_V2_ACTIVE_OPS_SESSION_STORAGE_KEY as SHIFT_KEY,
  MOBILE_V2_DEVICE_ID_STORAGE_KEY as DEVICE_KEY,
} from "../../../apps/fieldops/src/mobile-v2-driver-shift";

const { DatabaseSync } =
  jest.requireActual<typeof import("node:sqlite")>("node:sqlite");
let db: InstanceType<typeof DatabaseSync>;
const mockAdapter = {
  execAsync: async (sql: string) => db.exec(sql),
  runAsync: async (sql: string, ...params: string[]) =>
    db.prepare(sql).run(...params),
  getAllAsync: async (sql: string, ...params: string[]) =>
    db.prepare(sql).all(...params),
};
const mockSecure = new Map<string, string>();
jest.mock(
  "expo-sqlite",
  () => ({ openDatabaseAsync: async () => mockAdapter }),
  { virtual: true },
);
jest.mock(
  "expo-secure-store",
  () => ({
    getItemAsync: async (key: string) => mockSecure.get(key) ?? null,
    setItemAsync: async (key: string, value: string) => {
      mockSecure.set(key, value);
    },
    deleteItemAsync: async (key: string) => {
      mockSecure.delete(key);
    },
  }),
  { virtual: true },
);
jest.mock("react-native", () => ({ Platform: { OS: "android" } }), {
  virtual: true,
});

import {
  createSqliteKeyValueStore,
  createSqliteOutboxStore,
} from "@masarx/mobile-core/sqlite";
import {
  createFieldOpsStorage,
  IDENTITY_STORAGE_KEYS,
} from "../../../apps/fieldops/src/mobile-storage";

const A = { userId: "user-a", organizationId: "org-a" };
const B = { userId: "user-b", organizationId: "org-b" };
let signedIn: typeof A;
const sent: Array<{ rpc: string; as: string }> = [];
const supabase = {
  schema: () => ({
    rpc: async (rpc: string) => {
      sent.push({ rpc, as: signedIn.userId });
      return { data: { ok: true }, error: null };
    },
  }),
} as unknown as MobileV2SupabaseClient;

const scopeOf = (owner: typeof A): StoreScope => ({
  ...owner,
  assertCurrent: async () => {
    if (signedIn !== owner) throw new Error("changed");
  },
});
async function open(owner: typeof A) {
  const store = createSqliteOutboxStore({
    databaseName: "fieldops.db",
    scope: scopeOf(owner),
  });
  const kv = createSqliteKeyValueStore({
    databaseName: "fieldops.db",
    scope: scopeOf(owner),
  });
  await store.init();
  await kv.init();
  return { store, kv, outbox: createOutbox(store) };
}
const rowOf = (id: string) =>
  db.prepare("SELECT * FROM outbox WHERE id = ?").get(id) as Record<
    string,
    unknown
  >;

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  signedIn = A;
  sent.length = 0;
  mockSecure.clear();
});
afterEach(() => db.close());

test.each([
  ["another tenant's driver", B],
  ["the same user in another organization", { ...A, organizationId: "org-b" }],
])(
  "queued work is invisible to %s and sends when its owner returns",
  async (_name, other) => {
    const a = await open(A);
    await a.outbox.enqueue({ id: "a-1", rpc: "write_a", args: {} });
    await a.outbox.enqueue({ id: "a-stale", rpc: "write_a", args: {} });
    await a.store.update("a-stale", {
      status: "in_flight",
      updated_at: "2000-01-01T00:00:00.000Z",
    });

    signedIn = other;
    const b = await open(other);
    expect(
      await drainMobileV2Outbox({ supabase, outbox: b.outbox, force: true }),
    ).toMatchObject({ attempted: 0 });
    expect(sent).toEqual([]);
    expect(await b.store.list()).toEqual([]);
    expect(await b.store.listPending()).toEqual([]);
    expect(await b.store.countPending()).toBe(0);
    expect(await b.store.get("a-1")).toBeNull();
    expect(await b.store.recoverStaleInFlight!({ olderThanMs: 1 })).toBe(0);
    await b.store.update("a-1", { status: "dead" });
    await b.store.remove("a-1");
    expect(await b.store.clear()).toBe(0);
    expect(rowOf("a-1").status).toBe("queued");
    expect(rowOf("a-stale").status).toBe("in_flight");

    signedIn = A;
    const back = await open(A);
    expect(
      await drainMobileV2Outbox({ supabase, outbox: back.outbox }),
    ).toMatchObject({ succeeded: 2 });
    expect(sent).toEqual([
      { rpc: "write_a", as: "user-a" },
      { rpc: "write_a", as: "user-a" },
    ]);
  },
);

test.each(["between sends", "during attestation"])(
  "a switch %s stops the drain and keeps the unsent rows",
  async (when) => {
    const { outbox, store } = await open(A);
    await outbox.enqueue({ id: "a-1", rpc: "write_1", args: {} });
    await outbox.enqueue({ id: "a-2", rpc: "write_2", args: {} });
    db.exec(
      "UPDATE outbox SET created_at = '2026-01-01T00:00:00.000Z' WHERE id = 'a-1'",
    );
    const result = await drainMobileV2Outbox({
      supabase,
      outbox,
      attestRpc: async (rpc, args) => {
        if (when === "during attestation" && rpc === "write_2") signedIn = B;
        return args;
      },
      onSucceeded: async () => {
        if (when === "between sends") signedIn = B;
      },
    });
    expect(sent).toEqual([{ rpc: "write_1", as: "user-a" }]);
    expect(result).toMatchObject({
      attempted: 1,
      succeeded: 1,
      failed: 0,
      dead: 0,
    });
    expect(await store.list()).toEqual([
      expect.objectContaining({
        id: "a-2",
        status: "queued",
        attempt_count: 0,
      }),
    ]);
  },
);

test("stores refuse to open without a verified identity", async () => {
  await expect(createSqliteOutboxStore({ scope: null }).init()).rejects.toThrow(
    "authenticated user and organization",
  );
  await expect(
    createSqliteKeyValueStore({ scope: null }).get("k"),
  ).rejects.toThrow("authenticated user and organization");
});

test("upgrading twice keeps ownerless rows and adopts only an incident whose receipt names the driver", async () => {
  const now = "2026-09-06T00:00:00.000Z";
  const ids = [
    "10000000-0000-4000-8000-000000000001",
    "10000000-0000-4000-8000-000000000002",
    "10000000-0000-4000-8000-000000000003",
  ];
  const verified = {
    actor: A.userId,
    scope: JSON.stringify([A.organizationId, "tenant", null]),
  };
  const receipt = {
    version: 1,
    queueId: "incident",
    ...verified,
    taskId: ids[0],
    routeStopId: ids[1],
    artifactIds: [ids[2]],
  };
  db.exec(`CREATE TABLE outbox (id TEXT PRIMARY KEY NOT NULL, rpc TEXT NOT NULL, args_json TEXT NOT NULL, status TEXT NOT NULL,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, attempt_count INTEGER NOT NULL DEFAULT 0, next_attempt_at TEXT, last_error TEXT);
    CREATE TABLE kv_store (key TEXT PRIMARY KEY NOT NULL, value_json TEXT NOT NULL, updated_at TEXT NOT NULL)`);
  for (const id of ["proof", "incident"]) {
    db.prepare(
      "INSERT INTO outbox VALUES (?, 'write_old', '{}', 'queued', ?, ?, 0, NULL, NULL)",
    ).run(id, now, now);
  }
  db.prepare("INSERT INTO kv_store VALUES (?, ?, ?)").run(
    "fieldops:incident-readback:v1:" +
      JSON.stringify([verified.actor, verified.scope]),
    JSON.stringify({ version: 1, records: [receipt] }),
    now,
  );
  db.prepare(
    "INSERT INTO kv_store VALUES ('active_ops_session_v1', '{}', ?)",
  ).run(now);

  signedIn = B;
  const b = await open(B);
  await b.store.init();
  expect(
    await adoptOwnedLegacyIncidents(b.store, b.kv, {
      actor: B.userId,
      scope: verified.scope,
    }),
  ).toBe(2);
  expect(await b.kv.get("active_ops_session_v1")).toBeNull();
  await drainMobileV2Outbox({ supabase, outbox: b.outbox, force: true });
  expect(await b.store.clear()).toBe(0);
  expect(sent).toEqual([]);

  signedIn = A;
  const a = await open(A);
  expect(await adoptOwnedLegacyIncidents(a.store, a.kv, verified)).toBe(1);
  expect(await adoptOwnedLegacyIncidents(a.store, a.kv, verified)).toBe(1);
  expect(
    await listIncidentReadbacks(a.kv, verified.actor, verified.scope, ids[0]),
  ).toHaveLength(1);
  expect(await a.store.list()).toEqual([
    expect.objectContaining({ id: "incident" }),
  ]);
  await drainMobileV2Outbox({ supabase, outbox: a.outbox, force: true });
  expect(sent).toHaveLength(1);
  expect(rowOf("proof")).toMatchObject({
    status: "queued",
    owner_user_id: null,
    owner_organization_id: null,
  });
});

test("cached values and identity-bound device keys stay with their driver", async () => {
  const a = await open(A);
  const b = await open(B);
  await a.kv.set("active", { shift: "a" });
  expect(await b.kv.get("active")).toBeNull();
  await b.kv.set("active", { shift: "b" });
  expect(await b.kv.clear()).toBe(1);
  expect(await a.kv.get("active")).toEqual({ shift: "a" });

  const [deviceA, deviceB] = [
    createFieldOpsStorage(A),
    createFieldOpsStorage(B),
  ];
  for (const key of IDENTITY_STORAGE_KEYS) {
    await deviceA.setItem(key, "a");
    expect(await deviceB.getItem(key)).toBeNull();
    await deviceB.removeItem(key);
    expect(await deviceA.getItem(key)).toBe("a");
  }
  await deviceA.setItem("mobile.v2.locale", "ar");
  expect(await deviceB.getItem("mobile.v2.locale")).toBe("ar");
  expect([...mockSecure.keys()].every((key) => /^[\w.-]+$/.test(key))).toBe(
    true,
  );
});

test("a shift saved before the upgrade moves only to the driver the server confirms", async () => {
  const legacy = createFieldOpsStorage();
  await legacy.setItem(DEVICE_KEY, "device-a");
  await legacy.setItem(
    SHIFT_KEY,
    JSON.stringify({ opsSessionId: "shift-a", openedAt: null }),
  );
  // read_driver_shift_session_v1 returns the row only to the actor who owns it.
  const client = {
    rpc: async () => ({
      error: null,
      data:
        signedIn === A
          ? [
              {
                ops_session_id: "shift-a",
                session_type: "driver_shift",
                status: "open",
                device_id: "device-a",
                closed_at: null,
              },
            ]
          : [],
    }),
  };
  const adopt = (owner: typeof A) => {
    signedIn = owner;
    return adoptLegacyMobileV2DriverShift({
      client: () => client,
      legacy,
      owned: createFieldOpsStorage(owner),
      keys: IDENTITY_STORAGE_KEYS,
    });
  };
  expect(await adopt(B)).toBeNull();
  expect(await createFieldOpsStorage(B).getItem(SHIFT_KEY)).toBeNull();
  expect(await adopt(A)).toMatchObject({
    deviceId: "device-a",
    shift: { opsSessionId: "shift-a" },
  });
  expect(await createFieldOpsStorage(A).getItem(DEVICE_KEY)).toBe("device-a");
  expect(await legacy.getItem(SHIFT_KEY)).toBeNull();
});
