import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { isRetriableNetworkError, isRetriableSupabaseError } from "@masarx/api";
import { createSupabaseExecutor, type createMobileClient } from "@masarx/auth/mobile";
import { createOutbox, type OutboxEntry } from "@masarx/mobile-core";

import { getFieldOpsStrings } from "../../../apps/fieldops/src/i18n";
import { describeMobileOutboxEntry } from "../../../apps/fieldops/src/mobile-action-feedback";
import { syncCompletionOutbox } from "../../../apps/fieldops/src/mobile-completion-readback-storage";
import { formatMobileV2UserError } from "../../../apps/fieldops/src/mobile-display-error";
import { createFieldOpsLocationExecutor } from "../../../apps/fieldops/src/mobile-location-context";
import { createMemoryKeyValueStore, createMemoryOutboxStore } from "../../../apps/fieldops/src/mobile-memory-store";
import { createRouteDepartureExecutor } from "../../../apps/fieldops/src/mobile-route-departure";
import {
  drainMobileV2Outbox,
  isRetryableRpcError,
  newIdempotencyKey,
} from "../../../apps/fieldops/src/mobile-v2-rpc-hooks";
import { createWebOutboxStore } from "../../../apps/fieldops/src/mobile-web-store";
import { createMemorySqlite } from "./sqlite-memory-db";

const ACTOR_ID = "4d1fbd36-6b6e-4c35-acc4-5e3ad9043830";
const ORG_ID = "22222222-2222-4222-8222-222222222222";
const STOP_ID = "44444444-4444-4444-8444-444444444444";
const TARGET_DRIVER_ID = "55555555-5555-4555-8555-555555555555";
const QUEUE_ID = "66666666-6666-4666-8666-666666666666";

const REASSIGNMENT_ARGS: Record<string, unknown> = {
  p_idempotency_key: QUEUE_ID,
  p_expected_actor_user_id: ACTOR_ID,
  p_action_key: "route_stops.request_reassignment",
  p_resource_key: "route_stops",
  p_selection_ids: [STOP_ID],
  p_selection_id: STOP_ID,
  p_selection_count: 1,
  p_params: {
    payload: {
      target_driver_id: TARGET_DRIVER_ID,
      reason: "Vehicle breakdown near hub",
    },
  },
};

const REASSIGNMENT_RESPONSE = {
  ok: true,
  request_id: "77777777-7777-4777-8777-777777777777",
  dispatch_task_id: "88888888-8888-4888-8888-888888888888",
  workflow_run_id: "99999999-9999-4999-8999-999999999999",
  dispatch_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  decision_log_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
};

interface RecordedRpcCall {
  readonly schema: "root" | "api";
  readonly name: string;
  readonly params: Record<string, unknown>;
}

interface RecordedEdgeCall {
  readonly name: string;
  readonly options: { body?: Record<string, unknown> } | undefined;
}

