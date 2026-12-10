/** @jest-environment jsdom */
// #1760: the FieldOps More screen renders the active-role subtitle, role pills,
// and role-switch accessibility labels from strings.header.roles in the active
// language while still passing the canonical role key back to onSelectRole.
// #1288: the shared resolveFieldOpsWorkRoleLabel names them; an unlisted role reads as the translated fallback.
import * as React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

import { resolveFieldOpsWorkRoleLabel } from "../../../apps/fieldops/src/i18n";
import {
  MobileV2MoreScreen,
  type MobileV2MoreScreenProps,
} from "../../../apps/fieldops/src/mobile-v2-more-screen";
import { MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";

jest.mock("react-native", () => jest.requireActual("react-native-web"));
// The app code must share the renderer's React instance.
jest.mock(
  require.resolve("react", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops")] }),
  () => jest.requireActual("react"),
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
jest.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));

const theme = MOBILE_V2_THEMES.light;
const noop = () => undefined;

function buildProps(overrides?: Partial<MobileV2MoreScreenProps>): MobileV2MoreScreenProps {
  return {
    theme,
    locale: "ar-SA",
    timeZone: null,
    activeThemeKey: "light",
    availableThemeKeys: ["light"],
    onSelectTheme: noop,
    activeRole: "loader",
    availableRoles: ["loader", "driver", "rider", "supervisor"],
    onSelectRole: noop,
    capabilities: [],
    online: true,
    outbox: [],
    userName: "سائق تجريبي",
    userBadge: "TEST-042",
    ...overrides,
  };
}

function collectVisibleTextAndAriaLabels(): string[] {
  const values: string[] = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    values.push(node.textContent ?? "");
  }
  for (const el of Array.from(document.body.querySelectorAll("[aria-label]"))) {
    values.push(el.getAttribute("aria-label") ?? "");
  }
  return values;
}

afterEach(cleanup);

describe("resolveFieldOpsWorkRoleLabel (#1760, #1288)", () => {
  test.each([
    ["driver", "Driver", "سائق"],
    ["loader", "Loader", "محمّل"],
    ["rider", "Rider", "مندوب دراجة"],
    ["supervisor", "Supervisor", "مشرف"],
    ["LOADER", "Loader", "محمّل"],
  ] as const)("maps canonical role %s to catalog labels in EN and AR", (role, expectedEn, expectedAr) => {
    expect(resolveFieldOpsWorkRoleLabel(role, "en")).toBe(expectedEn);
    expect(resolveFieldOpsWorkRoleLabel(role, "ar")).toBe(expectedAr);
  });

  test("falls back to the translated fallback for unknown, already-localized, or prototype keys", () => {
    expect(resolveFieldOpsWorkRoleLabel("custom_role", "ar")).toBe("عضو الفريق");
    expect(resolveFieldOpsWorkRoleLabel("سائق", "ar")).toBe("عضو الفريق");
    expect(resolveFieldOpsWorkRoleLabel("toString", "en")).toBe("Team member");
    expect(resolveFieldOpsWorkRoleLabel("constructor", "ar")).toBe("عضو الفريق");
  });
});

describe("MobileV2MoreScreen role localization (#1760)", () => {
  test.each(["ar", "ar-SA", "ar-AE"] as const)(
    "renders Arabic role chips, bidi-isolated badge subtitle, and Arabic switch-role a11y labels in %s with zero English role text",
    (locale) => {
      const onSelectRole = jest.fn();
      render(React.createElement(MobileV2MoreScreen, buildProps({ locale, onSelectRole })));

      // #2143: the Latin badge renders in its own monospace run, so match the line's full text.
      expect(screen.getByText((own, el) => own !== "" && el?.textContent === "\u2068TEST-042\u2069 · محمّل")).toBeTruthy();

      const loaderButton = screen.getByRole("button", { name: "التبديل إلى محمّل" });
      const driverButton = screen.getByRole("button", { name: "التبديل إلى سائق" });
      const riderButton = screen.getByRole("button", { name: "التبديل إلى مندوب دراجة" });
      const supervisorButton = screen.getByRole("button", { name: "التبديل إلى مشرف" });

      expect(loaderButton.textContent).toBe("محمّل");
      expect(driverButton.textContent).toBe("سائق");
      expect(riderButton.textContent).toBe("مندوب دراجة");
      expect(supervisorButton.textContent).toBe("مشرف");

      fireEvent.click(supervisorButton);
      expect(onSelectRole).toHaveBeenCalledWith("supervisor");

      const allText = collectVisibleTextAndAriaLabels().join("\n");
      expect(allText).not.toMatch(/\b(loader|driver|rider|supervisor)\b/i);
    },
  );

  test.each(["en", "en-SA"] as const)(
    "keeps English role labels, plain badge subtitle, and exact switch-role a11y labels in %s",
    (locale) => {
      const onSelectRole = jest.fn();
      render(
        React.createElement(
          MobileV2MoreScreen,
          buildProps({
            locale,
            userName: "Test Loader",
            availableRoles: ["loader", "supervisor"],
            onSelectRole,
          }),
        ),
      );

      expect(screen.getByText("TEST-042 · Loader")).toBeTruthy();
      expect(screen.queryByText(/\u2068|\u2069/)).toBeNull();

      const loaderButton = screen.getByRole("button", { name: "Switch to Loader" });
      const supervisorButton = screen.getByRole("button", { name: "Switch to Supervisor" });
      expect(loaderButton.textContent).toBe("Loader");
      expect(supervisorButton.textContent).toBe("Supervisor");

      fireEvent.click(supervisorButton);
      expect(onSelectRole).toHaveBeenCalledWith("supervisor");
    },
  );
});
