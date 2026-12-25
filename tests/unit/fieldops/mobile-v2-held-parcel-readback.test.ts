// Issue #1767: FieldOps stop read-back surfaces an open damage hold with its
// held state and localized hold reason in English and Arabic from the server
// contract, with no client inference and no raw server code leaks.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import * as React from "react";

import { AR_STRINGS, EN_STRINGS } from "../../../apps/fieldops/src/i18n";
import { parseMobileV2StopDetailEnvelope } from "../../../apps/fieldops/src/mobile-v2-rpc-hooks";
import {
  countMobileV2ResolvedScannedParcels,
  resolveMobileV2StopParcelDisplayStatus,
  resolveMobileV2StopParcelHoldReasonLabel,
} from "../../../apps/fieldops/src/mobile-v2-stop-parcel-status";
import type { MobileV2StopDetail, MobileV2StopParcel } from "../../../apps/fieldops/src/mobile-v2-stop-screen";
import { MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";

function createReactNativeMock() {
  const ReactRuntime = require("react") as typeof React;
  const native = (name: string) =>
    function MockNativeComponent(props: { readonly children?: React.ReactNode }) {
      return ReactRuntime.createElement(name, props, props.children);
    };

  return {
    Pressable: native("Pressable"),
    ScrollView: native("ScrollView"),
    StyleSheet: {
      create: <T>(styles: T): T => styles,
      hairlineWidth: 1,
    },
    Text: native("Text"),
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

function mockMobileV2StopScreenNativeModules(): void {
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

type NodeProps = {
  readonly [key: string]: unknown;
  readonly children?: React.ReactNode;
  readonly accessibilityLabel?: string;
  readonly testID?: string;
  readonly style?: { readonly writingDirection?: string };
};

// The rows are drawn by FxListRow, so read what it renders.
function listRow(node: React.ReactElement): React.ReactNode {
  return typeof node.type === "function" && node.type.name === "FxListRow"
    ? (node.type as (props: unknown) => React.ReactNode)(node.props)
    : null;
}

function collectNodeProps(node: React.ReactNode): NodeProps[] {
  if (node === null || node === undefined || typeof node === "boolean") return [];
  if (typeof node === "string" || typeof node === "number") return [];
  if (Array.isArray(node)) return node.flatMap(collectNodeProps);
  if (React.isValidElement<NodeProps>(node)) {
    return [node.props, ...collectNodeProps(node.props.children), ...collectNodeProps(listRow(node))];
  }
  return [];
}

function collectText(node: React.ReactNode): string {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(collectText).join("");
  if (React.isValidElement<{ readonly children?: React.ReactNode }>(node)) {
    return collectText(node.props.children) + (listRow(node) === null ? "" : collectText(listRow(node)));
  }
  return "";
}

const UNHELD_PARCEL: MobileV2StopParcel = Object.freeze({
  id: "7d0c3a52-1f4e-4b8a-9c11-2a6f0e5b7c01",
  code: "TEST-BOX-01",
  status: "pending",
  state: "pending",
  reason_code: null,
  closed_at: null,
});

const HELD_PARCEL: MobileV2StopParcel = Object.freeze({
  id: "7d0c3a52-1f4e-4b8a-9c11-2a6f0e5b7c02",
  code: "TEST-BOX-02",
  status: "damaged",
  state: "held",
  reason_code: "crushed",
  closed_at: "2026-12-06T10:30:00+00:00",
  hold_id: "9a1c3a52-1f4e-4b8a-9c11-2a6f0e5b7c99",
  hold_status: "open",
});

function buildStop(parcels: ReadonlyArray<MobileV2StopParcel>): MobileV2StopDetail {
  return parseMobileV2StopDetailEnvelope({
    id: "50fa256f-58e9-4071-a8f8-54be6743210f",
    seq: 1,
    customerInitials: "PV",
    customerName: "Preview Recipient",
    trackingCode: "FIXTURE-TRACKING",
    stopType: "delivery",
    hazards: [],
    etaMinutes: 0,
    distanceKm: 0,
    window: "10:00",
    addressLines: ["Preview address"],
    parcels,
    proofChecklist: [],
    timeline: [],
  });
}

describe("held parcel read-back helpers (#1767)", () => {
  const scanDone = Object.freeze([{ key: "scan", label: "Scan all parcels", status: "done" as const }]);

  test("prioritizes server held state over legacy status and scan proof", () => {
    const heldOverPending: MobileV2StopParcel = { ...UNHELD_PARCEL, state: "held", reason_code: "wet" };
    const heldOverScanned: MobileV2StopParcel = { ...UNHELD_PARCEL, status: "scanned", state: "held", reason_code: "crushed" };
    expect(resolveMobileV2StopParcelDisplayStatus(HELD_PARCEL, scanDone, [UNHELD_PARCEL, HELD_PARCEL])).toBe("held");
    expect(resolveMobileV2StopParcelDisplayStatus(heldOverPending, scanDone, [heldOverPending])).toBe("held");
    expect(resolveMobileV2StopParcelDisplayStatus(heldOverScanned, scanDone, [heldOverScanned])).toBe("held");
    expect(countMobileV2ResolvedScannedParcels([heldOverScanned, UNHELD_PARCEL], scanDone)).toBe(0);
  });

  test("localizes server hold reason codes in English and Arabic with no client inference", () => {
    expect(resolveMobileV2StopParcelHoldReasonLabel(HELD_PARCEL, EN_STRINGS)).toBe("Crushed");
    expect(resolveMobileV2StopParcelHoldReasonLabel(HELD_PARCEL, AR_STRINGS)).toBe("مسحوق");
    expect(resolveMobileV2StopParcelHoldReasonLabel({ ...HELD_PARCEL, reason_code: "wrong-label" }, EN_STRINGS)).toBe("Wrong label");
    expect(resolveMobileV2StopParcelHoldReasonLabel({ ...HELD_PARCEL, reason_code: "wrong-label" }, AR_STRINGS)).toBe("ملصق خاطئ");
    // Non-held parcels never infer a hold reason even if reason_code is present.
    expect(resolveMobileV2StopParcelHoldReasonLabel({ ...UNHELD_PARCEL, reason_code: "crushed" }, EN_STRINGS)).toBeNull();
    // Unknown or prototype-polluting server codes fail closed and never leak.
    for (const bad of [null, "", "unknown_server_code", "__proto__", "constructor", "toString"]) {
      expect(resolveMobileV2StopParcelHoldReasonLabel({ ...HELD_PARCEL, reason_code: bad }, EN_STRINGS)).toBeNull();
      expect(resolveMobileV2StopParcelHoldReasonLabel({ ...HELD_PARCEL, reason_code: bad }, AR_STRINGS)).toBeNull();
    }
  });

  test("resolves tenant-configured policy severity labels when supplied", () => {
    const custom = Object.freeze([
      Object.freeze({ id: "torn-seal", label: "Torn seal", color: "warning" as const }),
    ]);
    expect(
      resolveMobileV2StopParcelHoldReasonLabel({ ...HELD_PARCEL, reason_code: "torn-seal" }, EN_STRINGS, custom),
    ).toBe("Torn seal");
  });

  test("parseMobileV2StopDetailEnvelope preserves server hold fields and sanitizes malformed values", () => {
    const parsed = buildStop([
      UNHELD_PARCEL,
      HELD_PARCEL,
      {
        id: "7d0c3a52-1f4e-4b8a-9c11-2a6f0e5b7c03",
        code: "TEST-BOX-03",
        status: "pending",
        state: 42 as unknown as string,
        reason_code: { raw: true } as unknown as string,
        hold_id: "   ",
        hold_status: null,
      },
    ]);
    expect(parsed.parcels[0]).toEqual(UNHELD_PARCEL);
    expect(parsed.parcels[1]).toEqual(HELD_PARCEL);
    expect(parsed.parcels[2]).toEqual({
      id: "7d0c3a52-1f4e-4b8a-9c11-2a6f0e5b7c03",
      code: "TEST-BOX-03",
      status: "pending",
      reason_code: null,
      hold_id: null,
      hold_status: null,
    });
  });
});

describe("MobileV2StopScreen held parcel rendering (#1767)", () => {
  beforeEach(() => {
    jest.resetModules();
    mockMobileV2StopScreenNativeModules();
  });

  function renderStop(
    stop: MobileV2StopDetail,
    options: {
      locale?: string;
      damageSeverities?: ReadonlyArray<{ readonly id: string; readonly label: string; readonly color: "danger" | "warning" | "info" }>;
    } = {},
  ) {
    const { MobileV2StopScreen } =
      require("../../../apps/fieldops/src/mobile-v2-stop-screen") as typeof import("../../../apps/fieldops/src/mobile-v2-stop-screen");
    const tree = MobileV2StopScreen({
      theme: MOBILE_V2_THEMES.hivis,
      stop,
      locale: options.locale,
      damageSeverities: options.damageSeverities,
    });
    return { tree, nodes: collectNodeProps(tree), text: collectText(tree) };
  }

  test("renders held state and hold reason alongside an unheld sibling in English", () => {
    const { nodes, text } = renderStop(buildStop([UNHELD_PARCEL, HELD_PARCEL]), { locale: "en-SA" });
    const labels = nodes.map((n) => n.accessibilityLabel);
    expect(labels).toContain("Parcel TEST-BOX-01 pending");
    expect(labels).toContain("Parcel TEST-BOX-02 on hold · Crushed");
    const reasonNode = nodes.find((n) => n.testID === `mobile-v2-stop-parcel-hold-reason-${HELD_PARCEL.id}`);
    expect(reasonNode).toBeDefined();
    expect(collectText(reasonNode?.children)).toBe("Hold reason: Crushed");
    expect(nodes.find((n) => n.testID === `mobile-v2-stop-parcel-hold-reason-${UNHELD_PARCEL.id}`)).toBeUndefined();
    expect(text).toContain("on hold");
    expect(text).toContain("Scan at door");
  });

  test("renders held state and hold reason in Arabic with RTL direction", () => {
    const { nodes, text } = renderStop(buildStop([UNHELD_PARCEL, HELD_PARCEL]), { locale: "ar-SA" });
    const labels = nodes.map((n) => n.accessibilityLabel);
    expect(labels).toContain("الطرد \u2068TEST-BOX-01\u2069 قيد الانتظار");
    expect(labels).toContain("الطرد \u2068TEST-BOX-02\u2069 معلّق · مسحوق");
    const reasonNode = nodes.find((n) => n.testID === `mobile-v2-stop-parcel-hold-reason-${HELD_PARCEL.id}`);
    expect(reasonNode).toBeDefined();
    expect(collectText(reasonNode?.children)).toBe("سبب الحجز: مسحوق");
    expect(reasonNode?.style?.writingDirection).toBe("rtl");
    expect(text).toContain("معلّق");
    expect(text).not.toContain("crushed");
  });

  test("hides unmapped server hold reason codes instead of leaking raw values", () => {
    const unmapped: MobileV2StopParcel = { ...HELD_PARCEL, reason_code: "internal_raw_hold_code" };
    const { nodes, text } = renderStop(buildStop([unmapped]), { locale: "en-SA" });
    expect(nodes.map((n) => n.accessibilityLabel)).toContain("Parcel TEST-BOX-02 on hold");
    expect(nodes.find((n) => n.testID === `mobile-v2-stop-parcel-hold-reason-${HELD_PARCEL.id}`)).toBeUndefined();
    expect(text).not.toContain("internal_raw_hold_code");
  });

  test("renders tenant policy severity label when damageSeverities provides it", () => {
    const customParcel: MobileV2StopParcel = { ...HELD_PARCEL, reason_code: "torn-seal" };
    const { nodes } = renderStop(buildStop([customParcel]), {
      locale: "en-SA",
      damageSeverities: [{ id: "torn-seal", label: "Torn seal", color: "warning" }],
    });
    expect(nodes.map((n) => n.accessibilityLabel)).toContain("Parcel TEST-BOX-02 on hold · Torn seal");
    const reasonNode = nodes.find((n) => n.testID === `mobile-v2-stop-parcel-hold-reason-${HELD_PARCEL.id}`);
    expect(collectText(reasonNode?.children)).toBe("Hold reason: Torn seal");
  });
});

describe("preview screen held-parcel wiring and comment (#1767)", () => {
  test("passes damageHoldPolicy.severities to MobileV2StopScreen and updates the stale #1767 comment", () => {
    const preview = readFileSync(
      resolve(__dirname, "../../../apps/fieldops/src/mobile-v2-preview-screen.tsx"),
      "utf8",
    );
    expect(preview).toContain("damageSeverities={damageHoldPolicy.severities}");
    expect(preview).not.toContain("does not mark the parcel damaged (#1767)");
    expect(preview).toContain("surfaces the open hold state and reason on the held parcel (#1767)");
  });
});