function makeTransportClient(options: {
  rpcImpl?: (name: string, params: Record<string, unknown>) => Promise<{ data: unknown; error: unknown }>;
  edgeImpl?: (name: string, opts?: { body?: Record<string, unknown> }) => Promise<{ data: unknown; error: unknown }>;
} = {}) {
  const rpcCalls: RecordedRpcCall[] = [];
  const edgeCalls: RecordedEdgeCall[] = [];
  const rpcImpl =
    options.rpcImpl ??
    (async () => ({
      data: { ok: true, decision_log_id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", state: "done" },
      error: null,
    }));
  const edgeImpl =
    options.edgeImpl ??
    (async () => ({
      data: REASSIGNMENT_RESPONSE,
      error: null,
    }));

  const client = {
    rpc: jest.fn(async (name: string, params: Record<string, unknown>) => {
      rpcCalls.push({ schema: "root", name, params });
      return rpcImpl(name, params);
    }),
    schema: jest.fn((schema: "api") => ({
      rpc: jest.fn(async (name: string, params: Record<string, unknown>) => {
        rpcCalls.push({ schema, name, params });
        return rpcImpl(name, params);
      }),
    })),
    functions: {
      invoke: jest.fn(async (name: string, invokeOptions?: { body?: Record<string, unknown> }) => {
        edgeCalls.push({ name, options: invokeOptions });
        return edgeImpl(name, invokeOptions);
      }),
    },
    auth: {
      getUser: jest.fn(async () => ({ data: { user: { id: ACTOR_ID } }, error: null })),
      getSession: jest.fn(async () => ({
        data: { session: { user: { id: ACTOR_ID }, access_token: "test-session" } },
        error: null,
      })),
    },
  };

  return {
    client: client as unknown as SupabaseClient,
    mobileClient: client as unknown as ReturnType<typeof createMobileClient>,
    rpcCalls,
    edgeCalls,
  };
}

function makeHttpError(status: number, message = "Edge Function returned a non-2xx status code") {
  return Object.assign(new Error(message), {
    name: "FunctionsHttpError",
    context: { status },
  });
}

describe("FieldOps outbox transport replay (#994)", () => {
  const priorWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const priorNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");

  function installWebStorage() {
    const values = new Map<string, string>();
    const storage: Storage = {
      getItem: jest.fn((key: string) => values.get(key) ?? null),
      setItem: jest.fn((key: string, value: string) => {
        values.set(key, value);
      }),
      removeItem: jest.fn((key: string) => {
        values.delete(key);
      }),
      clear: jest.fn(() => {
        values.clear();
      }),
      key: jest.fn((index: number) => [...values.keys()][index] ?? null),
      get length() {
        return values.size;
      },
    };
    const locks = new Map<string, Promise<unknown>>();
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: { localStorage: storage },
    });
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: {
        locks: {
          request: jest.fn((name: string, callback: () => Promise<unknown>) => {
            const next = (locks.get(name) ?? Promise.resolve()).catch(() => {}).then(callback);
            locks.set(name, next);
            return next;
          }),
        },
      },
    });
    return storage;
  }

  afterEach(() => {
    if (priorWindow) Object.defineProperty(globalThis, "window", priorWindow);
    else Reflect.deleteProperty(globalThis, "window");
    if (priorNavigator) Object.defineProperty(globalThis, "navigator", priorNavigator);
    else Reflect.deleteProperty(globalThis, "navigator");
  });

  test("persisted reassignment request queued in older shell replays once through Edge Function in V2", async () => {
    installWebStorage();
    const scope = { userId: ACTOR_ID, organizationId: ORG_ID };

    // Older shell persists the reassignment command with transport: "edge".
    const olderOutbox = createOutbox(createWebOutboxStore(scope));
    await olderOutbox.init();
    await olderOutbox.enqueue({
      id: QUEUE_ID,
      rpc: "fieldops-reassignment-request",
      transport: "edge",
      args: REASSIGNMENT_ARGS,
    });
    expect(await olderOutbox.countPending()).toBe(1);

    // Reopen the same signed-in scope in V2 and sync pending work.
    const v2Store = createWebOutboxStore(scope);
    const v2Outbox = createOutbox(v2Store);
    const { client, rpcCalls, edgeCalls } = makeTransportClient();

    const first = await drainMobileV2Outbox({ supabase: client, outbox: v2Outbox });
    expect(first).toMatchObject({ attempted: 1, succeeded: 1, failed: 0, dead: 0 });
    expect(edgeCalls).toEqual([
      { name: "fieldops-reassignment-request", options: { body: REASSIGNMENT_ARGS } },
    ]);
    expect(rpcCalls).toHaveLength(0);
    expect(await v2Outbox.countPending()).toBe(0);
    expect(await v2Store.get(QUEUE_ID)).toBeNull();

    // A second drain must not re-invoke the Edge Function.
    const second = await drainMobileV2Outbox({ supabase: client, outbox: v2Outbox, force: true });
    expect(second).toMatchObject({ attempted: 0, succeeded: 0, failed: 0, dead: 0 });
    expect(edgeCalls).toHaveLength(1);
    expect(rpcCalls).toHaveLength(0);
  });

  describe("two drivers on one phone", () => {
    const DRIVER_B = "5e2f1b1c-0000-4000-8000-0000000000b0";
    let memory: ReturnType<typeof createMemorySqlite>;
    let signedIn: string | null;

    beforeEach(() => {
      memory = createMemorySqlite();
      signedIn = ACTOR_ID;
      jest.resetModules();
      jest.doMock("expo-sqlite", memory.expoSqlite, { virtual: true });
    });
    afterEach(() => {
      memory.db.close();
      jest.dontMock("expo-sqlite");
      jest.resetModules();
    });

    async function openOutbox(userId: string) {
      const { createSqliteOutboxStore } = require("@masarx/mobile-core/sqlite") as typeof import("@masarx/mobile-core/sqlite");
      const store = createSqliteOutboxStore({
        owner: {
          userId,
          organizationId: ORG_ID,
          assertCurrent: async () => { if (signedIn !== userId) throw new Error("Identity changed"); },
        },
      });
      const outbox = createOutbox(store);
      await outbox.init();
      return { store, outbox };
    }

    test("scans queued by the first driver are never sent for the second, and go out when the first returns", async () => {
      const a = await openOutbox(ACTOR_ID);
      await a.outbox.enqueue({ id: "scan-a", rpc: "record_scan_event_v1", args: { p_scan: { code: "one" } } });

      signedIn = DRIVER_B; // The first session ended without the sign-out button.
      const b = await openOutbox(DRIVER_B);
      const { client, rpcCalls } = makeTransportClient();
      expect(await b.outbox.countPending()).toBe(0);
      expect(await drainMobileV2Outbox({ supabase: client, outbox: b.outbox, force: true })).toMatchObject({ attempted: 0 });
      await expect(drainMobileV2Outbox({ supabase: client, outbox: a.outbox, force: true })).rejects.toThrow("Identity changed");
      expect(rpcCalls).toEqual([]);

      signedIn = ACTOR_ID;
      expect(await drainMobileV2Outbox({ supabase: client, outbox: (await openOutbox(ACTOR_ID)).outbox })).toMatchObject({ succeeded: 1 });
      expect(rpcCalls).toEqual([{ schema: "api", name: "record_scan_event_v1", params: { p_scan: { code: "one" } } }]);
    });

    test("a session change in the middle of a drain stops it and keeps the unsent scans queued", async () => {
      const a = await openOutbox(ACTOR_ID);
      for (const id of ["scan-1", "scan-2", "scan-3"]) {
        await a.outbox.enqueue({ id, rpc: "record_scan_event_v1", args: { p_scan: { code: id } } });
      }
      const { client, rpcCalls } = makeTransportClient({
        rpcImpl: async () => { signedIn = DRIVER_B; return { data: { ok: true }, error: null }; },
      });
      await expect(drainMobileV2Outbox({ supabase: client, outbox: a.outbox })).rejects.toThrow("Identity changed");
      expect(rpcCalls).toHaveLength(1);
      expect((await a.store.list()).map(({ status }) => status)).toEqual(["queued", "queued"]);
    });
  });

  test("mixed V2 outbox queue routes Edge Function entries to functions.invoke and RPC entries to schema('api').rpc", async () => {
    const store = createMemoryOutboxStore();
    const outbox = createOutbox(store);
    const rpcArgs = {
      p_stop_id: STOP_ID,
      p_outcome: "delivered",
      p_idempotency_key: newIdempotencyKey(),
    };
    const legacyArgs = {
      p_events: [{ event_type: "mobile_boot" }],
      p_app: "mobile",
    };

    await outbox.enqueue({
      id: QUEUE_ID,
      rpc: "fieldops-reassignment-request",
      transport: "edge",
      args: REASSIGNMENT_ARGS,
    });
    await outbox.enqueue({
      id: "rpc-explicit",
      rpc: "submit_fieldops_proof_v1",
      transport: "rpc",
      args: rpcArgs,
    });
    await outbox.enqueue({
      id: "rpc-default",
      rpc: "ui_log_events_v1",
      args: legacyArgs,
    });

    const { client, rpcCalls, edgeCalls } = makeTransportClient();
    const attestRpc = jest.fn(async (_rpc: string, params: Record<string, unknown>) => ({
      ...params,
      attested: true,
    }));

    const result = await drainMobileV2Outbox({ supabase: client, outbox, attestRpc });
    expect(result).toMatchObject({ attempted: 3, succeeded: 3, failed: 0, dead: 0 });
    expect(await outbox.countPending()).toBe(0);

    expect(edgeCalls).toEqual([
      { name: "fieldops-reassignment-request", options: { body: REASSIGNMENT_ARGS } },
    ]);
    expect(rpcCalls).toHaveLength(2);
    expect(rpcCalls).toEqual(
      expect.arrayContaining([
        { schema: "api", name: "submit_fieldops_proof_v1", params: { ...rpcArgs, attested: true } },
        { schema: "api", name: "ui_log_events_v1", params: { ...legacyArgs, attested: true } },
      ]),
    );
    expect(attestRpc).toHaveBeenCalledTimes(2);
    expect(attestRpc.mock.calls.map(([name]) => name).sort()).toEqual([
      "submit_fieldops_proof_v1",
      "ui_log_events_v1",
    ]);
  });

  test("older foreground sync chain preserves transport across Edge Function and ordinary RPC entries", async () => {
    const store = createMemoryOutboxStore();
    const outbox = createOutbox(store);
    const kv = createMemoryKeyValueStore();
    const rpcArgs = {
      p_action_key: "tasks.complete",
      p_resource_key: "tasks",
      p_selection_id: STOP_ID,
    };

    await outbox.enqueue({
      id: QUEUE_ID,
      rpc: "fieldops-reassignment-request",
      transport: "edge",
      args: REASSIGNMENT_ARGS,
    });
    await outbox.enqueue({
      id: "rpc-foreground",
      rpc: "ui_execute_command_v1",
      transport: "rpc",
      args: rpcArgs,
    });

    const { mobileClient, rpcCalls, edgeCalls } = makeTransportClient();
    const executor = createFieldOpsLocationExecutor(
      createRouteDepartureExecutor(mobileClient, createSupabaseExecutor(mobileClient)),
      async () => ({}),
      async () => ACTOR_ID,
      async () => createSupabaseExecutor(mobileClient),
    );
    const scopeCheck = jest.fn(async () => undefined);

    const result = await syncCompletionOutbox(
      outbox,
      async (rpc, args, transport) => {
        await scopeCheck();
        return executor(rpc, args, transport);
      },
      kv,
      async () => ({ actor: ACTOR_ID, scope: JSON.stringify([ORG_ID, "tenant", ORG_ID]) }),
      {
        shouldRetry: (error) => isRetriableNetworkError(error) || isRetriableSupabaseError(error),
      },
    );

    expect(result).toMatchObject({
      attempted: 2,
      succeeded: 2,
      failed: 0,
      dead: 0,
    });
    expect([...result.succeededIds].sort()).toEqual([QUEUE_ID, "rpc-foreground"].sort());
    expect(scopeCheck).toHaveBeenCalledTimes(2);
    expect(edgeCalls).toEqual([
      { name: "fieldops-reassignment-request", options: { body: REASSIGNMENT_ARGS } },
    ]);
    expect(rpcCalls).toEqual([
      { schema: "root", name: "ui_execute_command_v1", params: rpcArgs },
    ]);
    expect(await outbox.countPending()).toBe(0);

    // Re-syncing once cleared invokes neither transport again.
    const repeat = await syncCompletionOutbox(
      outbox,
      async (rpc, args, transport) => executor(rpc, args, transport),
      kv,
      async () => ({ actor: ACTOR_ID, scope: JSON.stringify([ORG_ID, "tenant", ORG_ID]) }),
    );
    expect(repeat.attempted).toBe(0);
    expect(edgeCalls).toHaveLength(1);
    expect(rpcCalls).toHaveLength(1);
  });

  test.each([
    ["FunctionsFetchError", Object.assign(new Error("fetch failed"), { name: "FunctionsFetchError" })],
    ["FunctionsRelayError", Object.assign(new Error("Relay Error invoking the Edge Function"), { name: "FunctionsRelayError" })],
    ["HTTP 503", makeHttpError(503)],
    ["HTTP 429", makeHttpError(429)],
  ])("transient Edge failure (%s) preserves transport across retry and succeeds once recovered", async (_label, error) => {
    const store = createMemoryOutboxStore();
    const outbox = createOutbox(store);
    await outbox.enqueue({
      id: QUEUE_ID,
      rpc: "fieldops-reassignment-request",
      transport: "edge",
      args: REASSIGNMENT_ARGS,
    });

    let attempt = 0;
    const { client, rpcCalls, edgeCalls } = makeTransportClient({
      edgeImpl: async () => {
        attempt += 1;
        if (attempt === 1) return { data: null, error };
        return { data: REASSIGNMENT_RESPONSE, error: null };
      },
    });

    const first = await drainMobileV2Outbox({ supabase: client, outbox });
    expect(first).toMatchObject({ attempted: 1, succeeded: 0, failed: 1, dead: 0 });
    expect(rpcCalls).toHaveLength(0);
    expect(edgeCalls).toHaveLength(1);

    const failedEntry = await store.get(QUEUE_ID);
    expect(failedEntry?.status).toBe("failed");
    expect(failedEntry?.transport).toBe("edge");
    expect(failedEntry?.attempt_count).toBe(1);
    expect(failedEntry?.next_attempt_at).toBeTruthy();

    const second = await drainMobileV2Outbox({ supabase: client, outbox, force: true });
    expect(second).toMatchObject({ attempted: 1, succeeded: 1, failed: 0, dead: 0 });
    expect(rpcCalls).toHaveLength(0);
    expect(edgeCalls).toHaveLength(2);
    expect(edgeCalls[1]).toEqual({
      name: "fieldops-reassignment-request",
      options: { body: REASSIGNMENT_ARGS },
    });
    expect(await store.get(QUEUE_ID)).toBeNull();
  });

  test.each([400, 401, 403, 404, 409])(
    "deterministic Edge HTTP %i marks the entry dead without retrying or falling back to RPC",
    async (status) => {
      const store = createMemoryOutboxStore();
      const outbox = createOutbox(store);
      await outbox.enqueue({
        id: QUEUE_ID,
        rpc: "fieldops-reassignment-request",
        transport: "edge",
        args: REASSIGNMENT_ARGS,
      });

      const { client, rpcCalls, edgeCalls } = makeTransportClient({
        edgeImpl: async () => ({ data: null, error: makeHttpError(status) }),
      });

      const first = await drainMobileV2Outbox({ supabase: client, outbox });
      expect(first).toMatchObject({ attempted: 1, succeeded: 0, failed: 0, dead: 1 });
      expect(rpcCalls).toHaveLength(0);
      expect(edgeCalls).toHaveLength(1);

      const deadEntry = await store.get(QUEUE_ID);
      expect(deadEntry?.status).toBe("dead");
      expect(deadEntry?.transport).toBe("edge");
      expect(deadEntry?.next_attempt_at).toBeNull();

      const second = await drainMobileV2Outbox({ supabase: client, outbox, force: true });
      expect(second).toMatchObject({ attempted: 0, succeeded: 0, failed: 0, dead: 0 });
      expect(edgeCalls).toHaveLength(1);
      expect(rpcCalls).toHaveLength(0);
    },
  );

  test("invalid Edge function name and corrupted transport fail closed without calling RPC or Edge", async () => {
    const now = "2026-06-01T00:00:00.000Z";
    const corrupted: OutboxEntry = {
      id: "corrupted-transport",
      rpc: "fieldops-reassignment-request",
      transport: "http" as unknown as OutboxEntry["transport"],
      args: REASSIGNMENT_ARGS,
      status: "queued",
      created_at: now,
      updated_at: now,
      attempt_count: 0,
      next_attempt_at: null,
      last_error: null,
    };
    const store = createMemoryOutboxStore([corrupted]);
    const outbox = createOutbox(store);
    await outbox.enqueue({
      id: "invalid-edge-url",
      rpc: "https://foreign.invalid",
      transport: "edge",
      args: REASSIGNMENT_ARGS,
    });

    const { client, rpcCalls, edgeCalls } = makeTransportClient();
    const result = await drainMobileV2Outbox({ supabase: client, outbox });

    expect(result).toMatchObject({ attempted: 2, succeeded: 0, failed: 0, dead: 2 });
    expect(rpcCalls).toHaveLength(0);
    expect(edgeCalls).toHaveLength(0);
    expect((await store.get("corrupted-transport"))?.status).toBe("dead");
    expect((await store.get("invalid-edge-url"))?.status).toBe("dead");
  });

  test("isRetryableRpcError classifies structured HTTP statuses and unsupported transport consistently", () => {
    for (const status of [429, 500, 502, 503, 504]) {
      expect(isRetryableRpcError(Object.assign(new Error("Edge failure"), { status }))).toBe(true);
    }
    for (const status of [400, 401, 403, 404, 409]) {
      expect(isRetryableRpcError(Object.assign(new Error("Edge failure"), { status }))).toBe(false);
    }
    expect(isRetryableRpcError(new Error("Unsupported outbox transport or Edge function name."))).toBe(false);
    expect(isRetryableRpcError(new Error("Unsupported outbox transport."))).toBe(false);
  });
});

