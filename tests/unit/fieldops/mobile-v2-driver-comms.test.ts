// Break, inbox and message-to-dispatch contracts for the FieldOps V2 shell.
import {
  parseMobileV2BreakState,
  parseMobileV2Inbox,
  parseMobileV2SupportTopics,
  selectMobileV2DispatchPhone,
  sendMobileV2SupportMessage,
} from "../../../apps/fieldops/src/mobile-v2-driver-comms";
import { normalizeMobileCommunicationPolicy } from "../../../apps/fieldops/src/mobile-shell-policy";
import type { MobileV2RpcContext } from "../../../apps/fieldops/src/mobile-v2-rpc-hooks";
import { resolveMobileV2ActiveTabOrDefault } from "../../../apps/fieldops/src/mobile-v2-tab-routing";

jest.mock("react-native", () => ({ AppState: { currentState: "active", addEventListener: () => ({ remove: () => undefined }) } }));

const SERVER_NOW = "2026-12-20T09:00:00.000Z";
const breakRow = {
  enabled: true,
  duration_options_min: [15, 30, 45],
  default_duration_min: 30,
  mandatory_after_min: 300,
  server_now: SERVER_NOW,
  due_at: "2026-12-20T11:00:00.000Z",
  break: null,
};

test("a break read corrects a phone clock that runs ten minutes fast", () => {
  const phoneNow = Date.parse(SERVER_NOW) + 600_000;
  const state = parseMobileV2BreakState(
    { ...breakRow, break: { started_at: "2026-12-20T08:50:00.000Z", duration_min: 15 } },
    phoneNow,
  );
  expect(phoneNow + state.clockOffsetMs).toBe(Date.parse(SERVER_NOW));
  expect(state.running).toEqual({ startedAtMs: Date.parse("2026-12-20T08:50:00.000Z"), durationMin: 15 });
});

test("a default length outside the policy options falls back to an allowed one", () => {
  expect(parseMobileV2BreakState({ ...breakRow, default_duration_min: 60 }, 0).defaultDurationMin).toBe(15);
});

test.each([
  ["no lengths", { ...breakRow, duration_options_min: [] }],
  ["no due time", { ...breakRow, due_at: null }],
  ["a break without a start", { ...breakRow, break: { duration_min: 15 } }],
  ["nothing", null],
])("a break read with %s is an error, not a guess", (_label, raw) => {
  expect(() => parseMobileV2BreakState(raw, 0)).toThrow("malformed payload");
});

test("the inbox keeps server read state and rejects a malformed read", () => {
  expect(parseMobileV2Inbox({
    unread_count: 1,
    items: [{ id: "m1", body: "On the way", sent_at: SERVER_NOW, is_read: false, topic_label_en: "Vehicle", topic_label_ar: "المركبة" }],
  })).toEqual({
    unreadCount: 1,
    items: [{ id: "m1", body: "On the way", atMs: Date.parse(SERVER_NOW), read: false, topicLabelEn: "Vehicle", topicLabelAr: "المركبة" }],
  });
  expect(() => parseMobileV2Inbox({ items: [{}], unread_count: 0 })).toThrow("malformed payload");
});

test("support topics come from policy, with a safe icon", () => {
  expect(parseMobileV2SupportTopics({ topics: [
    { key: "cash", label_en: "Cash", label_ar: "النقد", icon: "cash" },
    { key: "x", label_en: "X", label_ar: "س", icon: "not-an-icon" },
    { key: "broken" },
  ] })).toEqual([
    { id: "cash", labelEn: "Cash", labelAr: "النقد", icon: "cash" },
    { id: "x", labelEn: "X", labelAr: "س", icon: "message" },
  ]);
  expect(() => parseMobileV2SupportTopics({ topics: [] })).toThrow();
});

