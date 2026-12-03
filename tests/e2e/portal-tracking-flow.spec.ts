import { expect, test } from "@playwright/test";
import { captureRouteEvidence } from "./utils/evidence";
import { strictPortalSenderSignIn } from "./utils/strict-console-sign-in";

test.use({ trace: "off", screenshot: "off", video: "off" });

test("Portal sender tracks an owned shipment in Arabic", async ({ context }) => {
  const { page, reference, excludedReference } = await strictPortalSenderSignIn(context, "rows");
  if (!reference || !excludedReference) throw new Error("FIXTURE_UNAVAILABLE");
  const route = "/tracking";
  const input = page.getByTestId("portal-tracking-input");
  const result = page.getByTestId("portal-tracking-results-ready");
  const references = result.locator('[data-column-key="tracking_number"]');
  const readback = page.getByTestId("portal-tracking-query-readback");

  let assertion = "search-ready";
  try {
    await page.goto(new URL(route, page.url()).href, { waitUntil: "domcontentloaded" });
    await expect(page.getByTestId("ui-context-strip-sign-out")).toBeVisible();
    await expect(page.getByTestId("ui-context-strip-scope")).toContainText(/\bsender\b/);
    await expect(page.locator("html")).toHaveAttribute("lang", "ar");
    await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
    await expect(input).toBeEditable();

    assertion = "other-sender-result";
    await input.fill(excludedReference);
    await page.getByTestId("portal-tracking-submit").click();
    await expect(readback).toContainText(excludedReference);
    await expect(result).toBeVisible();
    await expect(references).toHaveCount(0);

    assertion = "own-result";
    await input.fill(reference);
    await page.getByTestId("portal-tracking-submit").click();
    await expect(readback).toContainText(reference);
    await expect(result).toBeVisible();
    await expect(references).toHaveCount(1);
    const referenceCell = page.locator('[data-column-key="tracking_number"]').getByText(reference, { exact: true });
    const row = result.getByRole("row").filter({ has: referenceCell });
    await expect(row).toBeVisible();
    await expect(row.locator('[data-column-key="status"]')).toHaveText(/^(pending|قيد الانتظار|معلق)$/i);
  } catch {
    throw new Error("ROUTE_ASSERTION_FAILED/portal-tracking-" + assertion);
  }
  await captureRouteEvidence(page, readback, { role: "sender_user", route });
});
