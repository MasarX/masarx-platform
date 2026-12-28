import { isRetriableNetworkError, isRetriableSupabaseError } from "@masarx/api";
import { createMobileClient, type MobileStorageAdapter } from "@masarx/auth/mobile";
import { AuthApiError, type SupabaseClient } from "@supabase/supabase-js";

import { createFieldOpsOutboxEntryExecutor } from "../../../apps/fieldops/src/mobile-outbox-dead-clear";
import {
  createRouteDepartureExecutor,
  enqueueRouteDeparture,
  ROUTE_DEPARTURE_RPC,
  routeDepartureRequestState,
} from "../../../apps/fieldops/src/mobile-route-departure";
import {
  callRpcOrEnqueue,
  drainMobileV2Outbox,
  isMobileV2WriteQueued,
  isRetryableRpcError,
  isRevokedSessionRpcError,
  newIdempotencyKey,
} from "../../../apps/fieldops/src/mobile-v2-rpc-hooks";
import { createOutbox } from "../../../packages/mobile-core/src/outbox";
import { createMemorySqlite } from "./sqlite-memory-db";

const DRIVER_A = "4d1fbd36-6b6e-4c35-acc4-5e3ad9043830";
const DRIVER_B = "9f8e7d6c-5b4a-4321-8765-abcdef012345";
const ORG_A = "22222222-2222-4222-8222-222222222222";
const ROUTE_ID = "33333333-3333-4333-8333-333333333333";
const STOP_ID = "44444444-4444-4444-8444-444444444444";
const TASK_ID = "55555555-5555-4555-8555-555555555555";
const SHIFT_ID = "66666666-6666-4666-8666-666666666666";
const DEVICE_ID = "77777777-7777-4777-8777-777777777777";

const CONTEXT_A = { actor: DRIVER_A, scope: JSON.stringify([ORG_A, "tenant", ORG_A]) };
const DEPARTURE_INPUT = {
  routeRunId: ROUTE_ID,
  routeStopId: STOP_ID,
  taskId: TASK_ID,
  opsSessionId: SHIFT_ID,
};
const DEPARTURE_PAYLOAD = {
  route_run_id: ROUTE_ID,
  route_stop_id: STOP_ID,
  task_id: TASK_ID,
  ops_session_id: SHIFT_ID,
};
const DEPARTURE_ARGS = {
  p_input: DEPARTURE_PAYLOAD,
  fieldops_departure_context: CONTEXT_A,
};

const shouldRetry = (error: unknown) =>
  isRetriableNetworkError(error) || isRetriableSupabaseError(error);

function loadIsolatedSqliteOutboxStore(memory: ReturnType<typeof createMemorySqlite>) {
  let createSqliteOutboxStore!: typeof import("../../../packages/mobile-core/src/sqlite").createSqliteOutboxStore;
  jest.isolateModules(() => {
    jest.doMock("expo-sqlite", () => memory.expoSqlite(), { virtual: true });
    ({ createSqliteOutboxStore } =
      require("../../../packages/mobile-core/src/sqlite") as typeof import("../../../packages/mobile-core/src/sqlite"));
  });
  return createSqliteOutboxStore;
}

function makeRpcSupabase(
  impl: (
    name: string,
    params: Record<string, unknown>,
  ) => { data: unknown; error: { code?: string; message: string; details?: string } | null; status?: number },
) {
  const calls: Array<{ schema: string; name: string; params: Record<string, unknown> }> = [];
  const rpc = async (schema: string, name: string, params: Record<string, unknown>) => {
    calls.push({ schema, name, params });
    return impl(name, params);
  };
  const client = {
    __calls: calls,
    rpc: async (name: string, params: Record<string, unknown>) => rpc("public", name, params),
    schema: (schema: string) => ({
      rpc: async (name: string, params: Record<string, unknown>) => rpc(schema, name, params),
    }),
  };
  return client as unknown as SupabaseClient & {
    readonly __calls: Array<{ schema: string; name: string; params: Record<string, unknown> }>;
  };
}

