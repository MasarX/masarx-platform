/** @jest-environment jsdom */
// #1894: FieldOps web checkboxes must emit aria-checked alongside
// accessibilityState={{ checked }} because react-native-web@0.21.4 drops
// accessibilityState in View's forwardPropsList (WCAG 2.2 SC 4.1.2).
import * as React from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { AccessibilityInfo } from "react-native";

import { MobileV2CleaningScreen } from "../../../apps/fieldops/src/mobile-v2-cleaning-screen";
import { MobileV2EorScreen } from "../../../apps/fieldops/src/mobile-v2-eor-screen";
import { MobileV2PodScreen } from "../../../apps/fieldops/src/mobile-v2-pod-screen";
import { MobileV2PreShiftChecklistScreen } from "../../../apps/fieldops/src/mobile-v2-pre-shift-checklist-screen";
import { MobileV2PreShiftGateScreen } from "../../../apps/fieldops/src/mobile-v2-pre-shift-gate-screen";
import { MobileV2TransferSheet } from "../../../apps/fieldops/src/mobile-v2-sheet-transfer";
import { MobileV2SignupScreen } from "../../../apps/fieldops/src/mobile-v2-signup-screen";
import { MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";

jest.mock("react-native", () => jest.requireActual("react-native-web"));
jest.mock(
  require.resolve("react", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops")] }),
  () => jest.requireActual("react"),
);
jest.mock(
  require.resolve("expo-camera", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops/src")] }),
  () => {
    const mockReact = jest.requireActual<typeof import("react")>("react");
    const CameraView = mockReact.forwardRef((_props: Record<string, unknown>, ref: React.ForwardedRef<unknown>) => {
      mockReact.useImperativeHandle(ref, () => ({
        takePictureAsync: async () => ({ base64: "AAAA" }),
      }));
      return null;
    });
    return {
      CameraView,
      useCameraPermissions: () => [{ granted: true }, jest.fn().mockResolvedValue({ granted: true })],
    };
  },
);
jest.mock("react-native-svg", () => {
  const web = jest.requireActual<{ unstable_createElement: (type: string, props: object) => unknown }>("react-native-web");
  const Shape = () => null;
  return {
    __esModule: true,
    default: (props: object) => web.unstable_createElement("svg", props),
    Circle: Shape,
    Defs: Shape,
    G: Shape,
    Path: Shape,
    Pattern: Shape,
    Rect: Shape,
    Text: Shape,
  };
});

const theme = MOBILE_V2_THEMES.hivis;

beforeEach(() => {
  jest.spyOn(AccessibilityInfo, "isReduceMotionEnabled").mockResolvedValue(true);
  jest.spyOn(AccessibilityInfo, "addEventListener").mockReturnValue({ remove: () => undefined } as never);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe("FieldOps web checkboxes emit aria-checked (#1894)", () => {
  test("MobileV2PreShiftGateScreen fit-to-drive checkbox toggles aria-checked", () => {
    const base = {
      theme,
      shiftId: "RTE-2026-12-05-RUH-01",
      stopCount: 3,
      blockers: [],
      cadence: { photoCadenceDays: 7, cleaningCadenceLabel: "Daily", healthAttestation: true },
      onToggleHealth: () => undefined,
      onOpenBlocker: () => undefined,
      onStart: () => undefined,
    };

    const view = render(React.createElement(MobileV2PreShiftGateScreen, { ...base, healthOk: false }));
    expect(screen.getByRole("checkbox", { name: "I confirm I am fit to drive" }).getAttribute("aria-checked")).toBe("false");

    view.rerender(React.createElement(MobileV2PreShiftGateScreen, { ...base, healthOk: true }));
    expect(screen.getByRole("checkbox", { name: "I confirm I am fit to drive" }).getAttribute("aria-checked")).toBe("true");
  });

  test("MobileV2PreShiftChecklistScreen checklist item emits aria-checked", () => {
    const base = {
      theme,
      items: [{ id: "brakes", label: "Brakes", sub: "Pedal firm" }],
      onToggle: () => undefined,
      onConfirm: () => undefined,
    };

    const view = render(React.createElement(MobileV2PreShiftChecklistScreen, { ...base, checkedIds: [] }));
    expect(screen.getByRole("checkbox", { name: "Brakes — Pedal firm" }).getAttribute("aria-checked")).toBe("false");

    view.rerender(React.createElement(MobileV2PreShiftChecklistScreen, { ...base, checkedIds: ["brakes"] }));
    expect(screen.getByRole("checkbox", { name: "Brakes — Pedal firm" }).getAttribute("aria-checked")).toBe("true");
  });

  test("MobileV2CleaningScreen checklist item emits aria-checked", () => {
    const base = {
      theme,
      items: [{ id: "cab", label: "Cab", sub: "Wiped clean" }],
      photoCaptured: false,
      onToggleItem: () => undefined,
      onCapturePhoto: () => undefined,
      onSubmit: () => undefined,
    };

    const view = render(React.createElement(MobileV2CleaningScreen, { ...base, checkedIds: [] }));
    expect(screen.getByRole("checkbox", { name: "Cab — Wiped clean" }).getAttribute("aria-checked")).toBe("false");

    view.rerender(React.createElement(MobileV2CleaningScreen, { ...base, checkedIds: ["cab"] }));
    expect(screen.getByRole("checkbox", { name: "Cab — Wiped clean" }).getAttribute("aria-checked")).toBe("true");
  });

  test("MobileV2EorScreen checklist item emits aria-checked", () => {
    const base = {
      theme,
      timeZone: null,
      summary: { delivered: 4, total: 5, failed: 1 },
      checklist: [{ id: "keys", icon: "check" as const, label: "Keys", sub: "Returned to hub" }],
      onToggle: () => undefined,
    };

    const view = render(React.createElement(MobileV2EorScreen, { ...base, checked: new Set<string>() }));
    expect(screen.getByRole("checkbox", { name: "Keys" }).getAttribute("aria-checked")).toBe("false");

    view.rerender(React.createElement(MobileV2EorScreen, { ...base, checked: new Set<string>(["keys"]) }));
    expect(screen.getByRole("checkbox", { name: "Keys" }).getAttribute("aria-checked")).toBe("true");
  });

  test("MobileV2SignupScreen role selector checkbox emits aria-checked", () => {
    const base = {
      theme,
      step: "profile" as const,
      phone: "+966500000001",
      otp: "123456",
      name: "Driver",
      employeeId: "EMP-1",
      roleOptions: [{ id: "driver", icon: "truck" as const, label: "Driver", sub: "Last-mile delivery" }],
      onPhoneChange: () => undefined,
      onOtpChange: () => undefined,
      onNameChange: () => undefined,
      onEmployeeIdChange: () => undefined,
      onToggleRole: () => undefined,
      onBack: () => undefined,
      onSubmit: () => undefined,
    };

    const view = render(React.createElement(MobileV2SignupScreen, { ...base, selectedRoleIds: [] }));
    expect(screen.getByRole("checkbox", { name: "Driver role" }).getAttribute("aria-checked")).toBe("false");

    view.rerender(React.createElement(MobileV2SignupScreen, { ...base, selectedRoleIds: ["driver"] }));
    expect(screen.getByRole("checkbox", { name: "Driver role" }).getAttribute("aria-checked")).toBe("true");
  });

  test("MobileV2TransferSheet parcel checkbox emits aria-checked", async () => {
    const base = {
      theme,
      visible: true,
      onClose: () => undefined,
      bayLabel: "Bay A",
      parcels: [{ id: "p-1", sku: "SKU-1", dest: "Hub B" }],
      targetBays: [{ id: "bay-b", label: "Bay B" }],
      targetBayId: "bay-b",
      onToggleParcel: () => undefined,
      onSelectBay: () => undefined,
      onConfirm: () => undefined,
    };

    const view = render(React.createElement(MobileV2TransferSheet, { ...base, selectedIds: [] }));
    await act(async () => undefined);
    expect(screen.getByRole("checkbox", { name: "Toggle parcel SKU-1" }).getAttribute("aria-checked")).toBe("false");

    view.rerender(React.createElement(MobileV2TransferSheet, { ...base, selectedIds: ["p-1"] }));
    expect(screen.getByRole("checkbox", { name: "Toggle parcel SKU-1" }).getAttribute("aria-checked")).toBe("true");
  });

  test("MobileV2PodScreen fail-sheet photo and escalation checkboxes emit aria-checked", async () => {
    render(React.createElement(MobileV2PodScreen, {
      theme,
      policy: {
        version: 1,
        methods: ["photo"],
        failReasons: [{
          code: "damaged",
          label: "Damaged",
          reattempt: false,
          photo: true,
          note: false,
          escalate: true,
          codOnly: false,
        }],
        codCurrency: "SAR",
      },
      failSheetOpen: true,
      onCloseFailSheet: () => undefined,
      onCommit: () => undefined,
      onExit: () => undefined,
      onSubmitFail: () => undefined,
      onCaptureArtifact: async () => ({
        artifactId: "art-1",
        kind: "photo",
        method: "photo",
        capturedAt: "2026-12-05T10:00:00Z",
      }),
    }));

    fireEvent.click(screen.getByRole("radio", { name: "Damaged" }));
    const checkboxes = screen.getAllByRole("checkbox");
    expect(checkboxes).toHaveLength(2);
    expect(checkboxes[0].getAttribute("aria-checked")).toBe("false");
    expect(checkboxes[1].getAttribute("aria-checked")).toBe("false");

    // Toggle escalation checkbox directly.
    fireEvent.click(checkboxes[1]);
    expect(screen.getAllByRole("checkbox")[1].getAttribute("aria-checked")).toBe("true");

    // Capture fail photo through the mocked camera panel to flip hasPhoto.
    await act(async () => {
      fireEvent.click(screen.getAllByRole("checkbox")[0]);
    });
    await act(async () => {
      fireEvent.click(screen.getByText("Capture evidence"));
    });
    expect(screen.getAllByRole("checkbox")[0].getAttribute("aria-checked")).toBe("true");
  });
});
