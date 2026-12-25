// Issue #1718: Damage hold acts on the parcel the driver picks on the stop
// screen, by its persisted id. One parcel is taken as is; with several and none
// picked, the driver is asked to pick one and no parcel is guessed.
import * as React from "react";

import type { MobileV2StopDetail, MobileV2StopParcel } from "../../../apps/fieldops/src/mobile-v2-stop-screen";
import { MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";

const FIRST: MobileV2StopParcel = { id: "7d0c3a52-1f4e-4b8a-9c11-2a6f0e5b7c01", code: "TEST-BOX-01", status: "pending" };
const SECOND: MobileV2StopParcel = { id: "7d0c3a52-1f4e-4b8a-9c11-2a6f0e5b7c02", code: "TEST-BOX-02", status: "pending" };

function choiceModule() {
  return require("../../../apps/fieldops/src/mobile-v2-stop-parcel-status") as typeof import("../../../apps/fieldops/src/mobile-v2-stop-parcel-status");
}

// The pickup and delivery stops of one shipment list the same parcel ids.
const PICKUP_STOP = "1b6f4c0e-8a2d-4f37-9e15-3c7a0d2b9f01";
const DELIVERY_STOP = "1b6f4c0e-8a2d-4f37-9e15-3c7a0d2b9f02";

describe("resolveMobileV2StopParcelChoice (#1718)", () => {
  test("holds the second parcel when the driver picked it on this stop", () => {
    const choice = choiceModule().resolveMobileV2StopParcelChoice(
      DELIVERY_STOP, [FIRST, SECOND], { stopId: DELIVERY_STOP, parcelId: SECOND.id },
    );
    expect(choice).toEqual({ kind: "parcel", parcel: SECOND });
  });

  test("takes the only parcel without a pick", () => {
    expect(choiceModule().resolveMobileV2StopParcelChoice(DELIVERY_STOP, [SECOND], null)).toEqual({ kind: "parcel", parcel: SECOND });
  });

  test("asks for a pick when several parcels and none is selected", () => {
    const { resolveMobileV2StopParcelChoice } = choiceModule();
    expect(resolveMobileV2StopParcelChoice(DELIVERY_STOP, [FIRST, SECOND], null)).toEqual({ kind: "pick" });
    // The stop's parcel list reloaded without the picked parcel.
    expect(resolveMobileV2StopParcelChoice(
      DELIVERY_STOP, [FIRST, SECOND], { stopId: DELIVERY_STOP, parcelId: "7d0c3a52-1f4e-4b8a-9c11-2a6f0e5b7c99" },
    )).toEqual({ kind: "pick" });
  });

  test("a pick on another stop of the same shipment does not carry over", () => {
    const { resolveMobileV2SelectedStopParcelId, resolveMobileV2StopParcelChoice } = choiceModule();
    const pickedAtPickup = { stopId: PICKUP_STOP, parcelId: SECOND.id };
    expect(resolveMobileV2StopParcelChoice(DELIVERY_STOP, [FIRST, SECOND], pickedAtPickup)).toEqual({ kind: "pick" });
    expect(resolveMobileV2SelectedStopParcelId(DELIVERY_STOP, pickedAtPickup)).toBeNull();
    expect(resolveMobileV2SelectedStopParcelId(PICKUP_STOP, pickedAtPickup)).toBe(SECOND.id);
  });

  test("reports a stop with no parcels", () => {
    expect(choiceModule().resolveMobileV2StopParcelChoice(DELIVERY_STOP, [], null)).toEqual({ kind: "none" });
  });
});

describe("FieldOps catalogs: Damage hold parcel prompts (#1718)", () => {
  test("have English and hand-written Arabic copy", () => {
    const { EN_STRINGS, AR_STRINGS } = require("../../../apps/fieldops/src/i18n") as typeof import("../../../apps/fieldops/src/i18n");
    expect(EN_STRINGS.stop.pickDamagedParcel).toBe("Tap the damaged parcel first, then report it");
    expect(AR_STRINGS.stop.pickDamagedParcel).toBe("اضغط على الطرد التالف أولًا، ثم أبلغ عنه");
    expect(EN_STRINGS.stop.noParcelToHold).toBe("This stop has no parcel to hold");
    expect(AR_STRINGS.stop.noParcelToHold).toBe("لا يوجد طرد في هذه المحطة لحجزه");
  });

  // The Damage hold handlers showed these as English literals or raw server text.
  const HOLD_MESSAGES = {
    cameraRequired: ["Use the device camera to capture damage evidence.", "استخدم كاميرا الجهاز لالتقاط دليل التلف."],
    photoRegistered: ["Damage photo registered", "تم تسجيل صورة التلف"],
    photoRegisterFailed: ["Unable to register damage evidence.", "تعذر تسجيل دليل التلف."],
    parcelRequired: ["Damage hold requires a parcel from the active stop.", "يتطلب حجز التلف طردًا من المحطة الحالية."],
    severityRequired: ["Select a damage category before submitting.", "اختر نوع التلف قبل الإرسال."],
    noteRequired: ["Add a short damage note before submitting.", "أضف ملاحظة قصيرة عن التلف قبل الإرسال."],
    photoRequired: ["Capture and register a damage photo before submitting.", "التقط صورة التلف وسجّلها قبل الإرسال."],
    readbackMismatch: ["Damage hold saved, but confirmation did not match yet.", "تم حفظ حجز التلف، لكن التأكيد لم يتطابق بعد."],
    readbackMismatchToast: ["Damage hold confirmation did not match", "لم يتطابق تأكيد حجز التلف"],
    holdConfirmed: ["Damage hold confirmed", "تم تأكيد حجز التلف"],
    refreshFailed: ["Saved, but the screen did not refresh yet. Try again.", "تم الحفظ، لكن الشاشة لم تتحدّث بعد. حاول مرة أخرى."],
    holdFailed: ["Damage hold failed", "تعذر حفظ حجز التلف"],
  } as const;

  test("Damage hold status messages have English and hand-written Arabic copy", () => {
    const { EN_STRINGS, AR_STRINGS } = require("../../../apps/fieldops/src/i18n") as typeof import("../../../apps/fieldops/src/i18n");
    for (const [key, [en, ar]] of Object.entries(HOLD_MESSAGES)) {
      expect({ key, en: (EN_STRINGS.damageHold as Record<string, unknown>)[key] }).toEqual({ key, en });
      expect({ key, ar: (AR_STRINGS.damageHold as Record<string, unknown>)[key] }).toEqual({ key, ar });
    }
  });

  test("the preview shows Damage hold messages from the catalog, never as literals or server text", () => {
    const { readFileSync } = require("node:fs") as typeof import("node:fs");
    const { resolve } = require("node:path") as typeof import("node:path");
    const source = readFileSync(resolve(__dirname, "../../../apps/fieldops/src/mobile-v2-preview-screen.tsx"), "utf8")
      .replace(/\r\n/g, "\n");
    // Only the two Damage hold handlers: other flows still share some English copy (#1191).
    const start = source.indexOf("const handleDamageHoldPhotoCapture");
    const end = source.indexOf("submitDamageHoldMutation,\n", source.indexOf("const handleSubmitDamageHold"));
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const preview = source.slice(start, end);
    expect(preview).not.toMatch(/formatMobileV2UserError/);
    for (const [key, [en]] of Object.entries(HOLD_MESSAGES)) {
      expect({ key, literal: preview.includes(JSON.stringify(en)) }).toEqual({ key, literal: false });
      expect({ key, used: preview.includes(`strings.damageHold.${key}`) }).toEqual({ key, used: true });
    }
    const sheet = readFileSync(resolve(__dirname, "../../../apps/fieldops/src/mobile-v2-sheet-damage-hold.tsx"), "utf8");
    expect(sheet).not.toMatch(/redactDisplayErrorText/);
  });
});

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
  readonly accessibilityLabel?: string;
  readonly accessibilityState?: { readonly selected?: boolean };
  readonly onPress?: () => void;
};

