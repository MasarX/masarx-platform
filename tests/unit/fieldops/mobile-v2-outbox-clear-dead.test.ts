// #2200: the V2 shell's "Clear dead" confirms first, then drops only the
// non-retriable entries through the shared store call. A dead departure entry
// blocks departure (insert-if-absent keeps returning it); clearing it lets the
// next departure request queue again, as on the older Outbox screen.
import { createOutbox } from "@masarx/mobile-core";

import { AR_STRINGS, EN_STRINGS } from "../../../apps/fieldops/src/i18n";
import { createMemoryOutboxStore } from "../../../apps/fieldops/src/mobile-memory-store";
import { enqueueRouteDeparture, routeDepartureQueueId, routeDepartureRequestState } from "../../../apps/fieldops/src/mobile-route-departure";
import type { MobileV2ConfirmOptions } from "../../../apps/fieldops/src/mobile-v2-confirm";
import { confirmMobileV2ClearDeadOutbox } from "../../../apps/fieldops/src/mobile-v2-outbox-clear-dead";
import { clearDeadOutboxEntries, DEAD_OUTBOX_RECORD_RPC } from "../../../apps/fieldops/src/mobile-outbox-dead-clear";
import { clearMobileV2DeadOutbox } from "../../../apps/fieldops/src/mobile-v2-rpc-hooks";

const actor = "4d1fbd36-6b6e-4c35-acc4-5e3ad9043830";
const org = "22222222-2222-4222-8222-222222222222";
const route = "33333333-3333-4333-8333-333333333333";
const device = "55555555-5555-4555-8555-555555555555";
const accept = jest.fn(async () => ({ status: "accepted", report_id: device }));
const context = { actor, scope: JSON.stringify([org, "tenant", org]) };
const departure = { routeRunId: route, routeStopId: null, taskId: null, opsSessionId: null };
const departureId = routeDepartureQueueId(context, route);