test.each([
  ["a dispatcher with a phone", [{ role: "dispatcher", phone_number: "+966500000000" }], "+966500000000"],
  ["a dispatcher without a phone", [{ role: "dispatcher" }], null],
  ["a dispatcher who takes no calls", [{ role: "dispatcher", phone: "+966500000000", allowed_channels: ["whatsapp"] }], null],
  ["another role", [{ role: "customer", phone: "+966500000000" }], null],
])("call dispatch with %s", (_label, contacts, expected) => {
  expect(selectMobileV2DispatchPhone(
    normalizeMobileCommunicationPolicy({ support_contacts: contacts }).supportContacts,
  )).toBe(expected);
});

describe("sending a message to dispatch", () => {
  const input = { topicId: "vehicle", message: "  Flat tyre  " };
  const context = (rpc: jest.Mock, enqueue?: jest.Mock): MobileV2RpcContext => ({
    supabase: { schema: () => ({ rpc }) },
    activeRole: "driver",
    ...(enqueue === undefined ? {} : { outbox: { enqueue } }),
  }) as unknown as MobileV2RpcContext;
  const networkError = { data: null, error: { message: "Failed to fetch" } };

  test("reports sent only after the server logged it", async () => {
    const rpc = jest.fn().mockResolvedValue({ data: { ok: true, state: "sent", decision_log_id: "d1" }, error: null });
    await expect(sendMobileV2SupportMessage(context(rpc), input)).resolves.toBe("sent");
    expect(rpc.mock.calls[0]).toEqual([
      "submit_fieldops_support_message_v1",
      { p_topic: "vehicle", p_message: "Flat tyre", p_idempotency_key: expect.any(String) },
    ]);
  });

  test("reports queued once the phone stored it, with the same key", async () => {
    const rpc = jest.fn().mockResolvedValue(networkError);
    const enqueue = jest.fn().mockResolvedValue(undefined);
    await expect(sendMobileV2SupportMessage(context(rpc, enqueue), input)).resolves.toBe("queued");
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledWith({ rpc: "submit_fieldops_support_message_v1", args: rpc.mock.calls[0]![1] });
  });

  test("queues on PT401 ended session and reuses the first idempotency key on repeat", async () => {
    const pt401 = { data: null, error: { code: "PT401", message: "Auth session revoked" }, status: 401 };
    const rpc = jest.fn().mockResolvedValue(pt401);
    const queued: Array<{ rpc: string; args: Record<string, unknown> }> = [];
    const outbox = {
      enqueue: jest.fn(async (entry: { rpc: string; args: Record<string, unknown> }) => {
        queued.push(entry);
      }),
      list: jest.fn(async () =>
        queued.map((entry, idx) => ({
          id: `msg-${idx}`,
          rpc: entry.rpc,
          args: entry.args,
          status: "queued" as const,
          created_at: "2026-12-20T09:00:00.000Z",
        })),
      ),
    };
    const ctx = { ...context(rpc), outbox } as MobileV2RpcContext;

    await expect(sendMobileV2SupportMessage(ctx, input)).resolves.toBe("queued");
    await expect(sendMobileV2SupportMessage(ctx, input)).resolves.toBe("queued");
    expect(outbox.enqueue).toHaveBeenCalledTimes(1);
    expect(queued).toHaveLength(1);
    expect(rpc.mock.calls[1]![1]).toEqual(rpc.mock.calls[0]![1]);
  });

  test("fails when the phone could not store it, or the server refused it", async () => {
    const full = jest.fn().mockRejectedValue(new Error("disk full"));
    await expect(sendMobileV2SupportMessage(context(jest.fn().mockResolvedValue(networkError), full), input))
      .rejects.toThrow("disk full");
    const enqueue = jest.fn();
    const refused = jest.fn().mockResolvedValue({ data: null, error: { message: "denied", code: "42501" } });
    await expect(sendMobileV2SupportMessage(context(refused, enqueue), input)).rejects.toThrow();
    expect(enqueue).not.toHaveBeenCalled();
  });
});

test("the inbox stays open for a user who has More, and not for one who has neither root", () => {
  expect(resolveMobileV2ActiveTabOrDefault("mobile-inbox", [{ id: "mobile-more" }])).toBe("mobile-inbox");
  expect(resolveMobileV2ActiveTabOrDefault("mobile-inbox", [{ id: "mobile-tasks" }])).toBe("mobile-tasks");
});
