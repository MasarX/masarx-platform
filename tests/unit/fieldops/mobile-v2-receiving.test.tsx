/** @jest-environment jsdom */
// A loader unloads and receives: every answer to a scan, missing parcels before
// finishing, undo, and scans kept while offline, sent once and refused honestly.
import * as React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { AccessibilityInfo } from "react-native";
import { createOutbox } from "@masarx/mobile-core";

import { AR_STRINGS, EN_STRINGS } from "../../../apps/fieldops/src/i18n";
import { createMemoryOutboxStore } from "../../../apps/fieldops/src/mobile-memory-store";
import { readReceivingRefusal, storableReceivingRefusal } from "../../../apps/fieldops/src/mobile-receiving-refusal";
import { projectMobileV2SyncQueueEntries } from "../../../apps/fieldops/src/mobile-v2-connectivity";
import { useMobileV2Receiving } from "../../../apps/fieldops/src/mobile-v2-receiving";
import { parseReceivingDetail, parseReceivingList } from "../../../apps/fieldops/src/mobile-v2-receiving-rpc";
import {
  drainMobileV2Outbox,
  MobileV2RpcProvider,
  refreshMobileV2QueriesAfterOutboxDrain,
  type MobileV2RpcContext,
} from "../../../apps/fieldops/src/mobile-v2-rpc-hooks";
import { MobileV2SyncQueueScreen } from "../../../apps/fieldops/src/mobile-v2-sync-queue-screen";
import { MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";

jest.mock("expo-camera", () => ({ CameraView: () => null, useCameraPermissions: () => [{ granted: false }, jest.fn(async () => ({ granted: false }))] }));
jest.mock("react-native", () => jest.requireActual("react-native-web"));
jest.mock(
  require.resolve("react", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops")] }),
  () => jest.requireActual("react"),
);
jest.mock("react-native-svg", () => {
  const Shape = () => null;
  return { __esModule: true, default: Shape, Circle: Shape, Defs: Shape, G: Shape, Path: Shape, Pattern: Shape, Rect: Shape, Text: Shape };
});
jest.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }) }));

const DEVICE = "00000000-0000-4000-8000-000000000001";
const DECISION = "00000000-0000-4000-8000-000000000002";
const RECEIVE = "receive_fieldops_piece_v1";
const FINISH = "finish_fieldops_receiving_v1";
const theme = MOBILE_V2_THEMES.hivis;

type Scan = { barcode: string; idempotency_key: string };
type Params = Record<string, unknown> & { p_scan?: Scan; p_scan_key?: string; p_missing?: number };
type Piece = { id: string; barcode: string; received: boolean; undo_key: string | null; key?: string };

const refusal = (code: string) => ({ data: null, error: { code: "P0001", message: code, details: code } });

