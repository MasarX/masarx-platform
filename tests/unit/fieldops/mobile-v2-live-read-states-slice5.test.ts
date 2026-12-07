// #600 slice 5: the stop and proof tabs, the pre-shift cadence and the
// rider Today currency show loading, error or empty in live mode, never
// fixture data. The showcase (no Supabase client) still renders the
// fixtures.

import * as React from "react";
import type { SupabaseClient } from "@supabase/supabase-js";

import {
  MOBILE_V2_EMPTY_RIDER_TODAY,
  MOBILE_V2_NO_ACTIVE_STOP,
  fieldopsStopDetailQuery,
  isMobileV2ListLoading,
  parseMobileV2StopDetailEnvelope,
  readFieldopsRiderTodayPayload,
  resolveMobileV2StopDetailForRender,
} from "../../../apps/fieldops/src/mobile-v2-rpc-hooks";
import { MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";
import { EN_STRINGS } from "../../../apps/fieldops/src/i18n/strings-en";
import { AR_STRINGS } from "../../../apps/fieldops/src/i18n/strings-ar";
import {
  MOBILE_V2_PREVIEW_PRE_SHIFT,
  MOBILE_V2_PREVIEW_RIDER_TODAY,
  MOBILE_V2_PREVIEW_STOP,
} from "../../../apps/fieldops/src/fixtures";

const THEME = MOBILE_V2_THEMES.hivis;
const LIVE = EN_STRINGS.liveReads;
const STOP_ID = "00000000-0000-4000-8000-000000000005";
const MALFORMED = "mobile_v2_rpc:resolve_fieldops_stop_detail_v1 malformed payload";

interface RpcCall {
  readonly name: string;
  readonly params: Record<string, unknown>;
}

function fakeClient(result: { readonly data: unknown; readonly error: { readonly message: string } | null }) {
  const calls: RpcCall[] = [];
  const client = {
    rpc: async (name: string, params: Record<string, unknown>) => {
      calls.push({ name, params });
      return result;
    },
  };
  return { client: client as unknown as SupabaseClient, calls };
}

// Synthetic payload with every required key the resolver always sends.
function livePayload(): Record<string, unknown> {
  return {
    id: STOP_ID,
    seq: 2,
    customerInitials: "TR",
    customerName: "Test Recipient 5",
    trackingCode: "TEST-0005",
    stopType: "delivery",
    hazards: [],
    etaMinutes: 4,
    distanceKm: 1.5,
    window: "14:00 - 15:00",
    addressLines: ["Test Address 5", "Test City"],
    parcels: [],
    proofChecklist: [],
    timeline: [],
  };
}

const REQUIRED_KEYS = [
  "id",
  "seq",
  "customerInitials",
  "customerName",
  "trackingCode",
  "stopType",
  "hazards",
  "addressLines",
  "parcels",
  "proofChecklist",
  "timeline",
  "etaMinutes",
  "distanceKm",
  "window",
] as const;

function liveCtx(supabase: SupabaseClient | null) {
  return { supabase, activeRole: "driver" as const, policyContext: {} };
}

function createReactNativeMock() {
  const ReactRuntime = require("react") as typeof React;
  const native = (name: string) =>
    function MockNativeComponent(props: { readonly children?: React.ReactNode }) {
      return ReactRuntime.createElement(name, props, props.children);
    };

  return {
    ActivityIndicator: native("ActivityIndicator"),
    Animated: { View: native("AnimatedView"), Value: class {}, timing: () => ({ start: () => undefined }) },
    BackHandler: { addEventListener: () => ({ remove: () => undefined }) },
    Easing: { out: () => 0, cubic: 0 },
    Platform: { OS: "ios", select: (options: { readonly ios?: unknown; readonly default?: unknown }) => options.ios ?? options.default },
    Pressable: native("Pressable"),
    ScrollView: native("ScrollView"),
    StyleSheet: {
      create: <T>(styles: T): T => styles,
      hairlineWidth: 1,
    },
    Text: native("Text"),
    TextInput: native("TextInput"),
    View: native("View"),
  };
}

function createReactNativeSvgMock() {
  const ReactRuntime = require("react") as typeof React;
  const svg = (name: string) =>
    function MockSvgComponent(props: { readonly children?: React.ReactNode }) {
      return ReactRuntime.createElement(name, props, props.children);
    };

  return {
    __esModule: true,
    default: svg("Svg"),
    Circle: svg("Circle"),
    Defs: svg("Defs"),
    G: svg("G"),
    Path: svg("Path"),
    Pattern: svg("Pattern"),
    Rect: svg("Rect"),
    Text: svg("SvgText"),
  };
}

function mockNativeModules(): void {
  jest.doMock("react-native", createReactNativeMock);
  jest.doMock("../../../apps/fieldops/node_modules/react-native", createReactNativeMock, { virtual: true });
  jest.doMock("react-native-svg", createReactNativeSvgMock);
  try {
    jest.doMock(
      require.resolve("../../../apps/fieldops/node_modules/react-native"),
      createReactNativeMock,
    );
  } catch {
    // Clean installs may not have an app-local package; the module-name mock covers that path.
  }
}

interface ShallowElement {
  readonly type: unknown;
  readonly props: { readonly children?: React.ReactNode } & Record<string, unknown>;
}

function isElement(node: unknown): node is ShallowElement {
  return node !== null && typeof node === "object" && "props" in node && "type" in node;
}

function collectElements(node: React.ReactNode): ShallowElement[] {
  if (Array.isArray(node)) return node.flatMap(collectElements);
  if (!isElement(node)) return [];
  return [node, ...collectElements(node.props.children)];
}

function collectText(node: React.ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(collectText).join("");
  if (isElement(node)) return `${collectText(node.props.children)}|`;
  return "";
}

function elementsNamed(tree: React.ReactNode, name: string): ShallowElement[] {
  return collectElements(tree).filter((el) => typeof el.type === "function" && el.type.name === name);
}

describe("FieldOps stop detail parse contract (#600 slice 5)", () => {
  test("a full live payload parses with its own values and no fixture value", () => {
    const stop = parseMobileV2StopDetailEnvelope(livePayload());
    expect(stop).toMatchObject({
      id: STOP_ID,
      seq: 2,
      customerName: "Test Recipient 5",
      trackingCode: "TEST-0005",
      window: "14:00 - 15:00",
    });
    expect(stop.customerName).not.toBe(MOBILE_V2_PREVIEW_STOP.customerName);
  });

  test("preserves unrecorded currency in COD and collection readback", () => {
    const stop = parseMobileV2StopDetailEnvelope({
      ...livePayload(),
      cod: { amount: 42.5, currency: null },
      paymentCollection: { expectedAmount: 42.5, collectedAmount: 42.5 },
    });

    expect(stop.cod).toEqual({ amount: 42.5, currency: null });
    expect(stop.paymentCollection).toMatchObject({ collectedAmount: 42.5, currency: null });
  });

  test.each(REQUIRED_KEYS)("a payload missing the required key %s is malformed", (key) => {
    const raw = livePayload();
    delete raw[key];
    expect(() => parseMobileV2StopDetailEnvelope(raw)).toThrow(MALFORMED);
  });

  test.each(REQUIRED_KEYS)("a payload with a wrong-typed required key %s is malformed", (key) => {
    expect(() => parseMobileV2StopDetailEnvelope({ ...livePayload(), [key]: { wrong: true } })).toThrow(MALFORMED);
  });

  test.each([["null", null], ["a string", "bad"], ["a list", []]])("a %s payload is malformed", (_label, raw) => {
    expect(() => parseMobileV2StopDetailEnvelope(raw)).toThrow(MALFORMED);
  });

  test("an empty id or stop type is malformed; an empty window is valid", () => {
    expect(() => parseMobileV2StopDetailEnvelope({ ...livePayload(), id: "" })).toThrow(MALFORMED);
    expect(() => parseMobileV2StopDetailEnvelope({ ...livePayload(), stopType: "" })).toThrow(MALFORMED);
    expect(parseMobileV2StopDetailEnvelope({ ...livePayload(), window: "" }).window).toBe("");
  });

  test("a stop kind without its own layout renders as a delivery", () => {
    expect(parseMobileV2StopDetailEnvelope({ ...livePayload(), stopType: "swap" }).stopType).toBe("delivery");
    expect(parseMobileV2StopDetailEnvelope({ ...livePayload(), stopType: "pickup" }).stopType).toBe("pickup");
  });

  test("absent optional fields stay empty", () => {
    const stop = parseMobileV2StopDetailEnvelope(livePayload());
    expect(stop.customerPhone).toBeUndefined();
    expect(stop.addressNote).toBeUndefined();
    expect(stop.parcelsTotalLabel).toBeUndefined();
    expect(stop.stopCount).toBeUndefined();
    expect(stop.cod).toBeUndefined();
    expect(stop.paymentCollection).toBeUndefined();
  });

  test("preserves positive stopCount from resolve_fieldops_stop_detail_v1 and ignores non-positive values (#2065)", () => {
    expect(parseMobileV2StopDetailEnvelope({ ...livePayload(), stopCount: 4 }).stopCount).toBe(4);
    expect(parseMobileV2StopDetailEnvelope({ ...livePayload(), stopCount: 0 }).stopCount).toBeUndefined();
    expect(parseMobileV2StopDetailEnvelope({ ...livePayload(), stopCount: -2 }).stopCount).toBeUndefined();
  });

  test("live render before data is an empty stop with no fixture value; showcase is the fixture", () => {
    const live = resolveMobileV2StopDetailForRender({
      data: undefined,
      fallback: MOBILE_V2_PREVIEW_STOP,
      stopId: STOP_ID,
      allowPreviewFallback: false,
    });
    expect(live).toMatchObject({ id: STOP_ID, customerName: "", trackingCode: "", window: "", addressLines: [] });
    expect(live.customerPhone).toBeUndefined();
    expect(
      resolveMobileV2StopDetailForRender({
        data: undefined,
        fallback: MOBILE_V2_PREVIEW_STOP,
        stopId: null,
        allowPreviewFallback: true,
      }),
    ).toBe(MOBILE_V2_PREVIEW_STOP);
  });
});

describe("FieldOps stop detail read through fieldopsSurfaceQuery (#600 slice 5)", () => {
  test("live loading: no fixture seeds the read, so the tab shows the loading state", () => {
    const { client } = fakeClient({ data: livePayload(), error: null });
    const query = fieldopsStopDetailQuery(liveCtx(client), STOP_ID, MOBILE_V2_PREVIEW_STOP);
    expect(query.initialData).toBeUndefined();
    expect(query.enabled).toBe(true);
    expect(isMobileV2ListLoading({ isLoading: true, data: query.initialData })).toBe(true);
  });

  test("live valid payload: the real RPC result is parsed for the selected stop", async () => {
    const { client, calls } = fakeClient({ data: livePayload(), error: null });
    const query = fieldopsStopDetailQuery(liveCtx(client), STOP_ID, MOBILE_V2_PREVIEW_STOP);
    await expect(query.queryFn()).resolves.toMatchObject({ id: STOP_ID, customerName: "Test Recipient 5" });
    expect(calls).toEqual([
      { name: "resolve_fieldops_stop_detail_v1", params: { p_stop_id: STOP_ID, p_active_role: "driver", p_context: {} } },
    ]);
  });

  test("live failed read rejects, so the tab shows the error with a retry", async () => {
    const { client } = fakeClient({ data: null, error: { message: "permission denied" } });
    const query = fieldopsStopDetailQuery(liveCtx(client), STOP_ID, MOBILE_V2_PREVIEW_STOP);
    await expect(query.queryFn()).rejects.toThrow(/resolve_fieldops_stop_detail_v1/);
  });

  test("live malformed payload rejects as malformed, never the fixture", async () => {
    const { client } = fakeClient({ data: { id: STOP_ID }, error: null });
    const query = fieldopsStopDetailQuery(liveCtx(client), STOP_ID, MOBILE_V2_PREVIEW_STOP);
    await expect(query.queryFn()).rejects.toThrow(MALFORMED);
  });

  test("live with no persisted stop selected keeps the read idle and never calls the RPC", async () => {
    const { client, calls } = fakeClient({ data: livePayload(), error: null });
    const query = fieldopsStopDetailQuery(liveCtx(client), "", MOBILE_V2_PREVIEW_STOP);
    expect(query.enabled).toBe(false);
    expect(query.initialData).toBeUndefined();
    await expect(query.queryFn()).rejects.toThrow(MOBILE_V2_NO_ACTIVE_STOP);
    expect(calls).toEqual([]);
  });

  test("showcase: the read returns the fixture stop without an RPC", async () => {
    const query = fieldopsStopDetailQuery(liveCtx(null), MOBILE_V2_PREVIEW_STOP.id, MOBILE_V2_PREVIEW_STOP);
    expect(query.enabled).toBe(true);
    expect(query.initialData).toBe(MOBILE_V2_PREVIEW_STOP);
    await expect(query.queryFn()).resolves.toBe(MOBILE_V2_PREVIEW_STOP);
  });
});

describe("FieldOps rider Today currency (#600 slice 5)", () => {
  test("the live empty state holds no fixture value; its currency is the app default SAR", () => {
    expect(MOBILE_V2_EMPTY_RIDER_TODAY).toEqual({
      greetingName: "",
      employeeId: "",
      online: false,
      earningsToday: 0,
      tripsCompleted: 0,
      rating: 0,
      shiftDuration: "",
      currency: "SAR",
      active: null,
      upcoming: [],
    });
  });

  test("a live payload without a currency gets the app default, never fixture values", () => {
    const today = readFieldopsRiderTodayPayload({}, MOBILE_V2_EMPTY_RIDER_TODAY);
    expect(today.currency).toBe("SAR");
    expect(today.greetingName).toBe("");
    expect(today.greetingName).not.toBe(MOBILE_V2_PREVIEW_RIDER_TODAY.greetingName);
    expect(today.active).toBeNull();
    expect(today.upcoming).toEqual([]);
  });

  test("a live currency passes through", () => {
    expect(readFieldopsRiderTodayPayload({ currency: "AED" }, MOBILE_V2_EMPTY_RIDER_TODAY).currency).toBe("AED");
  });

  test("a non-object rider payload is malformed", () => {
    expect(() => readFieldopsRiderTodayPayload("bad", MOBILE_V2_EMPTY_RIDER_TODAY)).toThrow(/malformed payload/);
  });
});

describe("FieldOps slice 5 strings (#600)", () => {
  test("new strings exist in English and Arabic", () => {
    for (const key of ["stopLoadFailed", "stopNotSelected", "stopNotSelectedHint", "openRoute"] as const) {
      expect(EN_STRINGS.liveReads[key].length).toBeGreaterThan(0);
      expect(AR_STRINGS.liveReads[key].length).toBeGreaterThan(0);
      expect(AR_STRINGS.liveReads[key]).not.toBe(EN_STRINGS.liveReads[key]);
    }
  });
});

describe("FieldOps slice 5 state renders (#600)", () => {
  beforeEach(() => {
    jest.resetModules();
    mockNativeModules();
  });

  function renderStopState(rpc: { isLoading: boolean; isError: boolean; data: unknown }, onOpenRoute = jest.fn()) {
    const { MobileV2StopDetailStateView } =
      require("../../../apps/fieldops/src/mobile-v2-stop-detail-state-view") as typeof import("../../../apps/fieldops/src/mobile-v2-stop-detail-state-view");
    const refetch = jest.fn(async () => undefined);
    const wrapper = MobileV2StopDetailStateView({
      theme: THEME,
      locale: "en",
      rpc: { ...rpc, refetch },
      strings: LIVE,
      errorMessage: LIVE.stopLoadFailed,
      onOpenRoute,
      children: MOBILE_V2_PREVIEW_STOP.customerName,
    });
    // Render the inner list state view one level down.
    const inner = wrapper.type as (props: unknown) => React.ReactNode;
    const tree = inner(wrapper.props);
    return { tree, text: collectText(tree), refetch, onOpenRoute };
  }

  test("stop detail loading shows the loading state, not the fixture stop", () => {
    const { tree, text } = renderStopState({ isLoading: true, isError: false, data: undefined });
    expect(text).toContain("Loading…");
    expect(text).not.toContain(MOBILE_V2_PREVIEW_STOP.customerName);
    expect(elementsNamed(tree, "FxButton")).toHaveLength(0);
  });

  test("stop detail error shows the error with a retry that refetches, not the fixture stop", () => {
    const { tree, text, refetch } = renderStopState({ isLoading: false, isError: true, data: undefined });
    expect(text).toContain(LIVE.stopLoadFailed);
    expect(text).not.toContain(MOBILE_V2_PREVIEW_STOP.customerName);
    const retry = elementsNamed(tree, "FxButton");
    expect(retry).toHaveLength(1);
    expect(retry[0].props.accessibilityLabel).toBe(LIVE.retry);
    (retry[0].props.onPress as () => void)();
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  test("no stop selected asks the driver to open the route", () => {
    const { tree, text, onOpenRoute } = renderStopState({ isLoading: false, isError: false, data: undefined });
    expect(text).toContain(LIVE.stopNotSelected);
    expect(text).toContain(LIVE.stopNotSelectedHint);
    expect(text).not.toContain(MOBILE_V2_PREVIEW_STOP.customerName);
    const action = elementsNamed(tree, "FxButton");
    expect(action).toHaveLength(1);
    expect(action[0].props.accessibilityLabel).toBe(LIVE.openRoute);
    (action[0].props.onPress as () => void)();
    expect(onOpenRoute).toHaveBeenCalledTimes(1);
  });

  test("a loaded stop renders the stop screen", () => {
    const { text } = renderStopState({ isLoading: false, isError: false, data: MOBILE_V2_PREVIEW_STOP });
    expect(text).toContain(MOBILE_V2_PREVIEW_STOP.customerName);
  });

  test.each([
    ["loading", true, false, "Loading…"],
    ["failed", false, true, "Unable to load pre-shift status"],
  ])("pre-shift %s never shows the demo cadence", (_label, isLoading, isError, expected) => {
    const { MobileV2ListStateView } =
      require("../../../apps/fieldops/src/mobile-v2-list-state-view") as typeof import("../../../apps/fieldops/src/mobile-v2-list-state-view");
    const text = collectText(
      MobileV2ListStateView({
        theme: THEME,
        locale: "en",
        isLoading,
        isError,
        errorMessage: "Unable to load pre-shift status",
        onRetry: () => undefined,
        children: MOBILE_V2_PREVIEW_PRE_SHIFT.cadence.cleaningCadenceLabel,
      }),
    );
    expect(text).toContain(expected);
    expect(text).not.toContain(MOBILE_V2_PREVIEW_PRE_SHIFT.cadence.cleaningCadenceLabel);
  });
});