test("a completion the server refuses is kept as not sent and the work behind it still goes out", async () => {
  const message = "task dispatch_swap_completion requires shipments.write capability";
  // The answer PostgREST gives, read by the real client, so the error has the shape the app gets.
  const client = createClient("https://refusal.test", "anon-key", {
    auth: { persistSession: false, autoRefreshToken: false },
    db: { schema: "api" },
    global: {
      fetch: async (_url, init) => String(init?.body).includes("decision")
        ? new Response(JSON.stringify({ code: "42501", details: null, hint: null, message }), { status: 403 })
        : new Response(JSON.stringify({ ok: true }), { status: 200 }),
    },
  });
  const execute = createSupabaseExecutor(client);
  const store = createMemoryOutboxStore();
  const outbox = createOutbox(store);
  await outbox.enqueue({ id: "refused", rpc: "ui_execute_command_v1", args: { p_action_key: "tasks.complete", p_selection_id: "decision" } });
  await outbox.enqueue({ id: "stop", rpc: "ui_execute_command_v1", args: { p_action_key: "tasks.complete", p_selection_id: "stop" } });

  let refusal: unknown;
  const result = await outbox.sync((name, args) => execute(name, args).catch((error: unknown) => { refusal = error; throw error; }),
    { shouldRetry: (error) => isRetriableNetworkError(error) || isRetriableSupabaseError(error) });

  expect(result).toMatchObject({ attempted: 2, succeededIds: ["stop"], failed: 0, dead: 1 });
  const refused = (await store.get("refused"))!;
  expect(refused).toMatchObject({ status: "dead", attempt_count: 1 });
  expect(await store.get("stop")).toBeNull();
  // Both the list of unsent actions and the notice of the screens say that the permission is missing.
  for (const [locale, status, notice] of [["en", "Permission denied", "Access denied"], ["ar", "الصلاحية مرفوضة", "الوصول مرفوض"]] as const) {
    const strings = getFieldOpsStrings(locale);
    expect(describeMobileOutboxEntry(refused, strings).status).toBe(status);
    expect(formatMobileV2UserError(refusal, strings.actionFeedback.failedReceipt, strings.routeReadAccess.title)).toBe(notice);
  }
});
