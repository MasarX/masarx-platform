import { expect, test } from "@playwright/test";
import ar from "../../packages/config/messages/ar.json";
import en from "../../packages/config/messages/en.json";
import { captureRouteEvidence, readServedAppSha } from "./utils/evidence";
import {
  CONSOLE_AUTH_GATE,
  CONSOLE_SIGNED_IN_SHELL,
  strictConsoleSignIn,
} from "./utils/strict-console-sign-in";

test.use({ trace: "off", screenshot: "off", video: "off" });

const rotation = process.env.SWEEP_CONSOLE_ROTATION === "1";
const locale = process.env.SWEEP_LOCALE === "ar" ? "ar" : "en";
const { ui } = locale === "ar" ? ar : en;

const dispatch = {
  key: "dispatch",
  route: "/operations/routes",
  prefix: "console-route-operations",
  capture: "53-operations-routes",
  heading: ui.routeOperations.title,
};

const pickups = [
  {
    key: "pickup-waves", route: "/operations/pickups/waves", prefix: "console-pickup-waves",
    capture: "51-operations-pickups-waves", heading: ui.pickupWaves.title,
  },
  {
    key: "pickup-requests", route: "/operations/pickups/requests", prefix: "console-pickup-requests",
    capture: "50-operations-pickups-requests", heading: ui.pickupRequests.title,
  },
];

const title = "dispatcher can open the route workspace and review pickup ledgers";
test(locale === "ar" ? title + " (ar)" : title, async ({ context }) => {
  const role = "dispatcher";
  const servedSha = readServedAppSha("console");
  const page = await strictConsoleSignIn(context, role, dispatch.route);
  const origin = new URL(page.url()).origin;

  for (const { key, route, prefix, capture, heading } of [dispatch, ...pickups]) {
    const pickup = key !== dispatch.key;
    const failure = "ROUTE_ASSERTION_FAILED/" + key;
    const ready = page.getByTestId(prefix + "-ready");
    const assertedLocator = (pickup ? ready : page.getByRole("main")).getByRole("heading", { level: 1 });
    const blockingState = page
      .getByTestId(/^(console-context-unavailable|route-error-page)$/)
      .or(page.getByTestId(prefix + "-error"))
      .or(page.locator('[role="status"][aria-busy="true"]'))
      .filter({ visible: true });

    let ledgerState: "rows" | "empty" | undefined;
    try {
      if (pickup) await page.goto(new URL(route, origin).href, { waitUntil: "domcontentloaded" });
      await expect(page.getByTestId(CONSOLE_SIGNED_IN_SHELL), failure).toBeVisible();
      await expect(page.getByTestId(CONSOLE_AUTH_GATE), failure).toHaveCount(0);
      await expect(ready, failure).toBeVisible();
      await expect(blockingState, failure).toHaveCount(0);
      if (pickup) {
        await expect(ready.getByTestId(prefix + "-lookup-error"), failure).toBeHidden();
        await expect(ready.getByTestId(prefix + "-blocked"), failure).toBeVisible();
        await expect(ready.getByTestId(prefix + "-create-submit"), failure).toHaveCount(0);
        await expect(ready.getByTestId(prefix + "-error"), failure).toHaveCount(0);
        const rows = ready.getByRole("article", { includeHidden: true });
        const empty = ready.locator('[role="status"][aria-live="polite"]');
        const emptyCount = await empty.count();

        if (emptyCount === 0 && (await rows.filter({ visible: true }).count()) > 0) {
          ledgerState = "rows";
        } else if (emptyCount === 1 && (await rows.count()) === 0 && (await empty.isVisible())) {
          ledgerState = "empty";
        } else {
          throw new Error(failure);
        }
      }
      await expect(assertedLocator, failure).toBeVisible();
      if (rotation) {
        await expect(page.locator("html"), failure).toHaveAttribute("lang", locale);
        await expect(assertedLocator, failure).toHaveText(heading);
      }
    } catch {
      throw new Error(failure);
    }

    await captureRouteEvidence(page, assertedLocator, {
      role,
      route,
      servedSha,
      ...(ledgerState === undefined ? {} : { ledgerState }),
      ...(rotation && { screenshotName: `${capture}-${locale}` }),
    });
  }
});
