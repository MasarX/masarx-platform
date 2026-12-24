import * as React from "react";
import { render, screen } from "@testing-library/react";
import { AppShell } from "../../packages/ui/src/app-shell";
import { Breadcrumbs } from "../../packages/ui/src/breadcrumbs";
import { focusRingClasses } from "../../packages/ui/src/form-classes";
import { UiNavigationProvider } from "../../packages/ui/src/ui-navigation-context";

let mockLocale = "en";
let mockPathname = "/ops/shipments/SHP-1001";
jest.mock("@masarx/config", () => ({ ...jest.requireActual("@masarx/config"), getPublicConfig: () => ({ locale: mockLocale }) }));
jest.mock("next/navigation", () => ({ usePathname: () => mockPathname }));

const FOCUS_RING_TOKENS = focusRingClasses.split(/\s+/);

const sectionsByLocale = {
  en: [{ id: "ops", label: "Operations", items: [{ id: "shipments", label: "Shipments", href: "/ops/shipments" }] }],
  ar: [{ id: "ops", label: "العمليات", items: [{ id: "shipments", label: "الشحنات", href: "/ops/shipments" }] }],
};

const renderTrail = (locale: "en" | "ar" = "en") =>
  render(<Breadcrumbs appBasePath="" navigationSections={sectionsByLocale[locale]} />);

const renderShellTrail = (locale: "en" | "ar" = "en") =>
  render(
    <UiNavigationProvider basePath="" sections={sectionsByLocale[locale]}>
      <AppShell appName={locale === "ar" ? "لوحة التحكم" : "Console"}>
        <div>Child content</div>
      </AppShell>
    </UiNavigationProvider>
  );

const separators = (nav: HTMLElement) => Array.from(nav.querySelectorAll('[aria-hidden="true"]'));
const expectHiddenUnmirroredSlashes = (nav: HTMLElement) => {
  const slashes = Array.from(nav.querySelectorAll("li > span")).filter((span) => span.textContent?.trim() === "/");
  expect(slashes).toHaveLength(2);
  for (const slash of slashes) {
    expect(slash).toHaveAttribute("aria-hidden", "true");
    expect(slash.className).not.toMatch(/scale-x/);
  }
};

describe("Breadcrumbs copy and direction", () => {
  afterEach(() => {
    mockLocale = "en";
    mockPathname = "/ops/shipments/SHP-1001";
  });

  test("names the trail in Arabic, renders the section and ancestor link with focus ring, keeps unmirrored hidden slashes and preserves record id direction", () => {
    mockLocale = "ar";
    renderTrail("ar");
    const nav = screen.getByRole("navigation", { name: "مسار التنقل" });
    expect(nav).toHaveAttribute("data-testid", "app-shell-breadcrumbs");
    expect(screen.getByText("العمليات")).toHaveAttribute("dir", "auto");
    const ancestorLink = screen.getByRole("link", { name: "الشحنات" });
    expect(ancestorLink).toHaveAttribute("href", "/ops/shipments");
    expect(ancestorLink).toHaveAttribute("dir", "auto");
    expect(ancestorLink).toHaveClass(...FOCUS_RING_TOKENS);
    expectHiddenUnmirroredSlashes(nav);
    const current = screen.getByText("SHP-1001");
    expect(current).toHaveAttribute("aria-current", "page");
    expect(current).toHaveAttribute("dir", "auto");
  });

  test("keeps the English copy, ancestor link, and separator unchanged", () => {
    renderTrail("en");
    const nav = screen.getByRole("navigation", { name: "Breadcrumb" });
    expect(screen.getByText("Operations")).toHaveAttribute("dir", "auto");
    const ancestorLink = screen.getByRole("link", { name: "Shipments" });
    expect(ancestorLink).toHaveAttribute("href", "/ops/shipments");
    expect(ancestorLink).toHaveClass(...FOCUS_RING_TOKENS);
    expect(separators(nav).map((separator) => separator.textContent?.trim())).toEqual(["/", "/"]);
    expectHiddenUnmirroredSlashes(nav);
    const current = screen.getByText("SHP-1001");
    expect(current).toHaveAttribute("aria-current", "page");
    expect(current).toHaveAttribute("dir", "auto");
  });

  test.each([
    { locale: "ar" as const, navName: "مسار التنقل", sectionLabel: "العمليات", ancestorLabel: "الشحنات" },
    { locale: "en" as const, navName: "Breadcrumb", sectionLabel: "Operations", ancestorLabel: "Shipments" },
  ])("live AppShell renders the exact same shared Breadcrumbs component in $locale", ({ locale, navName, sectionLabel, ancestorLabel }) => {
    mockLocale = locale;
    const standalone = renderTrail(locale);
    const standaloneHtml = standalone.getByRole("navigation", { name: navName }).innerHTML;
    standalone.unmount();

    renderShellTrail(locale);
    const shellNav = screen.getByRole("navigation", { name: navName });
    expect(shellNav).toHaveAttribute("data-testid", "app-shell-breadcrumbs");
    expect(shellNav.innerHTML).toBe(standaloneHtml);
    expect(screen.getByText(sectionLabel)).toHaveAttribute("dir", "auto");
    expect(screen.getByRole("link", { name: ancestorLabel })).toHaveAttribute("href", "/ops/shipments");
    expectHiddenUnmirroredSlashes(shellNav);
    const current = screen.getByText("SHP-1001");
    expect(current).toHaveAttribute("aria-current", "page");
    expect(current).toHaveAttribute("dir", "auto");
  });

  test("supports custom className and testIdPrefix on standalone Breadcrumbs", () => {
    render(
      <Breadcrumbs
        appBasePath=""
        navigationSections={sectionsByLocale.en}
        className="custom-trail"
        testIdPrefix="console"
      />
    );
    const nav = screen.getByTestId("console-breadcrumb");
    expect(nav).toHaveClass("custom-trail");
    expect(screen.getByTestId("console-breadcrumb-0")).toHaveTextContent("Operations");
    expect(screen.getByTestId("console-breadcrumb-1")).toHaveTextContent("Shipments");
    expect(screen.getByTestId("console-breadcrumb-2")).toHaveTextContent("SHP-1001");
  });

  test.each([
    { locale: "ar" as const, segment: "new", expected: "جديد", ancestorLabel: "الشحنات" },
    { locale: "en" as const, segment: "new", expected: "New", ancestorLabel: "Shipments" },
    { locale: "ar" as const, segment: "invite", expected: "دعوة", ancestorLabel: "الشحنات" },
    { locale: "en" as const, segment: "invite", expected: "Invite", ancestorLabel: "Shipments" },
    { locale: "ar" as const, segment: "request", expected: "طلب", ancestorLabel: "الشحنات" },
    { locale: "en" as const, segment: "request", expected: "Request", ancestorLabel: "Shipments" },
  ])("localizes static tail segment /$segment in $locale", ({ locale, segment, expected, ancestorLabel }) => {
    mockLocale = locale;
    mockPathname = `/ops/shipments/${segment}`;
    renderTrail(locale);
    expect(screen.getByRole("link", { name: ancestorLabel })).toHaveAttribute("href", "/ops/shipments");
    const current = screen.getByText(expected);
    expect(current).toHaveAttribute("aria-current", "page");
    expect(current).toHaveAttribute("dir", "auto");
    if (locale === "ar") {
      expect(screen.queryByText(segment)).not.toBeInTheDocument();
    }
  });
});
