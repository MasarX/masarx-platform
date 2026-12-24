import { expect, test } from "@playwright/test";
import ar from "../../packages/config/messages/ar.json";
import en from "../../packages/config/messages/en.json";
import { captureRouteEvidence, readServedAppSha } from "./utils/evidence";
import {
  CONSOLE_AUTH_GATE,
  CONSOLE_SIGNED_IN_SHELL,
  readSweepAccount,
  strictConsoleSignIn,
} from "./utils/strict-console-sign-in";

test.use({ trace: "off", screenshot: "off", video: "off" });

const rotation = process.env.SWEEP_CONSOLE_ROTATION === "1";
const locale = process.env.SWEEP_LOCALE === "ar" ? "ar" : "en";
const { ui } = locale === "ar" ? ar : en;
const dashboardTitle = "finance viewer can open the Console Dashboard";

test(locale === "ar" ? dashboardTitle + " (ar)" : dashboardTitle, async ({ context }) => {
  const role = "finance_viewer";
  const route = "/";
  const servedSha = readServedAppSha("console");
  const page = await strictConsoleSignIn(context, role, route);
  const failure = "ROUTE_ASSERTION_FAILED/dashboard";
  const ready = page.getByTestId("console-dashboard-ready");
  const heading = page.getByRole("main").getByRole("heading", { level: 1 });
  const blockingState = page
    .getByTestId(/^(console-(context-unavailable|dashboard-error)|route-error-page)$/)
    .or(page.locator('[role="status"][aria-busy="true"]'))
    .filter({ visible: true });

  try {
    await expect(page.getByTestId(CONSOLE_SIGNED_IN_SHELL), failure).toBeVisible();
    await expect(page.getByTestId(CONSOLE_AUTH_GATE), failure).toHaveCount(0);
    await expect(ready, failure).toBeVisible();
    await expect(blockingState, failure).toHaveCount(0);
    await expect(heading, failure).toBeVisible();
    await expect(page.getByTestId("console-dashboard-module-finance-settlements"), failure).toBeVisible();
    if (rotation) {
      await expect(page.locator("html"), failure).toHaveAttribute("lang", locale);
      await expect(heading, failure).toContainText(ui.dashboard.title.replace("{appLabel}", "").trim());
    }
  } catch {
    throw new Error(failure);
  }
  await captureRouteEvidence(page, heading, {
    role, route, servedSha,
    ...(rotation && { screenshotName: `1-dashboard-${locale}` }),
  });
});

const manualCreate = {
  ready: "console-shipment-manual-create-ready",
  enabled: "console-shipment-manual-create-submit",
  heading: ui.shipmentCreatePage.title,
};
const operatorRoutes = [
  { route: "/commands/shipments.create", capture: "17-commands-shipments-create", ...manualCreate },
  {
    route: "/operate/shipments",
    capture: "45-operate-shipments",
    ready: "console-operator-handoff-ready",
    detail: "console-operator-handoff-status-stepper",
    query: ["focus", "tracking_number"],
  },
  {
    route: "/operations/shipment-amend-cancel",
    capture: "55-operations-shipment-amend-cancel",
    ready: "console-shipment-amend-cancel-panel",
    enabled: "console-shipment-amend-cancel-modify-submit",
    heading: ui.shipmentAmendCancel.pageTitle,
    query: ["shipment_id", "id"],
  },
  { route: "/resources/shipments/new", capture: "62-resources-shipments-new", ...manualCreate },
] as const;

if (rotation) {
  for (const target of operatorRoutes) {
    test(`operator can open ${target.route} (${locale})`, async ({ context }) => {
      const role = "ops_admin";
      const account = readSweepAccount(role);
      const failure = "ROUTE_ASSERTION_FAILED/" + target.capture;
      let destination: string = target.route;
      if ("query" in target) {
        const [param, field] = target.query;
        const value = account.shipment?.[field];
        if (typeof value !== "string" || !value) throw new Error(failure);
        destination += "?" + new URLSearchParams({ [param]: value });
      }

      const page = await strictConsoleSignIn(context, account, destination).catch(() => {
        throw new Error(failure);
      });
      const ready = page.getByTestId(target.ready);
      const heading = page.getByRole("main").getByRole("heading", { level: 1 });
      const blockingState = page.getByTestId(
        /^(?:console-(?:context-unavailable|unavailable|(?:shipment-manual-create|operator-handoff|shipment-amend-cancel)-(?:error|blocked|permissions|load-error))|route-error-page)$/,
      ).or(page.locator('[role="status"][aria-busy="true"]')).filter({ visible: true });
      try {
        await expect(page.getByTestId(CONSOLE_SIGNED_IN_SHELL), failure).toBeVisible();
        await expect(page.getByTestId(CONSOLE_AUTH_GATE), failure).toHaveCount(0);
        await expect(ready, failure).toBeVisible();
        await expect(blockingState, failure).toHaveCount(0);
        await expect(page.locator("html"), failure).toHaveAttribute("lang", locale);
        expect(new URL(page.url()).pathname, failure).toBe(target.route);
        await expect(heading, failure).toBeVisible();
        if ("heading" in target) await expect(heading, failure).toHaveText(target.heading);
        if ("enabled" in target) {
          const action = ready.getByTestId(target.enabled);
          await expect(action, failure).toBeVisible();
          await expect(action, failure).toBeEnabled();
        }
        if ("detail" in target) await expect(ready.getByTestId(target.detail), failure).toBeVisible();
      } catch {
        throw new Error(failure);
      }
      await captureRouteEvidence(page, heading, {
        role,
        route: target.route,
        servedSha: readServedAppSha("console"),
        screenshotName: `${target.capture}-${locale}`,
      });
    });
  }
}
