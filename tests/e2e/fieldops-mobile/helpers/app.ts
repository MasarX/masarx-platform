import { expect, type Locator, type Page } from "@playwright/test";

import { EN_STRINGS } from "../../../../apps/fieldops/src/i18n";

// Shared helpers for the FieldOps mobile web suite.
//
// The suite drives the FieldOps V2 shell that main ships: `PreviewBody` in
// apps/fieldops/src/mobile-v2-preview-screen.tsx. After sign-in, App.tsx mounts
// it as `MobileV2NativeShell` with a live Supabase client. The `?v2=preview`
// entry mounts the same body with no client, so each read resolves to its
// fixture and the suite needs no backend or account. Password sign-in and the
// signed-in reads and writes are proven by the hosted driver journey in
// tests/fieldops-e2e/fieldops-driver-smoke.spec.ts.

export const SHELL_URL = "/?v2=preview";
export const BOOT_TIMEOUT_MS = 60_000;
export const STRINGS = EN_STRINGS;

// The driver's bottom tabs in order: the shell's driver tab preference
// (resolveBottomTabs, five tabs) over the registered preview navigation.
export const DRIVER_TABS = ["Tasks", "Route", "End of route", "Trips", "More"] as const;
export type DriverTab = (typeof DRIVER_TABS)[number];

export function menuButton(page: Page): Locator {
  return page.getByRole("button", { name: STRINGS.shell.openMenu, exact: true });
}

// The app bar is the shell heading (FxAppBar) that holds the menu button. Tab
// root screens show the menu button; sub-screens show Back instead.
export function appBar(page: Page): Locator {
  return page.getByRole("heading").filter({ has: menuButton(page) });
}

export function tab(page: Page, label: DriverTab): Locator {
  return page.getByRole("tab", { name: label, exact: true });
}

export function drawerLink(page: Page, label: string): Locator {
  return page.getByRole("link", { name: label, exact: true });
}

// One marker per driver tab. Each is rendered only while its screen is open.
export const TAB_SCREENS: Readonly<Record<DriverTab, (page: Page) => Locator>> = {
  Tasks: (page) => page.getByRole("textbox", { name: STRINGS.tasksScreen.searchLabel, exact: true }),
  Route: (page) => page.getByRole("textbox", { name: STRINGS.route.searchLabel, exact: true }),
  "End of route": (page) => appBar(page).getByText(STRINGS.shell.screenTitles.eor, { exact: true }),
  Trips: (page) => page.getByRole("textbox", { name: STRINGS.trips.searchLabel, exact: true }),
  More: (page) => appBar(page).getByText(STRINGS.more.title, { exact: true }),
};

// Opens the V2 shell on its default Tasks tab.
export async function openShell(page: Page): Promise<void> {
  await page.goto(SHELL_URL, { waitUntil: "domcontentloaded" });
  await expect(page.getByRole("tablist"), "the V2 shell tab bar mounts").toBeVisible({ timeout: BOOT_TIMEOUT_MS });
  await expect(TAB_SCREENS.Tasks(page), "the V2 shell opens on Tasks").toBeVisible();
}

// Asserts that the active tab's screen is open and no other tab's screen is.
export async function expectOnlyScreen(page: Page, active: DriverTab, context: string): Promise<void> {
  await expect(TAB_SCREENS[active](page), `${context}: the ${active} screen is open`).toBeVisible();
  for (const other of DRIVER_TABS) {
    if (other === active) continue;
    await expect(TAB_SCREENS[other](page), `${context}: the ${other} screen is not shown`).toHaveCount(0);
  }
}

// Matches a catalog template. Named values are literal; other placeholders match any text.
export function templatePattern(template: string, values: Readonly<Record<string, string>> = {}): RegExp {
  const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const body = template
    .split(/(\{[a-zA-Z]+\})/)
    .map((part) => {
      const name = /^\{([a-zA-Z]+)\}$/.exec(part)?.[1];
      if (name === undefined) return escape(part);
      return Object.hasOwn(values, name) ? escape(values[name]) : ".+";
    })
    .join("");
  return new RegExp(`^${body}$`);
}

// Collects console errors for a test run and asserts none leaked. Returns a
// teardown that should be invoked at the end of the test.
export function expectNoConsoleErrors(page: Page) {
  const errors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() !== "error") return;
    const text = msg.text();
    // Expo web logs React Native deprecation and dev-only warnings that are not
    // relevant for behavioural testing.
    if (/\[expo-\w+\] .* deprecated/i.test(text)) return;
    if (/Warning: (?:A future version of React|componentWillReceiveProps)/i.test(text)) return;
    if (/Download the React DevTools/i.test(text)) return;
    if (/react-native-web[\s\S]*unknown accessibility/i.test(text)) return;
    // 4xx resource responses are legitimate server responses (missing optional
    // assets and similar), not app errors.
    if (/Failed to load resource:.*status of (4\d\d)/i.test(text)) return;
    errors.push(text);
  });
  page.on("pageerror", (err) => {
    errors.push(`pageerror: ${err?.message ?? String(err)}`);
  });
  return () => {
    expect(
      errors,
      `No console errors should be logged during test (found ${errors.length}).\n${errors.slice(0, 5).join("\n---\n")}`,
    ).toHaveLength(0);
  };
}

// Asserts the rendered box meets the 44x44 CSS px tap-target baseline
// (WCAG 2.5.5; apps/fieldops/src/mobile-a11y-audit.ts uses the same minimum).
export async function expectMinTapTarget(
  locator: Locator,
  minSize = 44,
  description = "interactive element",
): Promise<void> {
  const box = await locator.boundingBox();
  expect(
    box,
    `${description} should have a measurable bounding box (not detached/hidden)`,
  ).not.toBeNull();
  if (!box) return;
  expect(
    box.width,
    `${description} width should be >= ${minSize}px for accessibility`,
  ).toBeGreaterThanOrEqual(minSize - 0.5);
  expect(
    box.height,
    `${description} height should be >= ${minSize}px for accessibility`,
  ).toBeGreaterThanOrEqual(minSize - 0.5);
}
