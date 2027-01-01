import { createClient } from "@supabase/supabase-js";
import { createSupabaseExecutor } from "../../../packages/auth/src/mobile";
import { isRetriableSupabaseError } from "../../../packages/api/src/retry";
import { createOutbox } from "../../../packages/mobile-core/src/outbox";
import { createMemoryKeyValueStore, createMemoryOutboxStore } from "../../../apps/fieldops/src/mobile-memory-store";
import { syncCompletionOutbox } from "../../../apps/fieldops/src/mobile-completion-readback-storage";
import { DEFAULT_MOBILE_SYNC_POLICY } from "../../../apps/fieldops/src/mobile-sync-policy";
import {
  callRpcOrEnqueue, drainMobileV2Outbox, isMobileV2WriteQueued,
} from "../../../apps/fieldops/src/mobile-v2-rpc-hooks";

const rpc = "submit_fieldops_proof_v1";
const args = {
  p_stop_id: "00000000-0000-4000-8000-000000000001",
  p_outcome: "delivered",
  p_evidence: { payment_collection: { collected_amount: 80, method: "cash" } },
  p_idempotency_key: "00000000-0000-4000-8000-000000000002",
};
const deferred = { code: "PT429", details: "route_stop_closeout_deferred", message: "Route stop closeout pending" };
const response = (body: unknown, status: number) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function fixture() {
  const fetch = jest.fn();
  const supabase = createClient("https://closeout.invalid", "synthetic-only", {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { fetch },
  });
  const outbox = createOutbox(createMemoryOutboxStore());
  const syncPolicy = { ...DEFAULT_MOBILE_SYNC_POLICY, maxRetryAttempts: 1 };
  return { fetch, supabase, outbox, syncPolicy, activeRole: "driver" as const };
}

afterEach(() => { jest.useRealTimers(); });

test("PostgREST deferral survives tracked and background drains, then sends the same proof once", async () => {
  jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate", "setTimeout"] });
  jest.setSystemTime(Date.parse("2026-01-01T00:00:00Z"));
  const ctx = fixture();
  const { outbox, fetch, supabase } = ctx;
  const deviceId = "00000000-0000-4000-8000-000000000003";
  fetch.mockImplementation(() => response(deferred, 429));
  const error = await callRpcOrEnqueue(ctx, rpc, args).catch(reason => reason);
  expect(error).toMatchObject({ code: "PT429", details: deferred.details, status: 429 });
  expect(isMobileV2WriteQueued(error)).toBe(true);
  const [queued] = await outbox.list();
  expect(queued).toMatchObject({ rpc, args, status: "queued" });

  expect(await drainMobileV2Outbox({ ...ctx, deviceId })).toMatchObject({ failed: 1, succeeded: 0, dead: 0 });
  const [waiting] = await outbox.list();
  expect(waiting).toMatchObject({ id: queued.id, args, attempt_count: 0, next_attempt_at: expect.any(String) });
  expect(await drainMobileV2Outbox({ ...ctx, deviceId })).toMatchObject({ attempted: 0 });
  jest.setSystemTime(Date.parse(waiting.next_attempt_at!));

  // The background Supabase executor throws a raw error without HTTP status.
  const background = await syncCompletionOutbox(outbox, createSupabaseExecutor(supabase),
    createMemoryKeyValueStore(), async () => null, { shouldRetry: isRetriableSupabaseError, maxAttempts: 1 });
  expect(background).toMatchObject({ failed: 1, dead: 0 });
  jest.setSystemTime(Date.parse((await outbox.get(queued.id))!.next_attempt_at!));
  fetch.mockImplementation(() => response({ state: "accepted", result: { ok: true, state: "done" } }, 200));
  expect(await drainMobileV2Outbox({ ...ctx, deviceId })).toMatchObject({ succeeded: 1, dead: 0 });
  expect(await outbox.list()).toEqual([]);
  expect(await drainMobileV2Outbox({ ...ctx, deviceId })).toMatchObject({ attempted: 0 });
  const tracked = { p_entry_id: queued.id, p_queued_at: queued.created_at, p_rpc: rpc, p_args: args, p_device_id: deviceId };
  expect(fetch.mock.calls.map(([, init]) => JSON.parse(init.body))).toEqual([args, tracked, args, tracked]);
});

test.each([["23503", 409], ["23514", 400], ["42501", 403]] as const)(
  "%s stays permanent even with the same message", async (code, status) => {
    const ctx = fixture();
    ctx.fetch.mockResolvedValue(response({ ...deferred, code }, status));
    await expect(callRpcOrEnqueue(ctx, rpc, args)).rejects.toMatchObject({ code });
    expect(await ctx.outbox.list()).toEqual([]);
  },
);

test.each([[rpc, "other_limit"], ["record_scan_event_v1", deferred.details]])(
  "unrelated limits on %s still respect the attempt budget", async (name, details) => {
    const ctx = fixture();
    ctx.fetch.mockResolvedValue(response({ ...deferred, details }, 429));
    await ctx.outbox.enqueue({ rpc: name, args });
    expect(await drainMobileV2Outbox(ctx)).toMatchObject({ failed: 0, dead: 1 });
  },
);