// The rows are drawn by FxListRow, so read what it renders.
function listRow(node: React.ReactElement): React.ReactNode {
  return typeof node.type === "function" && node.type.name === "FxListRow"
    ? (node.type as (props: unknown) => React.ReactNode)(node.props)
    : null;
}

function collectNodeProps(node: unknown): NodeProps[] {
  if (Array.isArray(node)) return node.flatMap(collectNodeProps);
  if (!React.isValidElement<NodeProps>(node)) return [];
  const props = node.props;
  return [props, ...Object.values(props).flatMap(collectNodeProps), ...collectNodeProps(listRow(node))];
}

const stop: MobileV2StopDetail = Object.freeze({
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
  parcels: [FIRST, SECOND],
  proofChecklist: [],
  timeline: [],
});

function parcelRow(nodes: NodeProps[], parcel: MobileV2StopParcel): NodeProps | undefined {
  // The rendered row, not the FxListRow element that carries the same label.
  return nodes.find((n) => n.accessibilityLabel === `Parcel ${parcel.code} pending` && n.accessibilityState !== undefined);
}

describe("MobileV2StopScreen parcel picker (#1718)", () => {
  beforeEach(() => {
    jest.resetModules();
    mockMobileV2StopScreenNativeModules();
  });

  function renderStop(props: { onParcelPress?: (id: string) => void; selectedParcelId?: string | null }): NodeProps[] {
    const { MobileV2StopScreen } =
      require("../../../apps/fieldops/src/mobile-v2-stop-screen") as typeof import("../../../apps/fieldops/src/mobile-v2-stop-screen");
    return collectNodeProps(MobileV2StopScreen({ theme: MOBILE_V2_THEMES.hivis, stop, onDamageHold: () => undefined, ...props }));
  }

  test("tapping a parcel reports its persisted id", () => {
    const onParcelPress = jest.fn();
    parcelRow(renderStop({ onParcelPress }), SECOND)?.onPress?.();
    expect(onParcelPress).toHaveBeenCalledWith(SECOND.id);
  });

  test("marks only the selected parcel as selected", () => {
    const nodes = renderStop({ onParcelPress: () => undefined, selectedParcelId: SECOND.id });
    expect(parcelRow(nodes, SECOND)?.accessibilityState?.selected).toBe(true);
    expect(parcelRow(nodes, FIRST)?.accessibilityState?.selected).toBe(false);
  });
});
