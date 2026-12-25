// A driver takes a break, reads a reply and writes to dispatch from the shell.
import React from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AppState } from "react-native";
import { AR_STRINGS, EN_STRINGS } from "../../apps/fieldops/src/i18n";
import { useMobileV2DriverComms } from "../../apps/fieldops/src/mobile-v2-driver-comms-panel";
import { MobileV2RpcProvider, type MobileV2RpcContext } from "../../apps/fieldops/src/mobile-v2-rpc-hooks";
import { MOBILE_V2_THEMES } from "../../apps/fieldops/src/mobile-v2-themes";

jest.mock("react-native", () => jest.requireActual("react-native-web"), { virtual: true });
jest.mock("react-native-svg", () => {
  const Stub = () => null;
  return { __esModule: true, default: Stub, Path: Stub, Circle: Stub, Rect: Stub };
}, { virtual: true });

type Reply = { data: unknown; error: { message: string; code?: string } | null };
const SHIFT = "00000000-0000-4000-8000-00000000c001";
const iso = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();
const breakRow = (running: { started_at: string; duration_min: number } | null, overrides = {}) => ({
  enabled: true, duration_options_min: [15, 30, 45], default_duration_min: 30, mandatory_after_min: 300,
  server_now: iso(0), due_at: iso(3_600_000), break: running, ...overrides,
});
const inboxRow = (read: boolean) => ({
  unread_count: read ? 0 : 1,
  items: [{ id: "m1", body: "A van is on the way", sent_at: iso(-60_000), is_read: read, topic_label_en: "Vehicle problem", topic_label_ar: "مشكلة في المركبة" }],
});
const topics = { topics: [{ key: "vehicle", label_en: "Vehicle problem", label_ar: "مشكلة في المركبة", icon: "truck", priority: "high" }] };

let server: Record<string, (args: Record<string, unknown>) => Reply>;
const calls: Array<[string, Record<string, unknown>]> = [];
const enqueue = jest.fn(async () => undefined);
const toast = jest.fn();
const call = jest.fn();
const ok = (data: unknown): Reply => ({ data, error: null });

function Shell(props: { readonly online: boolean; readonly opsSessionId: string | null; readonly locale: string }) {
  const comms = useMobileV2DriverComms({
    theme: MOBILE_V2_THEMES.light, locale: props.locale, timeZone: "Asia/Riyadh", online: props.online,
    opsSessionId: props.opsSessionId, onOpenInbox: () => undefined, onCallPhone: call, onToast: toast,
  });
  return <>{comms.breakEntry}{comms.inboxBell}{comms.inbox === null ? null : comms.inboxScreen}{comms.sheets}</>;
}

function renderShell({ online = true, opsSessionId = SHIFT as string | null, locale = "en-SA" } = {}) {
  const rpc = async (name: string, args: Record<string, unknown>) => {
    calls.push([name, args]);
    return server[name]?.(args) ?? { data: null, error: { message: `no ${name}`, code: "PGRST202" } };
  };
  const value = {
    supabase: { schema: () => ({ rpc }) }, activeRole: "driver", outbox: { enqueue },
  } as unknown as MobileV2RpcContext;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree = (next: { online: boolean }) => (
    <QueryClientProvider client={client}>
      <MobileV2RpcProvider value={value}>
        <Shell online={next.online} opsSessionId={opsSessionId} locale={locale} />
      </MobileV2RpcProvider>
    </QueryClientProvider>
  );
  const view = render(tree({ online }));
  return { setOnline: (next: boolean) => view.rerender(tree({ online: next })) };
}

beforeEach(() => {
  calls.length = 0;
  jest.clearAllMocks();
  server = {
    read_fieldops_break_v1: () => ok(breakRow(null)),
    start_fieldops_break_v1: (args) => ok(breakRow({ started_at: iso(0), duration_min: args.p_minutes as number })),
    end_fieldops_break_v1: () => ok(breakRow(null)),
    read_fieldops_inbox_v1: () => ok(inboxRow(false)),
    mark_fieldops_inbox_read_v1: () => ok(inboxRow(true)),
    resolve_mobile_support_policy_v1: () => ok([{ value: topics }]),
    resolve_communication_policy: () => ok([{ value: {} }]),
    submit_fieldops_support_message_v1: () => ok({ ok: true, state: "sent", decision_log_id: "d1" }),
  };
});

