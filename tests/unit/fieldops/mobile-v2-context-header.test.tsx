/** @jest-environment jsdom */
// #3006: the production FieldOps shell keeps tenant, connectivity, policy
// readiness, and support context visible for field-execution roles only.

import * as React from "react";
import { fireEvent, render, screen } from "@testing-library/react";

jest.mock("react-native", () => jest.requireActual("react-native-web"));
jest.mock("react-native-svg", () => {
  const ReactActual = jest.requireActual("react");
  const Primitive = (props: Record<string, unknown>) =>
    ReactActual.createElement("span", props);
  return {
    __esModule: true,
    default: Primitive,
    Circle: Primitive,
    Path: Primitive,
    Rect: Primitive,
  };
});
jest.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));

import {
  isMobileV2DriverContextRole,
  MobileV2ContextHeader,
  resolveMobileV2ContextOrganizationName,
  resolveMobileV2PolicyNoticeCode,
  ScreenShell,
} from "../../../apps/fieldops/src/mobile-v2-shell";
import { getStrings } from "../../../apps/fieldops/src/i18n";
import { MobileV2ThemeProvider } from "../../../apps/fieldops/src/mobile-v2-theme-context";

describe("FieldOps V2 context header (#3006)", () => {
  test.each([
    ["driver", true],
    [" Rider ", true],
    ["loader", true],
    ["supervisor", false],
    ["unknown", false],
    [null, false],
  ])("allows only field-execution role %p: %p", (role, expected) => {
    expect(isMobileV2DriverContextRole(role)).toBe(expected);
  });

  test("reads only allow-listed policy notice codes from row values", () => {
    expect(
      resolveMobileV2PolicyNoticeCode({
        value: { notice_code: " POLICY_UPDATED " },
      }),
    ).toBe("policy_updated");
    expect(
      resolveMobileV2PolicyNoticeCode({ notice_code: "policy_unavailable" }),
    ).toBe("policy_unavailable");
    expect(
      resolveMobileV2PolicyNoticeCode({
        value: { notice_code: "show_everything" },
      }),
    ).toBeNull();
    expect(
      resolveMobileV2PolicyNoticeCode({
        value: { notice_code: "toString" },
      }),
    ).toBeNull();
    expect(resolveMobileV2PolicyNoticeCode(null)).toBeNull();
  });

  test("prefers a non-empty brand and bounds untrusted organization labels", () => {
    const strings = getStrings("en");
    expect(
      resolveMobileV2ContextOrganizationName(
        { brandName: "  FastFleet  ", organizationName: "Acme" },
        strings,
      ),
    ).toBe("FastFleet");
    expect(
      resolveMobileV2ContextOrganizationName(
        { organizationName: "   " },
        strings,
      ),
    ).toBe(strings.shell.organizationFallback);
    expect(
      resolveMobileV2ContextOrganizationName(
        { organizationName: "x".repeat(90) },
        strings,
      ),
    ).toBe(`${"x".repeat(79)}…`);
  });

  test("renders driver context, policy state, connectivity, and support action", () => {
    const onSupport = jest.fn();
    const view = render(
      <MobileV2ThemeProvider
        initialPrefs={{
          theme: "hivis",
          locale: "en",
          direction: "ltr",
          density: "comfortable",
        }}
      >
        <ScreenShell
          title="Today"
          contextHeader={{
            organizationName: "Acme Logistics",
            role: "driver",
            online: false,
            policyNoticeCode: "policy_unavailable",
            onSupport,
          }}
        >
          <div>Screen content</div>
        </ScreenShell>
      </MobileV2ThemeProvider>,
    );

    expect(screen.getByTestId("mobile-v2-context-header")).toBeTruthy();
    expect(screen.getByTestId("mobile-v2-context-brand").textContent).toContain(
      "Acme Logistics",
    );
    expect(
      screen
        .getByTestId("mobile-v2-context-connectivity")
        .getAttribute("aria-label"),
    ).toBe("Offline");
    expect(
      screen.getByTestId("mobile-v2-context-policy").textContent,
    ).toContain("Policy context is unavailable");
    fireEvent.click(screen.getByRole("button", { name: "Contact support" }));
    expect(onSupport).toHaveBeenCalledTimes(1);

    view.rerender(
      <MobileV2ThemeProvider
        initialPrefs={{
          theme: "hivis",
          locale: "en",
          direction: "ltr",
          density: "comfortable",
        }}
      >
        <ScreenShell
          title="Today"
          contextHeader={{
            organizationName: "Acme Logistics",
            role: "supervisor",
            online: true,
          }}
        >
          <div>Screen content</div>
        </ScreenShell>
      </MobileV2ThemeProvider>,
    );
    expect(screen.queryByTestId("mobile-v2-context-header")).toBeNull();
  });

  test("localizes the header and keeps the layout direction in Arabic", () => {
    render(
      <MobileV2ThemeProvider
        initialPrefs={{
          theme: "hivis",
          locale: "ar",
          direction: "rtl",
          density: "comfortable",
        }}
      >
        <MobileV2ContextHeader
          organizationName="شركة التوصيل"
          role="rider"
          online
          policyNoticeCode="policy_updated"
        />
      </MobileV2ThemeProvider>,
    );

    expect(screen.getByTestId("mobile-v2-context-brand").textContent).toContain(
      "شركة التوصيل",
    );
    expect(
      screen
        .getByTestId("mobile-v2-context-connectivity")
        .getAttribute("aria-label"),
    ).toBe("متصل");
    expect(
      screen.getByTestId("mobile-v2-context-policy").textContent,
    ).toContain("تم تحديث السياسة");
    expect(
      (screen.getByTestId("mobile-v2-context-header") as HTMLElement).style
        .direction,
    ).toBe("rtl");
    expect(screen.queryByRole("button", { name: "التواصل مع الدعم" })).toBeNull();
  });

  test("prefers brandName and omits policy banner when no policy notice is active", () => {
    render(
      <MobileV2ThemeProvider
        initialPrefs={{
          theme: "hivis",
          locale: "en",
          direction: "ltr",
          density: "comfortable",
        }}
      >
        <MobileV2ContextHeader
          brandName="FastFleet Express"
          organizationName="Acme Logistics"
          role="loader"
          online
        />
      </MobileV2ThemeProvider>,
    );

    expect(screen.getByTestId("mobile-v2-context-brand").textContent).toContain(
      "FastFleet Express",
    );
    expect(
      screen
        .getByTestId("mobile-v2-context-connectivity")
        .getAttribute("aria-label"),
    ).toBe("Online");
    expect(screen.queryByTestId("mobile-v2-context-policy")).toBeNull();
    expect(screen.queryByRole("button", { name: "Contact support" })).toBeNull();
  });
});