/** The server's rules for one transfer: each parcel once, the same key answered again, finish checks the count. */
function makeServer() {
  const state = {
    offline: false,
    /** The write reaches the server but its answer is lost. */
    loseAnswer: false,
    stage: "open",
    pieces: ["PCL-1", "PCL-2", "PCL-3"].map((barcode, i): Piece => ({ id: `box-${i + 1}`, barcode, received: false, undo_key: null })),
    calls: [] as [string, Params][],
    accepted: 0,
  };
  const answer = (name: string, p: Params): { data: unknown; error: unknown } => {
    if (name === "resolve_fieldops_receiving_v1") {
      return { error: null, data: { hub: "Riyadh North", sources: [
        { type: "transfer", id: "tr-1", code: "TR-1042", origin: "Jeddah", ready: true, expected: 3, received: state.pieces.filter((x) => x.received).length },
        { type: "trip", id: "trip-1", code: "TRIP-9", origin: null, ready: false, expected: 2, received: 0 },
      ] } };
    }
    if (name === "resolve_fieldops_receiving_detail_v1") {
      return { error: null, data: { type: "transfer", id: "tr-1", code: "TR-1042", stage: state.stage, pieces: state.pieces.map((x) => ({
        id: x.id, barcode: x.barcode, tracking: x.barcode, box_number: 1, box_total: 1, cold_chain: false,
        received: x.received, received_at: x.received ? "2026-12-25T08:00:00Z" : null, undo_key: x.undo_key,
      })) } };
    }
    if (name === RECEIVE) {
      const scan = p.p_scan!;
      const piece = state.pieces.find((x) => x.barcode === scan.barcode);
      if (piece?.key === scan.idempotency_key) return { error: null, data: { state: "accepted", replayed: true, decision_log_id: DECISION } };
      if (state.stage !== "open") return refusal("receiving_closed");
      if (scan.barcode === "PCL-ELSEWHERE") return refusal("receiving_not_expected");
      if (scan.barcode === "PCL-OTHER-HUB") return { data: null, error: { code: "42501", message: "denied" } };
      if (piece === undefined) return refusal("receiving_unknown");
      if (piece.received) return refusal("receiving_already_received");
      Object.assign(piece, { received: true, undo_key: scan.idempotency_key, key: scan.idempotency_key });
      state.accepted += 1;
      return { error: null, data: { state: "accepted", decision_log_id: DECISION } };
    }
    if (name === "undo_fieldops_piece_receipt_v1") {
      const piece = state.pieces.find((x) => x.undo_key === p.p_scan_key)!;
      Object.assign(piece, { received: false, undo_key: null, key: undefined });
      return { error: null, data: { state: "undone", decision_log_id: DECISION } };
    }
    if (name === FINISH) {
      if (p.p_missing !== state.pieces.filter((x) => !x.received).length) return refusal("receiving_changed");
      state.stage = "closed";
      return { error: null, data: { state: "finished", decision_log_id: DECISION } };
    }
    return { data: null, error: null };
  };
  const rpc = async (name: string, params: Params = {}) => {
    state.calls.push([name, params]);
    if (state.offline) throw new TypeError("Network request failed");
    const result = answer(name, params);
    if (state.loseAnswer && name === RECEIVE) throw new TypeError("Network request failed");
    return result;
  };
  const sent = (name: string) => state.calls.filter(([called]) => called === name).map(([, p]) => p);
  return { state, sent, client: { rpc, schema: () => ({ rpc }) } };
}

function mount(server: ReturnType<typeof makeServer> | null, options: { locale?: string; deviceId?: string | null; shared?: ReturnType<typeof makePhone> } = {}) {
  const phone = options.shared ?? makePhone();
  const locale = options.locale ?? "en-SA";
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const notes: string[] = [];
  const supabase = server === null ? null : server.client as never;
  const ctx: MobileV2RpcContext = {
    supabase, activeRole: "loader",
    policyContext: { organization_id: "00000000-0000-4000-8000-00000000000a", user_id: "00000000-0000-4000-8000-00000000000b" },
    ...(server === null ? {} : { outbox: phone.outbox as never, lookupCache: phone.cache }),
  };
  let goOnline: (online: boolean) => void = () => undefined;
  function Harness(): React.ReactElement {
    const [tab, setTab] = React.useState("mobile-receiving");
    const [online, setOnline] = React.useState(server?.state.offline !== true);
    goOnline = setOnline;
    const receiving = useMobileV2Receiving({
      theme, locale, strings: locale.startsWith("ar") ? AR_STRINGS : EN_STRINGS, activeTabId: tab, setActiveTabId: setTab,
      deviceId: options.deviceId === undefined ? DEVICE : options.deviceId, online, notify: (message) => { notes.push(message); },
    });
    return (
      <>
        <h1>{receiving.screen?.title ?? tab}</h1>
        {receiving.screen?.body}
        {receiving.sheet}
      </>
    );
  }
  const view = render(
    <QueryClientProvider client={queryClient}><MobileV2RpcProvider value={ctx}><Harness /></MobileV2RpcProvider></QueryClientProvider>,
  );
  const drain = async () => act(async () => {
    server!.state.offline = false;
    server!.state.loseAnswer = false;
    goOnline(true);
    const result = await drainMobileV2Outbox({ supabase, outbox: phone.outbox as never, force: true });
    await refreshMobileV2QueriesAfterOutboxDrain({ queryClient, result, force: true });
  });
  const disconnect = () => act(async () => { server!.state.offline = true; goOnline(false); });
  return { view, notes, phone, drain, disconnect, close: () => { view.unmount(); queryClient.clear(); } };
}

/** What survives closing the app. */
function makePhone() {
  const saved = new Map<string, unknown>();
  return {
    outbox: createOutbox(createMemoryOutboxStore()),
    cache: {
      get: async (key: string) => saved.get(key) ?? null,
      set: async (key: string, value: unknown) => { saved.set(key, JSON.parse(JSON.stringify(value))); },
    },
  };
}