const b = EN_STRINGS.breakSheet;
const s = EN_STRINGS.supportSheet;

test("starts the picked length on the server, shows the timer, then ends it", async () => {
  renderShell();
  await screen.findByText(/^Due at/);
  fireEvent.click(screen.getByTestId("mobile-v2-break-entry"));
  fireEvent.click(screen.getByRole("button", { name: "15 minute break" }));
  fireEvent.click(screen.getByRole("button", { name: "Start 15 minute break" }));
  expect((await screen.findByTestId("mobile-v2-break-clock")).textContent).toMatch(/^1[45]:\d\d$/);
  expect(calls).toContainEqual(["start_fieldops_break_v1", { p_ops_session_id: SHIFT, p_minutes: 15 }]);
  expect(screen.getByTestId("mobile-v2-break-entry").textContent).toMatch(/On a break|Break in progress/);
  fireEvent.click(screen.getByRole("button", { name: b.endBreakCta }));
  await waitFor(() => expect(screen.queryByTestId("mobile-v2-break-clock")).toBeNull());
  expect(calls).toContainEqual(["end_fieldops_break_v1", { p_ops_session_id: SHIFT }]);
});

test("a reopened app shows the break the server holds, past its end", async () => {
  server.read_fieldops_break_v1 = () => ok(breakRow({ started_at: iso(-17 * 60_000), duration_min: 15 }));
  renderShell();
  expect(await screen.findByText(/^[12]:\d\d over$/)).toBeInTheDocument();
});

test("offline says a break needs a connection, keeps the timer and never queues", async () => {
  server.read_fieldops_break_v1 = () => ok(breakRow({ started_at: iso(0), duration_min: 30 }));
  const shell = renderShell();
  await screen.findByText(/left$/);
  shell.setOnline(false);
  fireEvent.click(screen.getByTestId("mobile-v2-break-entry"));
  expect(screen.getByText(b.needsConnection)).toBeInTheDocument();
  expect(screen.getByTestId("mobile-v2-break-clock")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: b.endBreakCta }));
  expect(calls.some(([name]) => name === "end_fieldops_break_v1")).toBe(false);
  expect(enqueue).not.toHaveBeenCalled();
});

test("a refused start says so and shows no timer", async () => {
  server.start_fieldops_break_v1 = () => ({ data: null, error: { message: "x", code: "P0002" } });
  renderShell();
  await screen.findByText(/^Due at/);
  fireEvent.click(screen.getByTestId("mobile-v2-break-entry"));
  fireEvent.click(screen.getByRole("button", { name: "Start 30 minute break" }));
  expect(await screen.findByText(b.profileMissing)).toBeInTheDocument();
  expect(screen.queryByTestId("mobile-v2-break-clock")).toBeNull();
});

test.each([
  ["no shift is open", { opsSessionId: null }, {}],
  ["the tenant turned breaks off", {}, { enabled: false }],
])("offers no break when %s", async (_label, options, overrides) => {
  server.read_fieldops_break_v1 = () => ok(breakRow(null, overrides));
  renderShell(options);
  await screen.findByText("A van is on the way");
  await waitFor(() => expect(screen.queryByTestId("mobile-v2-break-entry")).toBeNull());
});

test("shows the unread count and marks a reply read on the server", async () => {
  renderShell();
  await screen.findByRole("button", { name: "Open inbox, 1 new" });
  fireEvent.click(screen.getByRole("button", { name: /^Vehicle problem, unread/ }));
  await screen.findByRole("button", { name: EN_STRINGS.inboxScreen.openA11y });
  expect(calls).toContainEqual(["mark_fieldops_inbox_read_v1", { p_message_ids: ["m1"] }]);
});

