import { render, screen } from "@testing-library/react";
import { AppShell } from "../../packages/ui/src/app-shell";
import { focusRingClasses } from "../../packages/ui/src/form-classes";
import { UiNavigationProvider } from "../../packages/ui/src/ui-navigation-context";
import { resolveTenantBranding } from "@masarx/config/tenant-branding";

const FOCUS_RING_TOKENS = focusRingClasses.split(/\s+/);

let mockPathname = "/resources/shipments";

jest.mock("next/navigation", () => ({
  usePathname: () => mockPathname,
}));

afterEach(() => {
  mockPathname = "/resources/shipments";
});

test("app shell exposes a skip-to-content link", () => {
  render(
    <AppShell appName="Console">
      <div>Child content</div>
    </AppShell>
  );

  const skipLink = screen.getByText("Skip to content");
  expect(skipLink).toHaveAttribute("href", "#main-content");
  expect(skipLink).toHaveClass("sr-only", "focus:not-sr-only", "focus:z-50");
});

test("app shell anchors the main content target", () => {
  render(
    <AppShell appName="Console">
      <div>Child content</div>
    </AppShell>
  );

  const main = screen.getByRole("main");
  expect(main).toHaveAttribute("id", "main-content");
  expect(main).toHaveAttribute("tabindex", "-1");
});

test("app shell defaults to contained layout", () => {
  const { container } = render(
    <AppShell appName="Console">
      <div>Child content</div>
    </AppShell>
  );
  const root = container.firstChild as HTMLElement;
  expect(root.style.getPropertyValue("--ui-layout-max-width")).toBe("1200px");
});

test("app shell applies contained layout when enabled", () => {
  const { container } = render(
    <AppShell appName="Console" layout="contained" layoutMaxWidth="64rem">
      <div>Child content</div>
    </AppShell>
  );
  const root = container.firstChild as HTMLElement;
  expect(root.style.getPropertyValue("--ui-layout-max-width")).toBe("64rem");
});

test("app shell applies full-width layout when requested", () => {
  const { container } = render(
    <AppShell appName="Console" layout="full" layoutMaxWidth="64rem">
      <div>Child content</div>
    </AppShell>
  );
  const root = container.firstChild as HTMLElement;
  expect(root.style.getPropertyValue("--ui-layout-max-width")).toBe("100%");
});

test.each(["en", "ar"] as const)("legacy shell applies scoped branding tokens and logo in %s", (locale) => {
  const branding = resolveTenantBranding({ organizationId: locale === "en" ? "org-a" : "org-b", name: locale === "en" ? "A Logistics" : "شركة باء", logoUrl: `https://cdn.example.test/${locale}.svg`, primaryColor: "#123456", accentColor: "#0f766e", locale });
  const { container } = render(<div dir={locale === "ar" ? "rtl" : "ltr"}><AppShell appName="Console" branding={branding}><div>Content</div></AppShell></div>);
  const root = (container.firstChild as HTMLElement).firstChild as HTMLElement;
  expect(root.style.getPropertyValue("--action")).toBe("#123456");
  expect(root.querySelector(`img[src="${branding.logoUrl}"]`)).toBeInTheDocument();
  expect(root.querySelector("svg")).toBeNull();
});

test("app shell shows breadcrumbs when navigation resolves", () => {
  render(
    <UiNavigationProvider
      basePath=""
      sections={[
        {
          id: "ops",
          label: "Operations",
          items: [
            {
              id: "shipments",
              label: "Shipments",
              href: "/resources/shipments",
            },
          ],
        },
      ]}
    >
      <AppShell appName="Console">
        <div>Child content</div>
      </AppShell>
    </UiNavigationProvider>
  );

  expect(
    screen.getByRole("navigation", { name: "Breadcrumb" })
  ).toHaveTextContent("Operations");
  expect(screen.getByText("Shipments")).toBeInTheDocument();
});

test("app shell shows breadcrumbs when base path is unsafe", () => {
  render(
    <UiNavigationProvider
      basePath="//portal"
      sections={[
        {
          id: "ops",
          label: "Operations",
          items: [
            {
              id: "shipments",
              label: "Shipments",
              href: "/resources/shipments",
            },
          ],
        },
      ]}
    >
      <AppShell appName="Console">
        <div>Child content</div>
      </AppShell>
    </UiNavigationProvider>
  );

  expect(
    screen.getByRole("navigation", { name: "Breadcrumb" })
  ).toHaveTextContent("Operations");
  expect(screen.getByText("Shipments")).toBeInTheDocument();
});

test("app shell breadcrumbs mark the active item as current page with dir=auto", () => {
  render(
    <UiNavigationProvider
      basePath=""
      sections={[
        {
          id: "ops",
          label: "Operations",
          items: [
            {
              id: "shipments",
              label: "Shipments",
              href: "/resources/shipments",
            },
          ],
        },
      ]}
    >
      <AppShell appName="Console">
        <div>Child content</div>
      </AppShell>
    </UiNavigationProvider>
  );

  const nav = screen.getByRole("navigation", { name: "Breadcrumb" });
  expect(nav).toHaveAttribute("data-testid", "app-shell-breadcrumbs");
  expect(screen.getByText("Operations")).toHaveAttribute("dir", "auto");
  const current = screen.getByText("Shipments");
  expect(current).toHaveAttribute("aria-current", "page");
  expect(current).toHaveAttribute("dir", "auto");
});

test("app shell breadcrumbs resolve nested trails, format UUID tail segments, and guard malformed segments", () => {
  mockPathname =
    "/resources/shipments/active/550e8400-e29b-41d4-a716-446655440000/%E0%A4%A";

  render(
    <UiNavigationProvider
      basePath=""
      sections={[
        {
          id: "ops",
          label: "Operations",
          items: [
            {
              id: "shipments",
              label: "Shipments",
              href: "/resources/shipments",
              items: [
                {
                  id: "active",
                  label: "Active",
                  href: "/resources/shipments/active",
                },
              ],
            },
          ],
        },
      ]}
    >
      <AppShell appName="Console">
        <div>Child content</div>
      </AppShell>
    </UiNavigationProvider>
  );

  const shipmentsLink = screen.getByRole("link", { name: "Shipments" });
  expect(shipmentsLink).toHaveAttribute("href", "/resources/shipments");
  expect(shipmentsLink).toHaveClass(...FOCUS_RING_TOKENS);

  const activeLink = screen.getByRole("link", { name: "Active" });
  expect(activeLink).toHaveAttribute("href", "/resources/shipments/active");
  expect(activeLink).toHaveClass(...FOCUS_RING_TOKENS);

  const refLink = screen.getByRole("link", { name: "REF-550E0000" });
  expect(refLink).toHaveAttribute(
    "href",
    "/resources/shipments/active/550e8400-e29b-41d4-a716-446655440000"
  );
  expect(refLink).toHaveAttribute("dir", "auto");

  const current = screen.getByText("%E0%A4%A");
  expect(current).toHaveAttribute("aria-current", "page");
  expect(current).toHaveAttribute("dir", "auto");
});