type DepartureClient = ReturnType<typeof createMobileClient>;
type RpcResponse = { data: unknown; error: unknown; status: number };
type AuthUserResponse = { data: { user: { id: string } | null }; error: unknown };
type AuthSessionResponse = {
  data: { session: { user: { id: string }; access_token: string } | null };
  error: unknown;
};

function makeDepartureClient(actorId = DRIVER_A) {
  const server = jest.fn<Promise<RpcResponse>, [string, unknown]>(async () => ({
    data: { route_run_id: ROUTE_ID, route_departure: { confirmed_at: "2026-10-08T00:00:00Z" } },
    error: null,
    status: 200,
  }));
  const me = {
    user: { id: actorId },
    org: { id: ORG_A },
    access_scope: { scope_type: "tenant", scope_id: ORG_A },
  };
  const scopeRead = jest.fn<Promise<RpcResponse>, []>(async () => ({
    data: me,
    error: null,
    status: 200,
  }));
  const rpc = jest.fn((name: string, values?: unknown) => {
    const result = name === "ui_me_v1" ? scopeRead() : server(name, values);
    const builder = Object.assign(result, {
      setHeader: () => builder,
      abortSignal: () => builder,
    });
    return builder;
  });
  const getUser = jest.fn<Promise<AuthUserResponse>, []>(async () => ({
    data: { user: { id: actorId } },
    error: null,
  }));
  const getSession = jest.fn<Promise<AuthSessionResponse>, []>(async () => ({
    data: { session: { user: { id: actorId }, access_token: `synthetic-token-${actorId}` } },
    error: null,
  }));
  const client = {
    auth: { getUser, getSession },
    schema: jest.fn(() => ({ rpc })),
  };
  return { client: client as unknown as DepartureClient, auth: { getUser, getSession }, rpc, server, scopeRead };
}

function makeSyntheticJwt(sub: string, sessionId: string, expSecondsFromNow = 3600): string {
  const b64 = (obj: Record<string, unknown>) =>
    Buffer.from(JSON.stringify(obj), "utf8").toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  return `${b64({ alg: "HS256", typ: "JWT" })}.${b64({
    aud: "authenticated",
    role: "authenticated",
    sub,
    session_id: sessionId,
    iat: now,
    exp: now + expSecondsFromNow,
  })}.synthetic_signature`;
}

function makeMemoryAuthStorage(initial?: Record<string, string>): MobileStorageAdapter {
  const map = new Map<string, string>(Object.entries(initial ?? {}));
  return {
    getItem: async (key) => map.get(key) ?? null,
    setItem: async (key, value) => {
      map.set(key, value);
    },
    removeItem: async (key) => {
      map.delete(key);
    },
  };
}

function makeSessionPayload(userId: string, accessToken: string) {
  return JSON.stringify({
    access_token: accessToken,
    refresh_token: "synthetic-refresh-token",
    token_type: "bearer",
    expires_in: 3600,
    expires_at: Math.floor(Date.now() / 1000) + 3600,
    user: { id: userId, aud: "authenticated", role: "authenticated" },
  });
}

