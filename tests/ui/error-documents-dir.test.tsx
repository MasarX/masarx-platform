import * as React from "react";
import { render } from "@testing-library/react";

const Passthrough = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>;
const getPublicConfig = jest.fn();
const getUiDefaults = jest.fn();

jest.mock("@masarx/ui", () => ({
  AppShell: Passthrough,
  PageContainer: Passthrough,
  PageHeader: () => null,
  Section: Passthrough,
}));

const ErrorStateMock = jest.fn(() => null);

jest.mock("@masarx/ui/client", () => ({
  AppShell: Passthrough,
  PageContainer: Passthrough,
  ErrorState: (props: unknown) => ErrorStateMock(props),
  reportClientError: jest.fn(),
}));

jest.mock("@masarx/config", () => ({ getPublicConfig, getUiDefaults }));

import { AppGlobalErrorPage } from "../../apps/shared/app-error";
import { MissingEnvNotice } from "../../apps/shared/missing-env";
import PortalGlobalError from "../../apps/portal/app/global-error";

jest.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: jest.fn() }),
}));

function rootWithLang(lang: string): Element | null {
  return document.querySelector(`[lang="${lang}"]`);
}

beforeEach(() => {
  ErrorStateMock.mockClear();
  document.cookie = "masarx-portal-locale=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/";
  document.documentElement.removeAttribute("lang");
  document.documentElement.removeAttribute("data-ui-locale");
  getUiDefaults.mockReturnValue({
    layout: { mode: "full", maxWidth: "1200px" },
    rtlLocales: ["ar"],
  });
});

describe("error and missing-configuration documents set dir from the locale", () => {
  test.each([
    ["ar-SA", "rtl"],
    ["en-US", "ltr"],
  ])("global error document for %s is %s", (locale, dir) => {
    getPublicConfig.mockReturnValue({ appName: "TestApp", locale });
    render(<AppGlobalErrorPage error={new Error("boom")} reset={jest.fn()} />);
    expect(rootWithLang(locale)).toHaveAttribute("dir", dir);
    expect(ErrorStateMock).toHaveBeenCalledWith(expect.objectContaining({ locale }));
  });

  test("global error document honors active Arabic document lang even when default config is en", () => {
    getPublicConfig.mockReturnValue({ appName: "TestApp", locale: "en" });
    document.documentElement.lang = "ar";
    render(<AppGlobalErrorPage error={new Error("boom")} reset={jest.fn()} />);
    expect(rootWithLang("ar")).toHaveAttribute("dir", "rtl");
    expect(ErrorStateMock).toHaveBeenCalledWith(expect.objectContaining({ locale: "ar" }));
  });

  test("portal global error honors Arabic user cookie with rtl direction even when default config is en", () => {
    getPublicConfig.mockReturnValue({ appName: "Portal", locale: "en" });
    document.cookie = "masarx-portal-locale=ar; path=/";
    render(<PortalGlobalError error={new Error("root crash")} reset={jest.fn()} />);
    expect(rootWithLang("ar")).toHaveAttribute("dir", "rtl");
    expect(document.body.textContent).toContain("تعذّر تحميل هذه الصفحة");
    expect(document.body.textContent).not.toContain("root crash");
  });

  test("portal global error ignores a malformed locale cookie instead of throwing URIError", () => {
    getPublicConfig.mockReturnValue({ appName: "Portal", locale: "en" });
    document.cookie = "masarx-portal-locale=%E0%A4%A; path=/";
    document.documentElement.lang = "ar";
    render(<PortalGlobalError error={new Error("root crash")} reset={jest.fn()} />);
    expect(rootWithLang("ar")).toHaveAttribute("dir", "rtl");
    expect(document.body.textContent).toContain("تعذّر تحميل هذه الصفحة");
  });

  test.each([
    ["ar", "rtl"],
    ["en", "ltr"],
  ])("missing-configuration document for %s is %s", (locale, dir) => {
    render(
      <MissingEnvNotice
        appName="TestApp"
        title="t"
        description="d"
        required="r"
        optional="o"
        errorLabel="e"
        locale={locale}
      />
    );
    expect(rootWithLang(locale)).toHaveAttribute("dir", dir);
  });
});