const press = async (name: string | RegExp) => { fireEvent.click(await screen.findByRole("button", { name })); };
const openTransfer = async () => {
  await press(/TR-1042/);
  await screen.findByRole("textbox", { name: "Parcel code" });
};
const type = async (code: string) => {
  const input = await screen.findByRole("textbox", { name: "Parcel code" });
  fireEvent.change(input, { target: { value: code } });
  fireEvent.keyDown(input, { key: "Enter" });
};
/** The finish sheet: the nearest box around its button that also holds its title. */
const finishSheet = async () => {
  let box: HTMLElement = await screen.findByRole("button", { name: "Finish with parcels missing" });
  while (!/Missing: \d/.test(box.textContent ?? "")) box = box.parentElement!;
  return within(box);
};
const finishButton = () => screen.findByRole("button", { name: "Finish receiving" });

beforeEach(() => {
  jest.spyOn(AccessibilityInfo, "isReduceMotionEnabled").mockResolvedValue(true);
  jest.spyOn(AccessibilityInfo, "addEventListener").mockReturnValue({ remove: () => undefined } as never);
});
afterEach(() => { cleanup(); jest.restoreAllMocks(); });

test("the list shows what is coming and a trip with an unchecked seal goes to the dock", async () => {
  const { close } = mount(makeServer());
  expect(await screen.findByText("0/3")).toBeTruthy();
  expect(screen.getByText("Transfer, From Jeddah")).toBeTruthy();
  expect(screen.getByText("Check the seal first")).toBeTruthy();
  await press(/TRIP-9/);
  await screen.findByRole("heading", { name: "mobile-inbound-dock" });
  close();
});

test("each scan gets its own answer and is recorded once against this phone", async () => {
  const server = makeServer();
  const { close } = mount(server);
  await openTransfer();
  await type("pcl-1");
  await screen.findByText("PCL-1 received");
  expect(screen.getByRole("button", { name: "Left 2" })).toBeTruthy();
  expect(server.sent(RECEIVE)[0]!.p_scan!).toEqual({
    source_type: "transfer", source_id: "tr-1", barcode: "PCL-1", device_id: DEVICE,
    idempotency_key: expect.stringMatching(/^[0-9a-f-]{36}$/), captured_at: expect.any(String), metadata: { source: "mobile" },
  });
  await type("PCL-1");
  await screen.findByText("PCL-1: Already scanned.");
  expect(server.sent(RECEIVE)).toHaveLength(1);
  await type("PCL-ELSEWHERE");
  await screen.findByText(/^PCL-ELSEWHERE: This parcel is not expected here/);
  await type("NO-SUCH");
  await screen.findByText(/^NO-SUCH: No parcel has this code/);
  await type("PCL-OTHER-HUB");
  await screen.findByText("You cannot receive this. It may be coming to another warehouse.");
  // The next good scan does not hide the last problem.
  await type("PCL-2");
  await screen.findByText("PCL-2 received");
  expect(screen.getByText("You cannot receive this. It may be coming to another warehouse.")).toBeTruthy();
  expect(server.state.accepted).toBe(2);
  close();
});

test("a parcel another loader scanned first is reported as already scanned", async () => {
  const server = makeServer();
  const { close } = mount(server);
  await openTransfer();
  Object.assign(server.state.pieces[0]!, { received: true });
  await type("PCL-1");
  await screen.findByText("PCL-1: Already scanned.");
  await screen.findByRole("button", { name: "Left 2" });
  await press("Scanned 1");
  expect(screen.queryByRole("button", { name: "Undo the scan of PCL-1" })).toBeNull();
  close();
});

test("a wrong scan can be undone and scanned again", async () => {
  const server = makeServer();
  const { close, notes } = mount(server);
  await openTransfer();
  await type("PCL-1");
  await screen.findByText("PCL-1 received");
  const key = server.sent(RECEIVE)[0]!.p_scan!.idempotency_key;
  await press("Scanned 1");
  await press("Undo the scan of PCL-1");
  await waitFor(() => expect(notes).toEqual(["The scan of PCL-1 was undone"]));
  expect(server.sent("undo_fieldops_piece_receipt_v1")).toEqual([{ p_scan_key: key, p_idempotency_key: expect.any(String) }]);
  await screen.findByRole("button", { name: "Left 3" });
  await type("PCL-1");
  await screen.findByText("PCL-1 received");
  expect(server.sent(RECEIVE)[1]!.p_scan!.idempotency_key).not.toBe(key);
  close();
});