describe("P1.3 & P1.4 — PT401 online stop queueing and route departure requeue", () => {
  afterEach(() => {
    jest.restoreAllMocks();
    jest.dontMock("expo-sqlite");
  });

  test("P1.3: online stop submitted after PT401 is queued with original idempotency key, hidden from driver B, and resent once by driver A", async () => {
    const memory = createMemorySqlite();
    try {
      const createSqliteOutboxStore = loadIsolatedSqliteOutboxStore(memory);
      const storeA = createSqliteOutboxStore({ owner: { userId: DRIVER_A, organizationId: ORG_A } });
      const storeB = createSqliteOutboxStore({ owner: { userId: DRIVER_B, organizationId: ORG_A } });
      await storeA.init();
      await storeB.init();

      const outboxA = createOutbox(storeA);
      const outboxB = createOutbox(storeB);

      const idempotencyKey = newIdempotencyKey();
      const params = {
        p_stop_id: STOP_ID,
        p_outcome: "delivered",
        p_evidence: { signature: "sig-blob" },
        p_idempotency_key: idempotencyKey,
      };

      const revokedClient = makeRpcSupabase(() => ({
        data: null,
        error: { code: "PT401", message: "Auth session revoked" },
        status: 401,
      }));

      const failure = await callRpcOrEnqueue(
        { supabase: revokedClient, activeRole: "driver", outbox: outboxA },
        "submit_fieldops_proof_v1",
        params,
      ).catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(Error);
      expect(isRevokedSessionRpcError(failure)).toBe(true);
      expect(isRetryableRpcError(failure)).toBe(false);
      expect(isMobileV2WriteQueued(failure)).toBe(true);

      const queuedA = await storeA.list();
      expect(queuedA).toHaveLength(1);
      expect(queuedA[0]?.status).toBe("queued");
      expect(queuedA[0]?.rpc).toBe("submit_fieldops_proof_v1");
      expect(queuedA[0]?.args).toEqual(params);
      expect(queuedA[0]?.args.p_idempotency_key).toBe(idempotencyKey);

      // Driver B on the same device must neither see nor send Driver A's queued stop.
      const driverBClient = makeRpcSupabase(() => ({
        data: { decision_log_id: "dl-wrong-driver", state: "done" },
        error: null,
        status: 200,
      }));
      expect(await storeB.list()).toHaveLength(0);
      const drainB = await drainMobileV2Outbox({ supabase: driverBClient, outbox: outboxB });
      expect(drainB).toMatchObject({ attempted: 0, succeeded: 0, failed: 0, dead: 0 });
      expect(driverBClient.__calls).toHaveLength(0);
      expect(await storeA.countPending()).toBe(1);

      // Driver A signs back in and drains: sent exactly once with the original idempotency key.
      const driverAResignedClient = makeRpcSupabase(() => ({
        data: { decision_log_id: "dl-driver-a", state: "done" },
        error: null,
        status: 200,
      }));
      const drainA = await drainMobileV2Outbox({ supabase: driverAResignedClient, outbox: outboxA });
      expect(drainA).toMatchObject({ attempted: 1, succeeded: 1, failed: 0, dead: 0 });
      expect(driverAResignedClient.__calls).toHaveLength(1);
      expect(driverAResignedClient.__calls[0]).toEqual({
        schema: "api",
        name: "submit_fieldops_proof_v1",
        params,
      });
      expect(driverAResignedClient.__calls[0]?.params.p_idempotency_key).toBe(idempotencyKey);
      expect(await storeA.countPending()).toBe(0);

      // Second drain is a no-op.
      const drainA2 = await drainMobileV2Outbox({ supabase: driverAResignedClient, outbox: outboxA });
      expect(drainA2).toMatchObject({ attempted: 0, succeeded: 0, failed: 0, dead: 0 });
      expect(driverAResignedClient.__calls).toHaveLength(1);
    } finally {
      memory.db.close();
    }
  });

  test("P1.3: attestation PT401 queues original clean params; generic 401/403/42501 and hub pickup release never queue", async () => {
    const memory = createMemorySqlite();
    try {
      const createSqliteOutboxStore = loadIsolatedSqliteOutboxStore(memory);
      const store = createSqliteOutboxStore({ owner: { userId: DRIVER_A, organizationId: ORG_A } });
      await store.init();
      const outbox = createOutbox(store);

      // Attestation challenge refused with PT401 -> original params queued cleanly.
      const key = newIdempotencyKey();
      const params = { p_stop_id: STOP_ID, p_outcome: "delivered", p_evidence: {}, p_idempotency_key: key };
      const dummyClient = makeRpcSupabase(() => ({ data: { ok: true }, error: null, status: 200 }));
      const attestFailure = await callRpcOrEnqueue(
        {
          supabase: dummyClient,
          activeRole: "driver",
          outbox,
          attestRpc: async () => {
            throw Object.assign(new Error("Auth session revoked"), { code: "PT401", status: 401 });
          },
        },
        "submit_fieldops_proof_v1",
        params,
      ).catch((error: unknown) => error);
      expect(isMobileV2WriteQueued(attestFailure)).toBe(true);
      expect((await store.list()).map((row) => row.args)).toEqual([params]);
      await store.clear();

      // Hub pickup release carries recipient OTP and must NEVER queue even on PT401.
      const pt401Client = makeRpcSupabase(() => ({
        data: null,
        error: { code: "PT401", message: "Auth session revoked" },
        status: 401,
      }));
      const pickupFailure = await callRpcOrEnqueue(
        { supabase: pt401Client, activeRole: "driver", outbox },
        "release_fieldops_hub_pickup_v1",
        { p_queue_id: newIdempotencyKey(), p_otp: "123456" },
      ).catch((error: unknown) => error);
      expect(isMobileV2WriteQueued(pickupFailure)).toBe(false);
      expect(await store.countPending()).toBe(0);

      // Generic 401 (PGRST301), 403, and 42501 must NOT queue.
      for (const err of [
        { code: "PGRST301", message: "JWT expired", status: 401 },
        { code: "PT403", message: "mfa_required", status: 403 },
        { code: "42501", message: "permission denied", status: 403 },
      ]) {
        const deniedClient = makeRpcSupabase(() => ({
          data: null,
          error: { code: err.code, message: err.message },
          status: err.status,
        }));
        const denied = await callRpcOrEnqueue(
          { supabase: deniedClient, activeRole: "driver", outbox },
          "submit_fieldops_proof_v1",
          { p_stop_id: STOP_ID, p_idempotency_key: newIdempotencyKey() },
        ).catch((error: unknown) => error);
        expect(isMobileV2WriteQueued(denied)).toBe(false);
      }
      expect(await store.countPending()).toBe(0);
    } finally {
      memory.db.close();
    }
  });

  test("P1.4: route departure hits PostgREST PT401 before getUser, stays queued (not dead), stays isolated from driver B, and sends once when driver A returns", async () => {
    const memory = createMemorySqlite();
    try {
      const createSqliteOutboxStore = loadIsolatedSqliteOutboxStore(memory);
      const storeA = createSqliteOutboxStore({ owner: { userId: DRIVER_A, organizationId: ORG_A } });
      const storeB = createSqliteOutboxStore({ owner: { userId: DRIVER_B, organizationId: ORG_A } });
      await storeA.init();
      await storeB.init();

      const outboxA = createOutbox(storeA);
      const outboxB = createOutbox(storeB);
      const request = await enqueueRouteDeparture(outboxA, CONTEXT_A, DEPARTURE_INPUT, "Request departure");

      const revoked = makeDepartureClient(DRIVER_A);
      revoked.scopeRead.mockResolvedValue({
        data: null,
        error: { code: "PT401", message: "Auth session revoked" },
        status: 401,
      });
      // Even if GoTrue would have answered with an error, ui_me_v1 runs first and raises PT401.
      revoked.auth.getUser.mockResolvedValue({
        data: { user: null },
        error: new AuthApiError("Session not found", 403, "session_not_found"),
      });

      const revokedSync = await outboxA.sync(
        createRouteDepartureExecutor(revoked.client, jest.fn()),
        { shouldRetry },
      );
      expect(revokedSync).toMatchObject({ attempted: 1, succeeded: 0, failed: 0, dead: 0 });
      expect(revoked.server).not.toHaveBeenCalled();
      expect(revoked.auth.getUser).not.toHaveBeenCalled();

      const afterRevoke = await storeA.get(request.id);
      expect(afterRevoke?.status).toBe("queued");
      expect(afterRevoke?.attempt_count).toBe(0);
      expect(afterRevoke?.args).toEqual(DEPARTURE_ARGS);
      expect(routeDepartureRequestState(afterRevoke)).toBe("pending");

      // Driver B cannot see or dispatch Driver A's departure.
      const driverB = makeDepartureClient(DRIVER_B);
      expect(await storeB.list()).toHaveLength(0);
      const syncB = await outboxB.sync(
        createRouteDepartureExecutor(driverB.client, jest.fn()),
        { shouldRetry },
      );
      expect(syncB).toMatchObject({ attempted: 0, succeeded: 0, failed: 0, dead: 0 });
      expect(driverB.server).not.toHaveBeenCalled();
      await expect(
        createRouteDepartureExecutor(driverB.client, jest.fn())(ROUTE_DEPARTURE_RPC, DEPARTURE_ARGS),
      ).rejects.toThrow(/Departure session is unavailable/);
      expect(driverB.server).not.toHaveBeenCalled();

      // Driver A signs back in and syncs: departure dispatches once with exact original id & payload.
      const restored = makeDepartureClient(DRIVER_A);
      const restoredSync = await outboxA.sync(
        createRouteDepartureExecutor(restored.client, jest.fn()),
        { shouldRetry },
      );
      expect(restoredSync).toMatchObject({
        attempted: 1,
        succeeded: 1,
        succeededIds: [request.id],
        failed: 0,
        dead: 0,
      });
      expect(restored.server).toHaveBeenCalledTimes(1);
      expect(restored.server).toHaveBeenCalledWith(ROUTE_DEPARTURE_RPC, { p_input: DEPARTURE_PAYLOAD });
      expect(await storeA.get(request.id)).toBeNull();
    } finally {
      memory.db.close();
    }
  });

  test.each([
    ["getUser", "session_not_found", new AuthApiError("Session not found", 403, "session_not_found")],
    ["getUser", "session_expired", new AuthApiError("Session expired", 401, "session_expired")],
    ["getUser", "session_revoked", new AuthApiError("Session revoked", 401, "session_revoked")],
    ["getSession", "refresh_token_not_found", new AuthApiError("Refresh Token Not Found", 400, "refresh_token_not_found")],
    ["getSession", "session_expired", new AuthApiError("Session expired", 401, "session_expired")],
    ["dispatch", "PT401", { code: "PT401", message: "Auth session revoked" }],
  ] as const)(
    "P1.4: ended-session refusal at %s (%s) keeps route departure queued (not dead) and resends once on return",
    async (boundary, _codeLabel, error) => {
      const memory = createMemorySqlite();
      try {
        const createSqliteOutboxStore = loadIsolatedSqliteOutboxStore(memory);
        const store = createSqliteOutboxStore({ owner: { userId: DRIVER_A, organizationId: ORG_A } });
        await store.init();
        const outbox = createOutbox(store);
        const request = await enqueueRouteDeparture(outbox, CONTEXT_A, DEPARTURE_INPUT, "Request departure");

        const revoked = makeDepartureClient(DRIVER_A);
        if (boundary === "getUser") {
          revoked.auth.getUser.mockResolvedValue({ data: { user: null }, error });
        } else if (boundary === "getSession") {
          revoked.auth.getSession.mockResolvedValue({ data: { session: null }, error });
        } else {
          revoked.server.mockResolvedValue({ data: null, error, status: 401 });
        }

        const tracked = createFieldOpsOutboxEntryExecutor(revoked.client, async () => DEVICE_ID);
        const firstSync = await outbox.sync(
          createRouteDepartureExecutor(revoked.client, jest.fn()),
          {
            shouldRetry,
            executeEntry: boundary === "dispatch" ? tracked : undefined,
          },
        );
        expect(firstSync).toMatchObject({ attempted: 1, succeeded: 0, failed: 0, dead: 0 });
        if (boundary !== "dispatch") {
          expect(revoked.server).not.toHaveBeenCalled();
        }

        const saved = await store.get(request.id);
        expect(saved?.status).toBe("queued");
        expect(saved?.attempt_count).toBe(0);
        expect(saved?.id).toBe(request.id);
        expect(saved?.args).toEqual(DEPARTURE_ARGS);
        expect(routeDepartureRequestState(saved)).toBe("pending");

        const restored = makeDepartureClient(DRIVER_A);
        const secondSync = await outbox.sync(
          createRouteDepartureExecutor(restored.client, jest.fn()),
          { shouldRetry },
        );
        expect(secondSync).toMatchObject({
          attempted: 1,
          succeeded: 1,
          succeededIds: [request.id],
          failed: 0,
          dead: 0,
        });
        expect(restored.server).toHaveBeenCalledTimes(1);
        expect(restored.server).toHaveBeenCalledWith(ROUTE_DEPARTURE_RPC, { p_input: DEPARTURE_PAYLOAD });
        expect(await store.get(request.id)).toBeNull();
      } finally {
        memory.db.close();
      }
    },
  );

  test.each(["ui_me_pt401", "gotrue_session_not_found"] as const)(
    "P1.4: real createMobileClient keeps route departure queued on live revocation (%s) and dispatches once after re-sign-in",
    async (mode) => {
      const memory = createMemorySqlite();
      const supabaseUrl = "https://revocation-test.supabase.co";
      const storageKey = "sb-revocation-test-auth-token";
      const tokenA = makeSyntheticJwt(DRIVER_A, "session-revoked-1");
      const tokenA2 = makeSyntheticJwt(DRIVER_A, "session-fresh-2");
      const storage = makeMemoryAuthStorage({
        [storageKey]: makeSessionPayload(DRIVER_A, tokenA),
      });

      const serverDispatches: Array<{ token: string; body: unknown }> = [];
      let revoked = true;
      const originalFetch = global.fetch;
      global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const headers = new Headers(init?.headers);
        const auth = headers.get("authorization") ?? "";

        if (url.endsWith("/rest/v1/rpc/ui_me_v1")) {
          if (revoked && mode === "ui_me_pt401") {
            return new Response(
              JSON.stringify({ code: "PT401", message: "Auth session revoked" }),
              { status: 401, headers: { "content-type": "application/json" } },
            );
          }
          return new Response(
            JSON.stringify({
              user: { id: DRIVER_A },
              org: { id: ORG_A },
              access_scope: { scope_type: "tenant", scope_id: ORG_A },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }

        if (url.endsWith("/auth/v1/user")) {
          if (revoked && mode === "gotrue_session_not_found") {
            return new Response(
              JSON.stringify({
                code: 403,
                error_code: "session_not_found",
                msg: "Session from session_id claim in JWT does not exist",
              }),
              { status: 403, headers: { "content-type": "application/json" } },
            );
          }
          return new Response(
            JSON.stringify({ id: DRIVER_A, aud: "authenticated", role: "authenticated" }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }

        if (url.endsWith(`/rest/v1/rpc/${ROUTE_DEPARTURE_RPC}`)) {
          serverDispatches.push({
            token: auth,
            body: init?.body ? JSON.parse(String(init.body)) : null,
          });
          return new Response(
            JSON.stringify({
              route_run_id: ROUTE_ID,
              route_departure: { confirmed_at: "2026-10-08T00:00:00Z" },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }

        return new Response(JSON.stringify({}), { status: 200, headers: { "content-type": "application/json" } });
      }) as typeof fetch;

      try {
        const createSqliteOutboxStore = loadIsolatedSqliteOutboxStore(memory);
        const store = createSqliteOutboxStore({ owner: { userId: DRIVER_A, organizationId: ORG_A } });
        await store.init();
        const outbox = createOutbox(store);
        const request = await enqueueRouteDeparture(outbox, CONTEXT_A, DEPARTURE_INPUT, "Request departure");

        const client = createMobileClient({
          supabaseUrl,
          supabaseAnonKey: "synthetic-anon-key",
          storage,
        });
        const execute = createRouteDepartureExecutor(client, jest.fn());

        const firstSync = await outbox.sync(execute, { shouldRetry });
        expect(firstSync).toMatchObject({ attempted: 1, succeeded: 0, failed: 0, dead: 0 });
        expect(serverDispatches).toHaveLength(0);

        const queued = await store.get(request.id);
        expect(queued?.status).toBe("queued");
        expect(queued?.attempt_count).toBe(0);
        expect(queued?.args).toEqual(DEPARTURE_ARGS);
        expect(routeDepartureRequestState(queued)).toBe("pending");

        // Driver A signs back in with a fresh session.
        revoked = false;
        await storage.setItem(storageKey, makeSessionPayload(DRIVER_A, tokenA2));
        const secondSync = await outbox.sync(execute, { shouldRetry });
        expect(secondSync).toMatchObject({
          attempted: 1,
          succeeded: 1,
          succeededIds: [request.id],
          failed: 0,
          dead: 0,
        });
        expect(serverDispatches).toEqual([
          { token: `Bearer ${tokenA2}`, body: { p_input: DEPARTURE_PAYLOAD } },
        ]);
        expect(await store.get(request.id)).toBeNull();
      } finally {
        global.fetch = originalFetch;
        memory.db.close();
      }
    },
  );
});