async function flush(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

/** A device whose departure request died (a non-retriable server refusal) next to one queued write. */
async function deviceWithDeadDeparture() {
  const store = createMemoryOutboxStore();
  const outbox = createOutbox(store);
  await enqueueRouteDeparture(outbox, context, departure, "Request departure");
  const result = await outbox.sync(async () => {
    throw new Error("route_not_ready");
  }, { shouldRetry: () => false });
  expect(result.dead).toBe(1);
  await outbox.enqueue({ id: "queued-scan", rpc: "record_scan_event_v1", args: {} });
  return { store, outbox };
}

function captureConfirm() {
  const calls: MobileV2ConfirmOptions[] = [];
  const confirm = jest.fn((options: MobileV2ConfirmOptions) => {
    calls.push(options);
  });
  return { confirm, calls };
}

describe("FieldOps V2 Clear dead (#2200)", () => {
  test("a dead departure blocks departure until the driver confirms Clear dead", async () => {
    const { store, outbox } = await deviceWithDeadDeparture();
    expect(routeDepartureRequestState(await outbox.get(departureId))).toBe("blocked");
    // A second request returns the retained dead entry, so departure stays blocked.
    const retried = await enqueueRouteDeparture(outbox, context, departure, "Request departure");
    expect(retried.status).toBe("dead");

    const clear = jest.fn(() => clearDeadOutboxEntries(store, device, accept));
    const { confirm, calls } = captureConfirm();
    const onRetained = jest.fn();
    confirmMobileV2ClearDeadOutbox({ copy: EN_STRINGS.outbox, confirm, clear, lock: { current: false }, onRetained });

    // Nothing is cleared before the driver confirms.
    expect(calls).toHaveLength(1);
    expect(clear).not.toHaveBeenCalled();
    expect(calls[0]).toMatchObject({
      title: EN_STRINGS.outbox.clearDeadConfirmTitle,
      message: EN_STRINGS.outbox.clearDeadConfirm,
      cancelLabel: EN_STRINGS.outbox.clearDeadCancel,
      confirmLabel: EN_STRINGS.outbox.clearDeadConfirmCta,
      destructive: true,
    });

    calls[0]!.onConfirm();
    await flush();
    expect(clear).toHaveBeenCalledTimes(1);
    expect(onRetained).not.toHaveBeenCalled();

    // Only the dead entry is gone; the queued write still waits to sync.
    expect(await store.get(departureId)).toBeNull();
    expect(await store.get("queued-scan")).toMatchObject({ status: "queued" });
    expect(routeDepartureRequestState(await outbox.get(departureId))).toBe("none");

    // Departure is unblocked: the next request queues a fresh entry.
    const requeued = await enqueueRouteDeparture(outbox, context, departure, "Request departure");
    expect(requeued.status).toBe("queued");
    expect(routeDepartureRequestState(requeued)).toBe("pending");
  });

  test("cancel leaves the dead entry and departure stays blocked", async () => {
    const { store, outbox } = await deviceWithDeadDeparture();
    const clear = jest.fn(() => clearDeadOutboxEntries(store, device, accept));
    const confirm = jest.fn((options: MobileV2ConfirmOptions) => options.onCancel?.());
    confirmMobileV2ClearDeadOutbox({ copy: EN_STRINGS.outbox, confirm, clear, lock: { current: false }, onRetained: jest.fn() });
    await flush();
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(clear).not.toHaveBeenCalled();
    expect(routeDepartureRequestState(await outbox.get(departureId))).toBe("blocked");
  });

  test("the V2 clear reports the entry to the API schema and keeps what the server does not accept", async () => {
    const { store } = await deviceWithDeadDeparture();
    const [dead] = await store.list({ status: ["dead"] });
    const rpc = jest.fn()
      .mockResolvedValueOnce({ data: null, error: { code: "42501", message: "No matching server rejection" } })
      .mockResolvedValueOnce({ data: { status: "accepted", report_id: device }, error: null });
    const schema = jest.fn(() => ({ rpc }));
    const supabase = { schema } as never;

    await expect(clearMobileV2DeadOutbox({ supabase, store, deviceId: null })).resolves.toEqual({ cleared: 0, retained: 1 });
    await expect(clearMobileV2DeadOutbox({ supabase: null, store, deviceId: device })).resolves.toEqual({ cleared: 0, retained: 1 });
    expect(rpc).not.toHaveBeenCalled();
    await expect(clearMobileV2DeadOutbox({ supabase, store, deviceId: device })).resolves.toEqual({ cleared: 0, retained: 1 });
    expect(await store.get(departureId)).toMatchObject({ status: "dead" });
    await expect(clearMobileV2DeadOutbox({ supabase, store, deviceId: device })).resolves.toEqual({ cleared: 1, retained: 0 });
    expect(schema).toHaveBeenCalledWith("api");
    expect(rpc).toHaveBeenLastCalledWith(DEAD_OUTBOX_RECORD_RPC, {
      p_entry: { entry_id: departureId, device_id: device, queued_at: dead!.created_at },
    });
    expect(store.snapshot().map((entry) => entry.id)).toEqual(["queued-scan"]);
  });

  test("entries the server retains are explained to the driver", async () => {
    const onRetained = jest.fn();
    const { confirm, calls } = captureConfirm();
    confirmMobileV2ClearDeadOutbox({ copy: EN_STRINGS.outbox, confirm, clear: async () => ({ retained: 1 }), lock: { current: false }, onRetained });
    calls[0]!.onConfirm();
    await flush();
    expect(onRetained).toHaveBeenCalledTimes(1);
  });

  test("a failed clear reports once and releases the lock", async () => {
    const lock = { current: false };
    const onRetained = jest.fn();
    const error = new Error("disk full");
    const { confirm, calls } = captureConfirm();
    confirmMobileV2ClearDeadOutbox({ copy: EN_STRINGS.outbox, confirm, clear: () => Promise.reject(error), lock, onRetained });
    calls[0]!.onConfirm();
    await flush();
    expect(onRetained).toHaveBeenCalledTimes(1);
    expect(lock.current).toBe(false);
  });

  test("a clear in progress ignores another confirm and another tap", async () => {
    const lock = { current: false };
    const gate: { finish?: () => void } = {};
    const clear = jest.fn(() => new Promise<{ retained: number }>((resolve) => { gate.finish = () => resolve({ retained: 0 }); }));
    const { confirm, calls } = captureConfirm();
    const params = { copy: EN_STRINGS.outbox, confirm, clear, lock, onRetained: jest.fn() };
    confirmMobileV2ClearDeadOutbox(params);
    confirmMobileV2ClearDeadOutbox(params);
    calls[0]!.onConfirm();
    calls[1]!.onConfirm();
    await flush();
    expect(clear).toHaveBeenCalledTimes(1);
    expect(lock.current).toBe(true);
    // While the clear runs, a new tap opens no dialog.
    confirmMobileV2ClearDeadOutbox(params);
    expect(confirm).toHaveBeenCalledTimes(2);
    gate.finish?.();
    await flush();
    expect(lock.current).toBe(false);
  });

  test("the confirm step reads the Arabic catalog", () => {
    const { confirm, calls } = captureConfirm();
    confirmMobileV2ClearDeadOutbox({ copy: AR_STRINGS.outbox, confirm, clear: jest.fn(), lock: { current: false }, onRetained: jest.fn() });
    expect(calls[0]).toMatchObject({
      title: AR_STRINGS.outbox.clearDeadConfirmTitle,
      message: AR_STRINGS.outbox.clearDeadConfirm,
      cancelLabel: AR_STRINGS.outbox.clearDeadCancel,
      confirmLabel: AR_STRINGS.outbox.clearDeadConfirmCta,
    });
    for (const key of ["clearDead", "clearDeadConfirmTitle", "clearDeadConfirm", "clearDeadConfirmCta", "clearDeadCancel", "clearDeadRetained"] as const) {
      expect(AR_STRINGS.outbox[key]).toMatch(/[؀-ۿ]/);
      expect(AR_STRINGS.outbox[key]).not.toMatch(/[A-Za-z]/);
      expect(EN_STRINGS.outbox[key]).toMatch(/^[A-Z]/);
    }
  });
});
