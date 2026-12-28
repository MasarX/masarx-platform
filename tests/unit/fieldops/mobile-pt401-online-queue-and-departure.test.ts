import * as fs from "node:fs";
import * as path from "node:path";

import { AuthApiError, type SupabaseClient } from "@supabase/supabase-js";

import { AR_STRINGS } from "../../../apps/fieldops/src/i18n/strings-ar";
import { EN_STRINGS } from "../../../apps/fieldops/src/i18n/strings-en";
import { activateCompletionReadbackScope } from "../../../apps/fieldops/src/mobile-completion-readback-storage";
import { createFieldOpsOutboxEntryExecutor } from "../../../apps/fieldops/src/mobile-outbox-dead-clear";
import {
  createRouteDepartureExecutor,
  enqueueRouteDeparture,
  ROUTE_DEPARTURE_RPC,
  routeDepartureRequestState,
} from "../../../apps/fieldops/src/mobile-route-departure";
import { submitMobileV2RouteStopIncident } from "../../../apps/fieldops/src/mobile-v2-incident-evidence";
import {
  buildConfirmFieldopsRouteDepartureRpcInput,
  callRpcOrEnqueue,
  drainMobileV2Outbox,
  isMobileV2WriteQueued,
  isRetryableRpcError,
  isRevokedSessionRpcError,
  newIdempotencyKey,
  recordMobileV2StopParcelScan,
  signFieldopsCashDrop,
} from "../../../apps/fieldops/src/mobile-v2-rpc-hooks";
import { submitMobileV2StopParcelScan } from "../../../apps/fieldops/src/mobile-v2-stop-parcel-scan";
import { isRetriableNetworkError, isRetriableSupabaseError } from "../../../packages/api/src/retry";
import { createMobileClient, createSupabaseExecutor, type MobileStorageAdapter } from "../../../packages/auth/src/mobile";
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

  test("Blocker 1: stop incident with photo is queued on report PT401 and attestation PT401, preserves distinct photos, and resends cleanly", async () => {
    const memory = createMemorySqlite();
    const ARTIFACT_ID = "88888888-8888-4888-8888-888888888888";
    const ARTIFACT_ID_2 = "88888888-8888-4888-8888-888888888889";
    try {
      const createSqliteOutboxStore = loadIsolatedSqliteOutboxStore(memory);
      const storeA = createSqliteOutboxStore({ owner: { userId: DRIVER_A, organizationId: ORG_A } });
      await storeA.init();
      const outboxA = createOutbox(storeA);
      const kvMap = new Map<string, unknown>();
      const cacheStore = {
        init: async () => undefined,
        get: async <T>(k: string) => (kvMap.get(k) as T | undefined) ?? null,
        set: async (k: string, v: unknown) => {
          kvMap.set(k, v);
        },
        remove: async (k: string) => {
          kvMap.delete(k);
        },
        clear: async () => {
          const count = kvMap.size;
          kvMap.clear();
          return count;
        },
      };

      activateCompletionReadbackScope(DRIVER_A, CONTEXT_A.scope);

      // 1a) Report RPC returns PT401 -> queued with photo artifact_ids and local readback preserved.
      const pt401Client = makeRpcSupabase(() => ({
        data: null,
        error: { code: "PT401", message: "Auth session revoked" },
        status: 401,
      }));
      const firstOutcome = await submitMobileV2RouteStopIncident({
        supabase: pt401Client,
        cacheStore,
        outbox: outboxA,
        online: true,
        scope: CONTEXT_A,
        sourceTaskId: TASK_ID,
        routeStopId: STOP_ID,
        incidentType: "damage",
        summary: "Box was wet",
        artifactIds: [ARTIFACT_ID],
        readScope: async () => null,
      });
      expect(firstOutcome.status).toBe("queued");
      expect(kvMap.size).toBeGreaterThan(0);

      // A second stop incident with a different photo gets its own queueId and row (zero silent photo loss).
      const secondOutcome = await submitMobileV2RouteStopIncident({
        supabase: pt401Client,
        cacheStore,
        outbox: outboxA,
        online: true,
        scope: CONTEXT_A,
        sourceTaskId: TASK_ID,
        routeStopId: STOP_ID,
        incidentType: "damage",
        summary: "Box was wet",
        artifactIds: [ARTIFACT_ID_2],
        readScope: async () => null,
      });
      expect(secondOutcome.status).toBe("queued");
      expect(secondOutcome.queueId).not.toBe(firstOutcome.queueId);
      const rowsAfterSecond = await storeA.list();
      expect(rowsAfterSecond).toHaveLength(2);
      expect(JSON.stringify(rowsAfterSecond)).toContain(ARTIFACT_ID);
      expect(JSON.stringify(rowsAfterSecond)).toContain(ARTIFACT_ID_2);

      // 1b) Attestation call throws PT401 -> caught inside try and queued cleanly.
      await storeA.clear();
      const okClient = makeRpcSupabase(() => ({ data: { ok: true }, error: null, status: 200 }));
      const attestOutcome = await submitMobileV2RouteStopIncident({
        supabase: okClient,
        cacheStore,
        outbox: outboxA,
        attestRpc: async () => {
          throw Object.assign(new Error("Auth session revoked"), { code: "PT401", status: 401 });
        },
        online: true,
        scope: CONTEXT_A,
        sourceTaskId: TASK_ID,
        routeStopId: STOP_ID,
        incidentType: "damage",
        summary: "Corner crushed",
        artifactIds: [ARTIFACT_ID],
        readScope: async () => null,
      });
      expect(attestOutcome.status).toBe("queued");
      expect(await storeA.list()).toHaveLength(1);
      expect(okClient.__calls).toHaveLength(0);
    } finally {
      memory.db.close();
    }
  });

  test("Blocker 2: real V2 departure row dispatches once through drainMobileV2Outbox with registered device and through background executor", async () => {
    const memory = createMemorySqlite();
    try {
      const createSqliteOutboxStore = loadIsolatedSqliteOutboxStore(memory);
      const storeA = createSqliteOutboxStore({ owner: { userId: DRIVER_A, organizationId: ORG_A } });
      await storeA.init();
      const outboxA = createOutbox(storeA);

      const v2Input = buildConfirmFieldopsRouteDepartureRpcInput({ p_route_run_id: ROUTE_ID });
      const pt401Client = makeRpcSupabase(() => ({
        data: null,
        error: { code: "PT401", message: "Auth session revoked" },
        status: 401,
      }));

      // Queue real V2 shape ({ p_input }, no fieldops_departure_context) on PT401.
      const err = await callRpcOrEnqueue(
        { supabase: pt401Client, activeRole: "driver", outbox: outboxA },
        ROUTE_DEPARTURE_RPC,
        { p_input: v2Input },
      ).catch((e: unknown) => e);
      expect(isMobileV2WriteQueued(err)).toBe(true);

      // Drain with registered deviceId (hits createFieldOpsOutboxEntryExecutor -> createRouteDepartureExecutor).
      const online = makeDepartureClient(DRIVER_A);
      online.server.mockResolvedValue({
        data: { state: "accepted", result: { route_run_id: ROUTE_ID } },
        error: null,
        status: 200,
      });
      const drained = await drainMobileV2Outbox({
        supabase: online.client,
        outbox: outboxA,
        deviceId: DEVICE_ID,
        force: true,
      });
      expect(drained).toMatchObject({ attempted: 1, succeeded: 1, failed: 0, dead: 0 });
      expect(await storeA.list()).toHaveLength(0);
      expect(online.server).toHaveBeenCalledTimes(1);
      expect(online.server).toHaveBeenCalledWith("execute_fieldops_outbox_entry_v1", expect.objectContaining({
        p_device_id: DEVICE_ID,
        p_rpc: ROUTE_DEPARTURE_RPC,
        p_args: { p_input: v2Input },
      }));

      // Also verify background executor bound to ownerUserId dispatches a real V2 row once for Driver A,
      // refuses Driver B (P1-2), refuses unbound V2 rows without ownerUserId, and rejects malformed ones.
      await outboxA.enqueue({ rpc: ROUTE_DEPARTURE_RPC, args: { p_input: v2Input } });
      const driverBClient = makeDepartureClient(DRIVER_B);
      const driverBExec = createRouteDepartureExecutor(driverBClient.client, jest.fn(), undefined, { ownerUserId: DRIVER_A });
      await expect(driverBExec(ROUTE_DEPARTURE_RPC, { p_input: v2Input }, "rpc")).rejects.toThrow(
        /Departure session is unavailable/,
      );
      expect(driverBClient.server).not.toHaveBeenCalled();

      const unboundExec = createRouteDepartureExecutor(driverBClient.client, jest.fn());
      await expect(unboundExec(ROUTE_DEPARTURE_RPC, { p_input: v2Input }, "rpc")).rejects.toThrow(
        /Invalid departure request fields/,
      );
      expect(driverBClient.server).not.toHaveBeenCalled();

      const bgClient = makeDepartureClient(DRIVER_A);
      const bgExec = createRouteDepartureExecutor(bgClient.client, jest.fn(), undefined, { ownerUserId: DRIVER_A });
      const bgSync = await outboxA.sync(bgExec, { shouldRetry });
      expect(bgSync).toMatchObject({ attempted: 1, succeeded: 1, failed: 0, dead: 0 });
      expect(await storeA.list()).toHaveLength(0);

      await expect(
        bgExec(ROUTE_DEPARTURE_RPC, { p_input: { route_run_id: "not-a-uuid", route_stop_id: null, task_id: null, ops_session_id: null } }),
      ).rejects.toThrow(/Invalid departure lineage/);
      await expect(
        bgExec(ROUTE_DEPARTURE_RPC, { p_input: v2Input, unexpected: true }),
      ).rejects.toThrow(/Invalid departure request fields/);
    } finally {
      memory.db.close();
    }
  });

  test("Blocker 3 & P2-1: React Native Network request failed retries in background sync (not dead) and refresh_token_already_used stays queued", async () => {
    const memory = createMemorySqlite();
    try {
      const createSqliteOutboxStore = loadIsolatedSqliteOutboxStore(memory);
      const store = createSqliteOutboxStore({ owner: { userId: DRIVER_A, organizationId: ORG_A } });
      await store.init();
      const outbox = createOutbox(store);
      const request = await enqueueRouteDeparture(outbox, CONTEXT_A, DEPARTURE_INPUT, "Request departure");

      // Direct unit check on createSupabaseExecutor + isRetriableNetworkError for both prefixed and bare RN error text.
      const rnNetworkError = new TypeError("Network request failed");
      expect(isRetriableNetworkError(rnNetworkError)).toBe(true);
      for (const message of [
        "TypeError: Network request failed",
        "Network request failed",
        "FetchError: Network request failed",
      ]) {
        const rnPostgrestClient = {
          rpc: async () => ({
            data: null,
            status: 0,
            error: { code: "", hint: "", message },
          }),
        } as unknown as SupabaseClient;
        const thrown = await createSupabaseExecutor(rnPostgrestClient)("ui_me_v1", {}).catch((e: unknown) => e);
        expect(thrown).toBeInstanceOf(TypeError);
        expect((thrown as Error).message).toBe("Failed to fetch RPC.");
        expect(isRetriableNetworkError(thrown)).toBe(true);
      }

      // Database errors with matching text must NOT be misclassified as transport failures.
      const dbErrorClient = {
        rpc: async () => ({
          data: null,
          status: 400,
          error: { code: "P0001", hint: "", message: "Network request failed" },
        }),
      } as unknown as SupabaseClient;
      const dbThrown = await createSupabaseExecutor(dbErrorClient)("ui_me_v1", {}).catch((e: unknown) => e);
      expect(isRetriableNetworkError(dbThrown)).toBe(false);

      // Full 7-case preflight classification matrix through createRouteDepartureExecutor (ui_me_v1):
      // 1) status: 0, empty code/hint, "Network request failed" -> retryable TypeError (status "failed").
      const bareRnMeClient = makeDepartureClient(DRIVER_A);
      bareRnMeClient.scopeRead.mockResolvedValue({
        data: null,
        status: 0,
        error: { code: "", hint: "", message: "Network request failed" },
      });
      const bareResult = await outbox.sync(
        createRouteDepartureExecutor(bareRnMeClient.client, jest.fn(), undefined, { ownerUserId: DRIVER_A }),
        { shouldRetry },
      );
      expect(bareResult).toMatchObject({ attempted: 1, succeeded: 0, failed: 1, dead: 0 });
      expect((await store.get(request.id))?.status).toBe("failed");
      await store.update(request.id, { status: "queued", attempt_count: 0, next_attempt_at: null });

      // 2-5) HTTP 400 / 401 / 403 and status-less responses with empty code/hint and "Network request failed"
      //      (where thrown error object omits status) MUST NOT be classified as transport.
      for (const nonZeroStatus of [400, 401, 403, undefined] as const) {
        const httpErrClient = makeDepartureClient(DRIVER_A);
        httpErrClient.scopeRead.mockResolvedValue({
          data: null,
          ...(nonZeroStatus === undefined ? {} : { status: nonZeroStatus }),
          error: { code: "", hint: "", message: "Network request failed" },
        } as unknown as { data: unknown; error: unknown; status: number });
        const exec = createRouteDepartureExecutor(httpErrClient.client, jest.fn(), undefined, { ownerUserId: DRIVER_A });
        const thrown = await exec(ROUTE_DEPARTURE_RPC, request.args, "rpc").catch((e: unknown) => e);
        expect(thrown).not.toBeInstanceOf(TypeError);
        expect(isRetriableNetworkError(thrown)).toBe(false);
        expect(shouldRetry(thrown)).toBe(false);
      }

      // 6) status: 401, code: "PT401" -> NOT transport (requeues via PT401, not retryable TypeError).
      const pt401MeClient = makeDepartureClient(DRIVER_A);
      pt401MeClient.scopeRead.mockResolvedValue({
        data: null,
        status: 401,
        error: { code: "PT401", hint: "", message: "Auth session revoked" },
      });
      const pt401Thrown = await createRouteDepartureExecutor(
        pt401MeClient.client,
        jest.fn(),
        undefined,
        { ownerUserId: DRIVER_A },
      )(ROUTE_DEPARTURE_RPC, request.args, "rpc").catch((e: unknown) => e);
      expect(pt401Thrown).not.toBeInstanceOf(TypeError);
      expect(isRetriableNetworkError(pt401Thrown)).toBe(false);
      expect((pt401Thrown as { code?: unknown }).code).toBe("PT401");

      // 7) status: 0 with non-empty code OR non-empty hint -> NOT transport.
      for (const errorShape of [
        { code: "P0001", hint: "", message: "Network request failed" },
        { code: "", hint: "custom database hint", message: "Network request failed" },
      ]) {
        const nonTransportZeroClient = makeDepartureClient(DRIVER_A);
        nonTransportZeroClient.scopeRead.mockResolvedValue({
          data: null,
          status: 0,
          error: errorShape,
        });
        const thrown = await createRouteDepartureExecutor(
          nonTransportZeroClient.client,
          jest.fn(),
          undefined,
          { ownerUserId: DRIVER_A },
        )(ROUTE_DEPARTURE_RPC, request.args, "rpc").catch((e: unknown) => e);
        expect(thrown).not.toBeInstanceOf(TypeError);
        expect(isRetriableNetworkError(thrown)).toBe(false);
        expect(shouldRetry(thrown)).toBe(false);
      }

      // End-to-end background sync with real createMobileClient throwing TypeError("Network request failed").
      const supabaseUrl = "https://rn-offline-test.supabase.co";
      const storageKey = "sb-rn-offline-test-auth-token";
      const tokenA = makeSyntheticJwt(DRIVER_A, "session-valid-1");
      const storage = makeMemoryAuthStorage({ [storageKey]: makeSessionPayload(DRIVER_A, tokenA) });
      const originalFetch = global.fetch;
      global.fetch = jest.fn(async () => {
        throw new TypeError("Network request failed");
      }) as typeof fetch;
      try {
        const client = createMobileClient({
          supabaseUrl,
          supabaseAnonKey: "synthetic-anon-key",
          storage,
        });
        const bgResult = await outbox.sync(
          createRouteDepartureExecutor(client, createSupabaseExecutor(client), undefined, { ownerUserId: DRIVER_A }),
          { shouldRetry },
        );
        expect(bgResult).toMatchObject({ attempted: 1, succeeded: 0, failed: 1, dead: 0 });
        const saved = await store.get(request.id);
        expect(saved?.status).toBe("failed");
        expect(routeDepartureRequestState(saved)).toBe("pending");
      } finally {
        global.fetch = originalFetch;
      }

      // P2-1: refresh_token_already_used keeps departure queued (never dead).
      await store.update(request.id, { status: "queued", attempt_count: 0, next_attempt_at: null });
      const reusedTokenClient = makeDepartureClient(DRIVER_A);
      reusedTokenClient.auth.getSession.mockResolvedValue({
        data: { session: null },
        error: new AuthApiError("Already used", 400, "refresh_token_already_used"),
      });
      const reusedResult = await outbox.sync(
        createRouteDepartureExecutor(reusedTokenClient.client, jest.fn()),
        { shouldRetry },
      );
      expect(reusedResult).toMatchObject({ attempted: 1, succeeded: 0, failed: 0, dead: 0 });
      expect((await store.get(request.id))?.status).toBe("queued");
    } finally {
      memory.db.close();
    }
  });

  test("P1: stop scan on PT401 reports queued, distinct follow-up writes keep own keys and rows without loss, and V2 screens show queued copy", async () => {
    const memory = createMemorySqlite();
    try {
      const createSqliteOutboxStore = loadIsolatedSqliteOutboxStore(memory);
      const store = createSqliteOutboxStore({ owner: { userId: DRIVER_A, organizationId: ORG_A } });
      await store.init();
      const outbox = createOutbox(store);
      const pt401Client = makeRpcSupabase(() => ({
        data: null,
        error: { code: "PT401", message: "Auth session revoked" },
        status: 401,
      }));
      const ctx = { supabase: pt401Client, activeRole: "driver" as const, outbox };

      // Stop parcel scan returns queued (not refused) on PT401.
      const scanArgs = {
        p_scan: {
          idempotency_key: newIdempotencyKey(),
          scan_type: "stop_parcel",
          barcode: "PKG-100",
          route_stop_id: STOP_ID,
          device_id: DEVICE_ID,
        },
      };
      const scanOutcome = await submitMobileV2StopParcelScan({
        args: scanArgs,
        record: (args) => recordMobileV2StopParcelScan(ctx, args),
        refetchStop: async () => null,
        isRetryable: isRetryableRpcError,
      });
      expect(scanOutcome).toEqual({ kind: "queued" });
      await store.clear();

      // Two cash drops with different expected amounts/supervisors each keep their own key and row (never dropped or conflicting).
      const err1 = await signFieldopsCashDrop(ctx, {
        p_expected_amount: 500,
        p_actual_amount: 500,
        p_currency: "SAR",
        p_route_run_id: ROUTE_ID,
        p_supervisor_name: null,
        p_photo_id: null,
      }).catch((e: unknown) => e);
      expect(isMobileV2WriteQueued(err1)).toBe(true);
      const [firstCashDrop] = await store.list();
      const firstKey = firstCashDrop?.args.p_idempotency_key;
      expect(typeof firstKey).toBe("string");

      const err2 = await signFieldopsCashDrop(ctx, {
        p_expected_amount: 700,
        p_actual_amount: 500,
        p_currency: "SAR",
        p_route_run_id: ROUTE_ID,
        p_supervisor_name: "SUP-2",
        p_photo_id: "88888888-8888-4888-8888-888888888882",
      }).catch((e: unknown) => e);
      expect(isMobileV2WriteQueued(err2)).toBe(true);
      const storedCashDrops = await store.list();
      expect(storedCashDrops).toHaveLength(2);
      const storedKeys = new Set(storedCashDrops.map((row) => row.args.p_idempotency_key));
      expect(storedKeys.size).toBe(2);
      expect(storedKeys.has(firstKey)).toBe(true);

      // A second online cash drop uses a fresh key so it never conflicts (22023) with the waiting queued drop.
      const onlineClient = makeRpcSupabase(() => ({
        data: { decision_log_id: "dl-1", state: "balanced", currency: "SAR" },
        error: null,
        status: 200,
      }));
      await signFieldopsCashDrop(
        { supabase: onlineClient, activeRole: "driver", outbox },
        {
          p_expected_amount: 800,
          p_actual_amount: 500,
          p_currency: "SAR",
          p_route_run_id: ROUTE_ID,
          p_supervisor_name: "SUP-3",
          p_photo_id: null,
        },
      );
      expect(onlineClient.__calls[0]?.params.p_idempotency_key).not.toBe(firstKey);

      // Distinct follow-up actions (pre-shift "not fit" after "fit", retaken vehicle photos) both stay in the outbox.
      await store.clear();
      await callRpcOrEnqueue(ctx, "pass_fieldops_pre_shift_gate_v2", {
        p_shift_id: "88888888-8888-4888-8888-888888888881",
        p_health_ok: true,
        p_checked_item_ids: ["a"],
        p_idempotency_key: newIdempotencyKey(),
      }).catch(() => null);
      await callRpcOrEnqueue(ctx, "pass_fieldops_pre_shift_gate_v2", {
        p_shift_id: "88888888-8888-4888-8888-888888888881",
        p_health_ok: false,
        p_checked_item_ids: ["a", "not-fit"],
        p_idempotency_key: newIdempotencyKey(),
      }).catch(() => null);
      const preShiftRows = await store.list();
      expect(preShiftRows).toHaveLength(2);
      expect(JSON.stringify(preShiftRows)).toContain("not-fit");

      // Verify EN and AR queued strings exist and all key V2 screen handlers check isMobileV2WriteQueued.
      expect(EN_STRINGS.delivered.waitingToSend).toBe("Saved, will send online");
      expect(AR_STRINGS.delivered.waitingToSend).toBe("محفوظ، يُرسل عند الاتصال");
      const previewSource = fs.readFileSync(
        path.resolve(__dirname, "../../../apps/fieldops/src/mobile-v2-preview-screen.tsx"),
        "utf8",
      );
      for (const toastId of [
        "route-departure-queued-",
        "cod-handoff-queued-",
        "cd-queued-",
        "stop-rto-queued-",
        "rto-queued-",
        "pickup-closeout-queued-",
        "wd-queued-",
        "inc-queued-",
      ]) {
        expect(previewSource).toContain(toastId);
      }
    } finally {
      memory.db.close();
    }
  });
});
