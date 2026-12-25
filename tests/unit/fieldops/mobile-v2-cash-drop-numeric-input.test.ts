/** @jest-environment jsdom */
// #2069: FieldOps Cash Drop hero direct numeric keypad input, pure numeric
// parser (ASCII, Arabic-Indic, Eastern Arabic-Indic, bidi/grouping), and
// prominent one-tap Reset to expected above compact ±10/±50/±100 chips.

import * as React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

import { AR_STRINGS, EN_STRINGS } from "../../../apps/fieldops/src/i18n";
import {
  MobileV2CashDropScreen,
  type MobileV2CashDropScreenProps,
} from "../../../apps/fieldops/src/mobile-v2-cash-drop-screen";
import {
  applyMobileV2CashAdjust,
  parseMobileV2CashInput,
} from "../../../apps/fieldops/src/mobile-v2-ops-helpers";
import { MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";

const mockTextInputProps: Array<Record<string, unknown>> = [];

jest.mock("react-native", () => {
  const actual = jest.requireActual<Record<string, unknown>>("react-native-web");
  const ReactLib = jest.requireActual<typeof React>("react");
  const ActualTextInput = actual.TextInput as React.ElementType;
  const SpyTextInput = ReactLib.forwardRef<unknown, Record<string, unknown>>(
    function SpyTextInput(props, ref) {
      mockTextInputProps.push(props);
      return ReactLib.createElement(ActualTextInput, ref ? { ...props, ref } : props);
    },
  );
  return { ...actual, TextInput: SpyTextInput };
});
jest.mock(
  require.resolve("react", {
    paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops")],
  }),
  () => jest.requireActual("react"),
);
jest.mock(
  require.resolve("expo-camera", {
    paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops/src")],
  }),
  () => ({
    CameraView: () => null,
    useCameraPermissions: () => [null, jest.fn()],
  }),
);
jest.mock("react-native-svg", () => {
  const Shape = () => null;
  return {
    __esModule: true,
    default: Shape,
    Circle: Shape,
    Defs: Shape,
    G: Shape,
    Path: Shape,
    Pattern: Shape,
    Rect: Shape,
    Text: Shape,
  };
});

const theme = MOBILE_V2_THEMES.light;

function makeBaseProps(
  overrides: Partial<MobileV2CashDropScreenProps> = {},
): MobileV2CashDropScreenProps {
  return {
    theme,
    locale: "en",
    currency: "SAR",
    expectedSar: 1240,
    countedSar: null,
    safeLocation: "Hub safe A",
    supervisorName: "",
    photoCaptured: false,
    onCountedChange: jest.fn(),
    onSupervisorChange: jest.fn(),
    onSubmit: jest.fn(),
    ...overrides,
  };
}

function latestCountedTextInputProps(label: string): Record<string, unknown> {
  const matches = mockTextInputProps.filter((entry) => entry.accessibilityLabel === label);
  const last = matches[matches.length - 1];
  if (last === undefined) {
    throw new Error(`No TextInput rendered with accessibilityLabel=${label}`);
  }
  return last;
}

beforeEach(() => {
  mockTextInputProps.length = 0;
});

afterEach(cleanup);

describe("#2069: parseMobileV2CashInput", () => {
  test.each([
    ["0", 0],
    ["0.00", 0],
    ["1185", 1185],
    ["001240", 1240],
    ["1185.5", 1185.5],
    ["1185.50", 1185.5],
    ["1185.", 1185],
    [".5", 0.5],
    ["1185.556", 1185.56],
    ["1185.554", 1185.55],
    ["1,185.50", 1185.5],
    ["1 185.50", 1185.5],
    ["1,234,567.89", 1234567.89],
  ] as const)("parses ASCII numeric input %j to %s", (raw, expected) => {
    expect(parseMobileV2CashInput(raw)).toBe(expected);
  });

  test.each([
    ["١١٨٥", 1185],
    ["١١٨٥٫٥٠", 1185.5],
    ["١٬١٨٥٫٥٠", 1185.5],
    ["٠٫٧٥", 0.75],
    ["١١٨٥٫", 1185],
    ["٫٥", 0.5],
    ["۱۱۸۵", 1185],
    ["۱۱۸۵.۵۰", 1185.5],
    ["۱۱۸۵٫۲۵", 1185.25],
    ["\u2068١٬١٨٥٫٥٠\u2069", 1185.5],
    ["\u200e1,240.00\u200f", 1240],
    ["\u061c١١٨٥٫٢٥", 1185.25],
    ["  \u2066 1,185.5 \u2069  ", 1185.5],
  ] as const)(
    "parses Arabic-Indic, Eastern Arabic-Indic, grouping, and bidi-isolated input %j to %s",
    (raw, expected) => {
      expect(parseMobileV2CashInput(raw)).toBe(expected);
    },
  );

  test.each([
    "",
    "   ",
    "\u2068\u2069",
    ".",
    "٫",
    "..",
    "—",
    ",",
    "٬",
    "-10",
    "-0",
    "-١٠",
    "+10",
    "12.3.4",
    "12.3,4",
    "12abc",
    "abc",
    "1e3",
    "9999999999999999999",
  ])("returns null for empty, incomplete, negative, or invalid input %j", (raw) => {
    expect(parseMobileV2CashInput(raw)).toBeNull();
  });

  test("applyMobileV2CashAdjust preserves decimal precision without floating-point drift", () => {
    expect(applyMobileV2CashAdjust(100.1, -100)).toBe(0.1);
    expect(applyMobileV2CashAdjust(1185.5, 50)).toBe(1235.5);
    expect(applyMobileV2CashAdjust(20, -50)).toBe(0);
  });
});

describe("#2069: Cash Drop hero direct numeric keypad input", () => {
  test.each([
    ["en", EN_STRINGS.cashDrop.counted, "1185.5", 1185.5, "1185.5"],
    ["ar", AR_STRINGS.cashDrop.counted, "١١٨٥٫٥٠", 1185.5, "١١٨٥٫٥"],
    ["ar-SA", AR_STRINGS.cashDrop.counted, "١٬١٨٥٫٢٥", 1185.25, "١١٨٥٫٢٥"],
    ["ar-AE", AR_STRINGS.cashDrop.counted, "1185.75", 1185.75, "1185.75"],
  ] as const)(
    "exposes decimal keypad props and parses direct text entry in %s",
    (locale, countedLabel, typed, expectedNumeric, formattedDisplay) => {
      const onCountedChange = jest.fn();
      const view = render(
        React.createElement(
          MobileV2CashDropScreen,
          makeBaseProps({ locale, countedSar: null, onCountedChange }),
        ),
      );

      const rnProps = latestCountedTextInputProps(countedLabel);
      expect(rnProps.inputMode).toBe("decimal");
      expect(rnProps.keyboardType).toBe("decimal-pad");
      expect(rnProps.returnKeyType).toBe("done");
      expect(rnProps.selectTextOnFocus).toBe(true);
      expect(rnProps.accessibilityLabel).toBe(countedLabel);
      expect(rnProps.placeholder).toBe("—");

      const input = screen.getByLabelText<HTMLInputElement>(countedLabel);
      expect(input.getAttribute("inputmode")).toBe("decimal");
      expect(input.placeholder).toBe("—");
      expect(input.value).toBe("");

      fireEvent.focus(input);
      fireEvent.change(input, { target: { value: typed } });
      expect(onCountedChange).toHaveBeenCalledWith(expectedNumeric);

      view.rerender(
        React.createElement(
          MobileV2CashDropScreen,
          makeBaseProps({ locale, countedSar: expectedNumeric, onCountedChange }),
        ),
      );
      fireEvent.blur(input);
      expect(input.value).toBe(formattedDisplay);
    },
  );

  test("preserves local draft while typing decimals when focused and reformats cleanly on blur", () => {
    const onCountedChange = jest.fn();
    function ControlledCashDrop(): React.ReactElement {
      const [counted, setCounted] = React.useState<number | null>(null);
      return React.createElement(
        MobileV2CashDropScreen,
        makeBaseProps({
          locale: "en",
          countedSar: counted,
          onCountedChange: (next) => {
            onCountedChange(next);
            setCounted(next);
          },
        }),
      );
    }

    render(React.createElement(ControlledCashDrop));
    const input = screen.getByLabelText<HTMLInputElement>(EN_STRINGS.cashDrop.counted);

    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "." } });
    expect(onCountedChange).not.toHaveBeenCalled();
    expect(input.value).toBe(".");

    fireEvent.change(input, { target: { value: "1185." } });
    expect(onCountedChange).toHaveBeenLastCalledWith(1185);
    expect(input.value).toBe("1185.");

    fireEvent.change(input, { target: { value: "1185.5" } });
    expect(onCountedChange).toHaveBeenLastCalledWith(1185.5);
    expect(input.value).toBe("1185.5");

    fireEvent.change(input, { target: { value: "" } });
    expect(onCountedChange).toHaveBeenCalledTimes(2);
    expect(input.value).toBe("");

    fireEvent.blur(input);
    expect(input.value).toBe("1185.5");
  });
});