test("finishing with parcels missing shows them and needs a reason", async () => {
  const server = makeServer();
  const { close, notes } = mount(server);
  await openTransfer();
  await type("PCL-1");
  await screen.findByText("PCL-1 received");
  await press("Finish receiving");
  const sheet = await finishSheet();
  expect(sheet.getByText("Missing: 2")).toBeTruthy();
  expect(sheet.getByText("PCL-2")).toBeTruthy();
  expect(sheet.getByText("PCL-3")).toBeTruthy();
  expect(sheet.queryByText("PCL-1")).toBeNull();
  const confirm = sheet.getByRole("button", { name: "Finish with parcels missing" });
  expect(confirm.getAttribute("aria-disabled")).toBe("true");
  fireEvent.click(confirm);
  expect(server.sent(FINISH)).toHaveLength(0);
  fireEvent.change(sheet.getByRole("textbox"), { target: { value: " Left at origin " } });
  fireEvent.click(confirm);
  await waitFor(() => expect(notes).toEqual(["TR-1042 received. Missing: 2"]));
  expect(server.sent(FINISH)).toEqual([{
    p_source_type: "transfer", p_source_id: "tr-1", p_missing: 2, p_reason: "Left at origin", p_device_id: DEVICE, p_idempotency_key: expect.any(String),
  }]);
  await screen.findByRole("heading", { name: "Unload and receive" });
  close();
});

test("finishing with everything here asks for nothing", async () => {
  const server = makeServer();
  server.state.pieces.forEach((p) => { p.received = true; });
  const { close, notes } = mount(server);
  await openTransfer();
  await screen.findByText("Every parcel is here.");
  await press("Finish receiving");
  await waitFor(() => expect(notes).toEqual(["TR-1042 received"]));
  expect(server.sent(FINISH)[0]).toMatchObject({ p_missing: 0, p_reason: null });
  close();
});

test("a list that changed under the loader is refused, and the missing parcels are shown again", async () => {
  const server = makeServer();
  const { close } = mount(server);
  await openTransfer();
  await press("Finish receiving");
  const sheet = await finishSheet();
  server.state.pieces[2]!.received = true;
  fireEvent.change(sheet.getByRole("textbox"), { target: { value: "Late" } });
  fireEvent.click(sheet.getByRole("button", { name: "Finish with parcels missing" }));
  await sheet.findByText(/The list changed while you were working/);
  await sheet.findByText("Missing: 2");
  expect(server.state.stage).toBe("open");
  close();
});

test("offline scans are kept on the phone, survive a restart and are sent once", async () => {
  const server = makeServer();
  const first = mount(server);
  await openTransfer();
  await first.disconnect();
  await type("PCL-1");
  await screen.findByText("PCL-1 is saved on this phone. It will be sent when you are online.");
  await type("PCL-1");
  await screen.findByText("PCL-1 is already scanned and waiting to be sent.");
  await type("PCL-9");
  await screen.findByText(/^PCL-9 is not on the saved list. Nothing was saved/);
  expect(await first.phone.outbox.list()).toHaveLength(1);
  expect(screen.getByText("0")).toBeTruthy();
  expect((await finishButton()).getAttribute("aria-disabled")).toBe("true");
  first.close();

  // The app starts again without a connection.
  const second = mount(server, { shared: first.phone });
  await screen.findByText("You are offline. This is the last saved list.");
  expect(await screen.findByText("To send 1")).toBeTruthy();
  await openTransfer();
  expect(await screen.findByText("Scans waiting to be sent: 1. You can finish after they are sent.")).toBeTruthy();
  await screen.findByRole("button", { name: "Left 2" });

  await second.drain();
  await waitFor(() => expect(screen.queryByText(/Scans waiting to be sent/)).toBeNull());
  await second.drain();
  expect(server.state.accepted).toBe(1);
  await waitFor(async () => expect((await finishButton()).getAttribute("aria-disabled")).toBeNull());
  second.close();
});

test("a scan whose answer was lost is sent again with the same key and counted once", async () => {
  const server = makeServer();
  const { close, drain } = mount(server);
  await openTransfer();
  server.state.loseAnswer = true;
  await type("PCL-1");
  await screen.findByText(/PCL-1 is saved on this phone/);
  await drain();
  const keys = server.sent(RECEIVE).map((p) => p.p_scan!.idempotency_key);
  expect(keys).toHaveLength(2);
  expect(new Set(keys).size).toBe(1);
  expect(server.state.accepted).toBe(1);
  await waitFor(() => expect(screen.queryByText(/Scans waiting to be sent/)).toBeNull());
  close();
});

