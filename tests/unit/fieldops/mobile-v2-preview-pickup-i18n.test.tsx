/** @jest-environment jsdom */
// Render the shell-owned pickup forms under the real theme provider. Only the
// selected overlay mounts, so unrelated screens need no camera or GPS.
import { dirname } from "node:path";
import * as React from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MOBILE_V2_PREVIEW_PICKUPS } from "../../../apps/fieldops/src/fixtures/mobile-v2-pickups-fixtures";
import { localeDirectionDefault, MOBILE_V2_DEFAULT_DISPLAY_PREFS } from "../../../apps/fieldops/src/mobile-v2-display-prefs";
import type { MobileV2ThemeProviderProps } from "../../../apps/fieldops/src/mobile-v2-theme-context";

const preview = "../../../apps/fieldops/src/mobile-v2-preview-screen";
const theme = "../../../apps/fieldops/src/mobile-v2-theme-context";
const rpc = "../../../apps/fieldops/src/mobile-v2-rpc-hooks";
const pickup = { ...MOBILE_V2_PREVIEW_PICKUPS[0]!, picked: 8 };
type Element = React.ReactElement<Record<string, unknown>>;
let locale: "en-SA" | "ar-SA";
let tree: Element;
let form: Element | undefined;

function propsOf<T>(name: string): T {
  function find(node: React.ReactNode): Element | undefined {
    for (const child of React.Children.toArray(node)) {
      if (!React.isValidElement<Record<string, unknown>>(child)) continue;
      if (typeof child.type === "function" && child.type.name === name) return child;
      const nested = find(child.props.children as React.ReactNode);
      if (nested) return nested;
    }
    return undefined;
  }
  const match = find(tree);
  if (!match) throw new Error("Missing preview element " + name);
  return match.props as T;
}

function PickupOverlay({ children }: React.PropsWithChildren) {
  const body = React.Children.only(children) as React.ReactElement;
  tree = (body.type as (props: unknown) => Element)(body.props);
  const { View } = jest.requireActual("react-native-web");
  form = React.Children.toArray(tree.props.children as React.ReactNode)
    .find((child): child is Element => React.isValidElement(child) && child.type === View);
  return form ?? null;
}

beforeAll(() => {
  const paths = [dirname(require.resolve(preview))];
  jest.doMock(require.resolve("react", { paths }), () => jest.requireActual("react"));
  const native = () => jest.requireActual("react-native-web");
  jest.doMock("react-native", native);
  jest.doMock(require.resolve("react-native", { paths }), native);
  for (const name of ["expo-camera", "expo-device", "expo-location", "expo-status-bar", "react-native-svg"]) {
    jest.doMock(require.resolve(name, { paths }), () => ({}));
  }
  jest.doMock("expo-constants", () => ({ __esModule: true, default: {} }));
  jest.doMock("expo-crypto", () => ({
    CryptoDigestAlgorithm: { SHA256: "SHA-256" }, digestStringAsync: async () => "a".repeat(64),
  }));
  jest.doMock("expo-network", () => ({
    getNetworkStateAsync: async () => ({ isConnected: true, isInternetReachable: true }),
    addNetworkStateListener: () => ({ remove: jest.fn() }),
  }));
  jest.doMock("react-native-safe-area-context", () => ({ SafeAreaProvider: ({ children }: React.PropsWithChildren) => children }));
  jest.doMock("../../../apps/fieldops/src/mobile-v2-icon", () => ({ FxIcon: () => null }));
  jest.doMock("../../../apps/fieldops/src/mobile-background-location", () => ({ stopBackgroundLocationTracking: jest.fn() }));
  jest.doMock("../../../apps/fieldops/src/mobile-crash-reporting", () => ({ setMobileCrashReportingUser: jest.fn() }));
  jest.doMock("../../../apps/fieldops/src/mobile-storage", () => ({ createFieldOpsStorage: () => ({}) }));
  jest.doMock(rpc, () => {
    const actual = jest.requireActual(rpc) as typeof import("../../../apps/fieldops/src/mobile-v2-rpc-hooks");
    return { ...actual, useFieldopsPickupsRpc: () => actual.useFieldopsPickupsRpc({ fallback: [pickup] }) };
  });
  jest.doMock(theme, () => {
    const actual = jest.requireActual(theme) as typeof import("../../../apps/fieldops/src/mobile-v2-theme-context");
    return {
      ...actual,
      MobileV2ThemeProvider: ({ storage, children }: MobileV2ThemeProviderProps) => (
        <actual.MobileV2ThemeProvider storage={storage} initialPrefs={{
          ...MOBILE_V2_DEFAULT_DISPLAY_PREFS, locale, direction: localeDirectionDefault(locale),
        }}>
          <PickupOverlay>{children}</PickupOverlay>
        </actual.MobileV2ThemeProvider>
      ),
    };
  });
});

test.each([
  ["en-SA", "ltr", "Pickup handoff", "Who received the pickup?", "Outbox: 3", "8", "Pickup not ready", "Pickup saved, 8 of 8"],
  ["ar-SA", "rtl", "تسليم الاستلام", "من استلم الشحنة؟", "صندوق الصادر: \u2068٣\u2069", "٨", "الاستلام غير جاهز", "حُفظ الاستلام، \u2068٨\u2069 من \u2068٨\u2069"],
] as const)("pickup forms and confirmation in %s", async (language, dir, title, contact, count, qty, reason, toast) => {
  locale = language;
  const { MobileV2PreviewScreen } = require(preview) as typeof import("../../../apps/fieldops/src/mobile-v2-preview-screen");
  const view = render(<MobileV2PreviewScreen />);
  const tasks = propsOf<{ onTaskPress(task: object): void }>("MobileV2TasksScreen");
  act(() => tasks.onTaskPress({ type: "pickup", task_id: "pickup:" + pickup.id, code: pickup.wb, meta: {} }));
  const details = () => propsOf<{ onConfirm(): void; onFail(): void }>("MobileV2PickupDetailScreen");
  const message = () => propsOf<{ toast: { message: string } }>("ScreenShell").toast.message;
  expect(message()).toBe(dir === "rtl" ? "جارٍ فتح الاستلام \u2068WB-RYD-7741\u2069" : "Opening pickup WB-RYD-7741");

  act(() => details().onFail());
  expect(screen.getByText(reason).closest("[lang]")?.getAttribute("dir")).toBe(dir);
  fireEvent.click(screen.getByTestId("mobile-action-composer-close"));
  act(() => details().onConfirm());
  expect(form?.props.style).toMatchObject({ direction: dir });
  expect(screen.getByText(title).closest("[lang]")?.getAttribute("dir")).toBe(dir);
  expect(screen.getByText(count)).toBeTruthy();
  expect(screen.getByPlaceholderText(contact)).toBeTruthy();
  expect(screen.getByDisplayValue(qty)).toBeTruthy();
  fireEvent.click(screen.getByTestId("mobile-action-composer-queue"));
  await waitFor(() => expect(message()).toBe(toast));
  view.unmount();
});