describe("#2069: Set to expected and the ±10/±50/±100 quick-adjust chips", () => {
  test("the ±10/±50/±100 chips stand under Type total, before Set to expected, and ±1 chips are omitted", () => {
    render(
      React.createElement(
        MobileV2CashDropScreen,
        makeBaseProps({ locale: "en", expectedSar: 1240, countedSar: 1185 }),
      ),
    );

    fireEvent.click(screen.getByRole("button", { name: EN_STRINGS.cashDrop.typeTotal }));
    const resetButton = screen.getByRole("button", { name: EN_STRINGS.cashDrop.resetToExpected });
    expect(resetButton.textContent).toBe(EN_STRINGS.cashDrop.resetToExpected);

    const expectedDeltas = ["-100", "-50", "-10", "+10", "+50", "+100"];
    for (const delta of expectedDeltas) {
      const chip = screen.getByRole("button", {
        name: `Adjust counted by \u2068${delta}\u2069`,
      });
      expect(chip.textContent).toBe(`\u2068${delta}\u2069`);
      expect(
        resetButton.compareDocumentPosition(chip) & Node.DOCUMENT_POSITION_PRECEDING,
      ).toBe(Node.DOCUMENT_POSITION_PRECEDING);
    }

    expect(screen.queryByRole("button", { name: "Adjust counted by \u2068-1\u2069" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Adjust counted by \u2068+1\u2069" })).toBeNull();
  });

  test("syncs displayed input value after Reset to expected, quick-adjust chips, and external countedSar updates", () => {
    const onCountedChange = jest.fn();
    function ControlledCashDrop({
      initialCounted,
      locale = "ar-SA",
    }: {
      readonly initialCounted: number | null;
      readonly locale?: string;
    }): React.ReactElement {
      const [counted, setCounted] = React.useState<number | null>(initialCounted);
      return React.createElement(
        MobileV2CashDropScreen,
        makeBaseProps({
          locale,
          expectedSar: 1240,
          countedSar: counted,
          onCountedChange: (next) => {
            onCountedChange(next);
            setCounted(next);
          },
        }),
      );
    }

    const controlled = render(
      React.createElement(ControlledCashDrop, { initialCounted: null, locale: "en" }),
    );
    const input = screen.getByLabelText<HTMLInputElement>(EN_STRINGS.cashDrop.counted);
    expect(input.value).toBe("");

    // Tap Reset to expected directly from empty state
    fireEvent.click(screen.getByRole("button", { name: EN_STRINGS.cashDrop.resetToExpected }));
    expect(onCountedChange).toHaveBeenLastCalledWith(1240);
    expect(input.value).toBe("1240");

    // Tap -50 chip -> 1190
    fireEvent.click(screen.getByRole("button", { name: EN_STRINGS.cashDrop.typeTotal }));
    fireEvent.click(screen.getByRole("button", { name: "Adjust counted by \u2068-50\u2069" }));
    expect(onCountedChange).toHaveBeenLastCalledWith(1190);
    expect(input.value).toBe("1190");

    // Clear draft while focused, then tap Reset to expected -> restores "1240" even if focused
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "" } });
    expect(input.value).toBe("");
    fireEvent.click(screen.getByRole("button", { name: EN_STRINGS.cashDrop.resetToExpected }));
    expect(onCountedChange).toHaveBeenLastCalledWith(1240);
    expect(input.value).toBe("1240");
    controlled.unmount();

    // External prop update (e.g. route/RPC refresh or locale switch) syncs displayed value
    const external = render(
      React.createElement(
        MobileV2CashDropScreen,
        makeBaseProps({ locale: "ar-SA", expectedSar: 1240, countedSar: 1185 }),
      ),
    );
    const arInput = screen.getByLabelText<HTMLInputElement>(AR_STRINGS.cashDrop.counted);
    expect(arInput.value).toBe("١١٨٥");

    external.rerender(
      React.createElement(
        MobileV2CashDropScreen,
        makeBaseProps({ locale: "ar-SA", expectedSar: 1240, countedSar: 1240 }),
      ),
    );
    expect(arInput.value).toBe("١٢٤٠");

    external.rerender(
      React.createElement(
        MobileV2CashDropScreen,
        makeBaseProps({ locale: "ar-AE", expectedSar: 1240, countedSar: 1240 }),
      ),
    );
    expect(arInput.value).toBe("1240");
  });
});