test("a kept scan that is refused later stays visible with its reason", async () => {
  const server = makeServer();
  const { close, drain, disconnect, phone } = mount(server);
  await openTransfer();
  await disconnect();
  await type("PCL-1");
  await screen.findByText(/PCL-1 is saved on this phone/);
  server.state.pieces[0]!.received = true;
  await drain();
  await screen.findByText("Scans that were not accepted");
  expect(screen.getByText("Already scanned.")).toBeTruthy();
  const entries = await phone.outbox.list();
  expect(entries.map((e) => e.status)).toEqual(["dead"]);

  const queue = projectMobileV2SyncQueueEntries(entries as never);
  expect(queue[0]).toMatchObject({ kind: "receive.scan", stopId: "PCL-1", status: "failed", refusal: "receiving_already_received" });
  close();
  render(<MobileV2SyncQueueScreen theme={theme} locale="ar-SA" timeZone="UTC" queue={queue} connectivity="online" lastSyncMs={null} />);
  expect(screen.getByText("طرد مستلَم")).toBeTruthy();
  expect(screen.getByText("مُسح من قبل.")).toBeTruthy();
});

test("nothing is scanned before the phone is registered", async () => {
  const server = makeServer();
  const { close } = mount(server, { deviceId: null });
  await openTransfer();
  await type("PCL-1");
  await screen.findByText("This phone is still being set up. Try again in a moment.");
  expect(server.sent(RECEIVE)).toHaveLength(0);
  close();
});

test("a loader without this warehouse is refused, and no kept list is shown instead", async () => {
  const server = makeServer();
  const first = mount(server);
  await screen.findByText("0/3");
  first.close();
  const denied = { ...server, client: { rpc: async () => ({ data: null, error: { code: "42501", message: "denied" } }), schema: () => denied.client } } as typeof server;
  const { close } = mount(denied, { shared: first.phone });
  await screen.findByText("Only a loader working at this warehouse can do this.");
  expect(screen.queryByText("TR-1042")).toBeNull();
  close();
});

test("Arabic reads right to left with Arabic words and left-to-right codes", async () => {
  const server = makeServer();
  const { close, view } = mount(server, { locale: "ar-SA" });
  expect(getComputedStyle(await screen.findByText(/تحويل.*Jeddah/)).direction).toBe("rtl");
  await press(/TR-1042/);
  const input = await screen.findByRole("textbox", { name: "رمز الطرد" });
  fireEvent.change(input, { target: { value: "PCL-1" } });
  fireEvent.keyDown(input, { key: "Enter" });
  const answer = await screen.findByText(/تم استلام/);
  expect(getComputedStyle(answer).direction).toBe("rtl");
  await press("إنهاء الاستلام");
  await screen.findByText("لماذا هي ناقصة؟");
  // Codes and the hub's own name are the only Latin text.
  const words = (view.container.ownerDocument.body.textContent ?? "").replace(/TR-1042|PCL-\d|Jeddah/g, "");
  expect(words).not.toMatch(/[A-Za-z]{2,}/);
  close();
});

test("the showcase scans sample parcels without a server", async () => {
  const { close } = mount(null);
  await openTransfer();
  await press("Open the camera to scan");
  await screen.findByText("P-22842 received");
  await press("Finish receiving");
  expect((await finishSheet()).getByText("Missing: 3")).toBeTruthy();
  close();
});

test("an unreadable answer is an error, never a shorter list", () => {
  expect(() => parseReceivingList({ sources: [{ id: "x" }] })).toThrow(/malformed/);
  expect(() => parseReceivingDetail({ code: "T", stage: "open", pieces: [{ id: "x", barcode: "B" }] })).toThrow(/malformed/);
  expect(() => parseReceivingDetail({ code: "T", stage: "later", pieces: [] })).toThrow(/malformed/);
});

test("only known reasons are kept from a refused scan", () => {
  const stored = storableReceivingRefusal({ code: "P0001", message: "failed", details: "receiving_closed" }) as Error;
  expect(readReceivingRefusal(stored.stack)).toBe("receiving_closed");
  const other = new Error("receiving_closed_extra");
  expect(storableReceivingRefusal(other)).toBe(other);
  expect(readReceivingRefusal(null)).toBeNull();
});
