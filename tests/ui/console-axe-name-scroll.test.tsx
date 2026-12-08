// #2213: signed-in legacy Console pages pass axe label-content-name-mismatch (WCAG 2.5.3) and
// scrollable-region-focusable (WCAG 2.1.1). Each control's accessible name contains its visible text, and each
// box that can scroll content without a focusable control is a named, focusable region, in English and Arabic.
import * as fs from "fs";
import * as path from "path";
import * as React from "react";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { AppShell } from "../../packages/ui/src/app-shell";
import { ErrorState } from "../../packages/ui/src/error-state";
import { focusRingClasses } from "../../packages/ui/src/form-classes";
import { createUiTranslator } from "../../packages/ui/src/i18n";
import { NavigationNext } from "../../packages/ui/src/navigation-next";
import { RoleCatalog } from "../../packages/ui/src/access-policy/role-catalog";
import type { AccessPolicyTranslator } from "../../packages/ui/src/access-policy/types";
import { renderWithIntl } from "./test-utils";

let mockLocale = "en";
jest.mock("@masarx/config", () => ({
  ...jest.requireActual("@masarx/config"),
  getPublicConfig: () => ({ locale: mockLocale }),
}));
jest.mock("next/navigation", () => ({
  usePathname: () => "/access",
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("next/link", () => ({
  __esModule: true,
  default: ({ href, children, ...props }: { href: string; children: React.ReactNode }) =>
    React.createElement("a", { href, ...props }, children),
}));
jest.mock("../../packages/ui/src/command-registry-client", () => ({
  useCommandRegistry: () => ({ data: [], isLoading: false }),
}));
jest.mock("../../packages/ui/src/read-registry-client", () => ({
  useReadRegistry: () => ({ data: null, isLoading: false }),
}));

const LOCALES = ["en", "ar"] as const;
const sections = [
  { id: "access", label: "Access", items: [{ id: "access-overview", label: "Access overview", href: "/access" }] },
];

beforeEach(() => {
  localStorage.clear();
});

// The text a sighted user reads inside the element: every text node outside aria-hidden subtrees.
function visibleTexts(element: Element) {
  const texts: string[] = [];
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.parentElement?.closest('[aria-hidden="true"], [aria-hidden=""]')) continue;
    const text = (node.textContent ?? "").replace(/\s+/g, " ").trim();
    if (text) texts.push(text);
  }
  return texts;
}

// Every named button with visible text carries that text in its accessible name.
function expectButtonNamesContainVisibleText(container: HTMLElement) {
  const names = new Map<Element, string>();
  within(container).getAllByRole("button", {
    name: (name, element) => {
      names.set(element, name);
      return true;
    },
  });
  let checked = 0;
  for (const [element, name] of names) {
    for (const text of visibleTexts(element)) {
      checked += 1;
      expect({ button: element.getAttribute("data-testid"), name }).toEqual({
        button: element.getAttribute("data-testid"),
        name: expect.stringContaining(text),
      });
    }
  }
  expect(checked).toBeGreaterThan(0);
}

function expectFocusableRegion(name: string) {
  const region = screen.getByRole("region", { name });
  expect(region.tabIndex).toBe(0);
  expect(region.getAttribute("tabindex")).toBe("0");
  const classes = Array.from(region.classList);
  for (const token of focusRingClasses.split(" ")) expect(classes).toContain(token);
  region.focus();
  expect(region).toHaveFocus();
  return region;
}

describe.each(LOCALES)("legacy Console accessible names and scroll regions (%s)", (locale) => {
  const nav = createUiTranslator("ui.navigation", { locale });

  beforeEach(() => {
    mockLocale = locale;
  });

  test("the shared navigation search button is named by its visible text", () => {
    const { container } = renderWithIntl(
      <NavigationNext sections={sections} appKey="console" userId="user-1" capabilities={["*"]} scopeType="tenant" />,
      { locale }
    );
    const button = screen.getByTestId("console-navigation-command-palette");
    expect(button).not.toHaveAttribute("aria-label");
    expect(visibleTexts(button)[0]).toBe(nav("searchPlaceholder"));
    const named = screen.getAllByRole("button", { name: (name) => name.startsWith(nav("searchPlaceholder")) });
    expect(named).toContain(button);
    expectButtonNamesContainVisibleText(container);
  });

  test("every shared shell button name contains its visible label", () => {
    const { container } = render(
      <AppShell appName="Console" appKey="console" layout="contained">
        <div>Page</div>
      </AppShell>
    );
    const mobileOpen = screen.getByTestId("console-app-shell-mobile-open");
    expect(visibleTexts(mobileOpen)).toEqual([nav("openMobileLabel")]);
    expect(nav("openMobileAria").startsWith(nav("openMobileLabel"))).toBe(true);
    expectButtonNamesContainVisibleText(container);
  });

  test("the role capability list scrolls as a named, focusable region when every checkbox is disabled", () => {
    const t = createUiTranslator("ui.accessPolicyEditor", { locale }) as unknown as AccessPolicyTranslator;
    const noop = jest.fn();
    render(
      <RoleCatalog
        t={t}
        roles={[{ key: "ops_admin", label: "Ops admin", capability_keys: ["*"] }]}
        capabilities={Array.from({ length: 30 }, (_, index) => ({ key: `capability_${index}.read`, label: `Capability ${index}` }))}
        selectedRoleKey="ops_admin"
        onSelectRole={noop}
        roleFilter=""
        onRoleFilterChange={noop}
        capabilityFilter=""
        onCapabilityFilterChange={noop}
        newRoleKey=""
        onNewRoleKeyChange={noop}
        newRoleLabel=""
        onNewRoleLabelChange={noop}
        newRoleDescription=""
        onNewRoleDescriptionChange={noop}
        roleError={null}
        onAddRole={noop}
        onUpdateRole={noop}
        onRenameRole={noop}
        onToggleWildcard={noop}
        onToggleCapability={noop}
        onRemoveRole={noop}
      />
    );
    const region = expectFocusableRegion(t("roles.capabilities.title"));
    expect(region.className).toContain("overflow-auto");
    const boxes = within(region).getAllByRole("checkbox");
    expect(boxes.length).toBe(30);
    for (const box of boxes) expect(box).toBeDisabled();
  });

  test("error details scroll as a named, focusable region", () => {
    const t = createUiTranslator("ui.feedback.error", { locale });
    render(<ErrorState error={new Error("synthetic failure detail")} testId="console-error" />);
    fireEvent.click(screen.getByTestId("console-error-details-toggle"));
    const region = expectFocusableRegion(t("detailsRegion"));
    expect(region).toBe(screen.getByTestId("console-error-details-body"));
    expect(region.tagName).toBe("PRE");
  });
});

test("new region names come from both catalogs", () => {
  for (const [namespace, key] of [
    ["ui.feedback.error", "detailsRegion"],
    ["ui.webhookTester", "responseBodyLabel"],
    ["ui.labelDesigner.diff", "tableLabel"],
    ["ui.pickupOperations", "regions.failureAction"],
    ["ui.pickupOperations", "regions.pickupRequest"],
    ["ui.pickupOperations", "regions.pickupAssignment"],
  ] as const) {
    const en = createUiTranslator(namespace, { locale: "en" })(key);
    const ar = createUiTranslator(namespace, { locale: "ar" })(key);
    expect(en).not.toBe(key);
    expect(ar).not.toBe(key);
    expect(ar).not.toBe(en);
    expect(ar).toMatch(/[؀-ۿ]/);
  }
});

// A <pre> holds only text, and a plain data table holds no control, so either one that scrolls (down or sideways)
// must be a named, focusable region. The shared scrollRegionProps helper supplies role, tabIndex, aria-label and the
// focus ring, so a scroll box written with a literal className and no region role is an offender.
test("no shared UI component scrolls a <pre> or a table without the scroll-region props", () => {
  const root = path.join(__dirname, "../../packages/ui/src");
  const offenders: string[] = [];
  const scrolls = (className: string) => className.split(/\s+/).some((name) => /^overflow(-[xy])?-auto$/.test(name));
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".tsx") && !entry.name.endsWith(".stories.tsx")) {
        const source = fs.readFileSync(full, "utf8");
        const file = path.relative(root, full);
        for (const match of source.matchAll(/<pre\b([^>]*?)className="([^"]*)"([^>]*)>/g)) {
          if (scrolls(match[2]) && !/role="region"/.test(match[1] + match[3])) offenders.push(`${file}: <pre ${match[2]}>`);
        }
        for (const match of source.matchAll(/<div\b([^>]*?)className="([^"]*)"([^>]*)>\s*<table\b/g)) {
          if (scrolls(match[2]) && !/role="region"/.test(match[1] + match[3])) offenders.push(`${file}: <div ${match[2]}><table>`);
        }
      }
    }
  };
  walk(root);
  expect(offenders).toEqual([]);
});