test("hides the inbox and messages from a user the server refuses", async () => {
  server.read_fieldops_inbox_v1 = () => ({ data: null, error: { message: "denied", code: "42501" } });
  renderShell();
  await waitFor(() => expect(screen.queryByTestId("mobile-v2-inbox-bell")).toBeNull());
  expect(screen.queryByText(s.title)).toBeNull();
});

async function writeMessage() {
  fireEvent.click(await screen.findByRole("button", { name: s.title }));
  fireEvent.click(await screen.findByRole("button", { name: "Topic: Vehicle problem" }));
  fireEvent.change(screen.getByLabelText(s.describeIssueHeading), { target: { value: "Flat tyre" } });
  fireEvent.click(screen.getByRole("button", { name: s.sendToDispatchCta }));
}

test("sends a message to dispatch", async () => {
  renderShell();
  await writeMessage();
  await waitFor(() => expect(toast).toHaveBeenCalledWith(s.sentToast, "success"));
  expect(enqueue).not.toHaveBeenCalled();
});

test("offline keeps the message on the phone and says it is not sent yet", async () => {
  server.submit_fieldops_support_message_v1 = () => ({ data: null, error: { message: "Failed to fetch" } });
  const shell = renderShell();
  await screen.findByText("A van is on the way");
  shell.setOnline(false);
  await writeMessage();
  await waitFor(() => expect(toast).toHaveBeenCalledWith(s.queuedToast, "info"));
  expect(enqueue).toHaveBeenCalledTimes(1);
});

test("a refused message stays in the sheet with an error", async () => {
  server.submit_fieldops_support_message_v1 = () => ({ data: null, error: { message: "x", code: "22023" } });
  renderShell();
  await writeMessage();
  expect(await screen.findByText(s.sendFailed)).toBeInTheDocument();
  expect(screen.getByLabelText(s.describeIssueHeading)).toHaveValue("Flat tyre");
  expect(toast).not.toHaveBeenCalled();
});

test("offers a call only with a configured dispatch number", async () => {
  server.resolve_communication_policy = () =>
    ok([{ value: { support_contacts: [{ role: "dispatcher", phone_number: "+966500000000" }] } }]);
  renderShell();
  fireEvent.click(await screen.findByRole("button", { name: s.title }));
  fireEvent.click(await screen.findByRole("button", { name: s.callCta }));
  expect(call).toHaveBeenCalledWith("+966500000000");
});

test("reads in Arabic", async () => {
  renderShell({ locale: "ar-SA" });
  await screen.findByText("مشكلة في المركبة");
  await act(async () => { fireEvent.click(screen.getByTestId("mobile-v2-break-entry")); });
  expect(screen.getAllByText(AR_STRINGS.breakSheet.idleTitle).length).toBeGreaterThan(0);
  expect(screen.getByText(AR_STRINGS.breakSheet.dispatchSeesInfo)).toBeInTheDocument();
});

test("a pocketed phone stops polling the inbox and reads again when it comes back", async () => {
  const listeners = new Set<(state: string) => void>();
  jest.spyOn(AppState, "addEventListener").mockImplementation(((_type: string, listener: (state: string) => void) => {
    listeners.add(listener);
    return { remove: () => listeners.delete(listener) };
  }) as unknown as typeof AppState.addEventListener);
  const setAppState = (state: string) => act(async () => { listeners.forEach((listener) => listener(state)); });
  const reads = () => calls.filter(([name]) => name === "read_fieldops_inbox_v1").length;
  jest.useFakeTimers();
  try {
    renderShell();
    await act(async () => { await jest.advanceTimersByTimeAsync(61_000); });
    expect(reads()).toBe(2);
    await setAppState("background");
    await act(async () => { await jest.advanceTimersByTimeAsync(600_000); });
    expect(reads()).toBe(2);
    await setAppState("active");
    await act(async () => { await jest.advanceTimersByTimeAsync(0); });
    expect(reads()).toBe(3);
  } finally {
    jest.useRealTimers();
    jest.restoreAllMocks();
  }
});
