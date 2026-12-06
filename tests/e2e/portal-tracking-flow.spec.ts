import { writeFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { captureRouteEvidence, portalTrackingEvidenceMask } from "./utils/evidence";
import { strictPortalSenderSignIn } from "./utils/strict-console-sign-in";

test.use({ trace: "off", screenshot: "off", video: "off" });

test("Portal sender tracks an owned shipment in Arabic", async ({ context }, info) => {
  const { page, reference, excludedReference } = await strictPortalSenderSignIn(context, "rows");
  if (!reference || !excludedReference) throw new Error("FIXTURE_UNAVAILABLE");
  const route = "/tracking";
  const input = page.getByTestId("portal-tracking-input");
  const submit = page.getByTestId("portal-tracking-submit");
  const result = page.getByTestId("portal-tracking-results-ready");
  const references = result.locator('[data-column-key="tracking_number"]');
  const readback = page.getByTestId("portal-tracking-query-readback");
  const referenceCell = page.locator('[data-column-key="tracking_number"]').getByText(reference, { exact: true });
  const row = result.getByRole("row").filter({ has: referenceCell });
  const status = row.locator('[data-column-key="status"]');

  const completed: string[] = [];
  let checkpoint = "open";
  async function check(label: string, action: () => Promise<unknown>) {
    checkpoint = label;
    await action();
    completed.push(label);
  }

  try {
    const accountMenu = page.getByTestId("portal-app-shell-account-menu");
    await check("open", () => page.goto(new URL(route, page.url()).href, { waitUntil: "domcontentloaded" }));
    await check("account-menu-open", () => page.getByTestId("portal-app-shell-account-open").click());
    await check("signed-in", () => expect(page.getByTestId("ui-context-strip-sign-out")).toBeVisible());
    await check("sender-scope", () => expect(page.getByTestId("ui-context-strip-scope")).toContainText(/\bsender\b/));
    await check("account-menu-close", async () => {
      await page.keyboard.press("Escape");
      await expect(accountMenu).toHaveCount(0);
    });
    await check("arabic-language", () => expect(page.locator("html")).toHaveAttribute("lang", "ar"));
    await check("right-to-left", () => expect(page.locator("html")).toHaveAttribute("dir", "rtl"));
    await check("input-editable", () => expect(input).toBeEditable());

    await check("other-fill", () => input.fill(excludedReference));
    await check("other-submit", () => submit.click());
    await check("other-query-readback", () => expect(readback).toContainText(excludedReference));
    await check("other-results-ready", () => expect(result).toBeVisible());
    await check("other-reference-count", () => expect(references).toHaveCount(0));

    await check("own-fill", () => input.fill(reference));
    await check("own-submit", () => submit.click());
    await check("own-query-readback", () => expect(readback).toContainText(reference));
    await check("own-results-ready", () => expect(result).toBeVisible());
    await check("own-reference-count", () => expect(references).toHaveCount(1));
    await check("own-row-visible", () => expect(row).toBeVisible());
    await check("own-status", () => expect(status).toHaveText(/^(pending|قيد الانتظار|معلق)$/i));
    await check("capture-evidence", () => captureRouteEvidence(page, readback, { role: "sender_user", route }));
  } catch (error) {
    // Record only checkpoints and locator observations. Browser traces can contain session credentials.
    const observations = {
      resultsReady: result.isVisible(),
      resultsError: page.getByTestId("portal-tracking-results-error").isVisible(),
      trackingCells: references.count(),
      ownReferenceMatches: referenceCell.count(),
      otherReferenceMatches: references.getByText(excludedReference, { exact: true }).count(),
      matchingRows: row.count(),
      statusCells: status.count(),
    };
    const observed = Object.fromEntries(await Promise.all(Object.entries(observations)
      .map(async ([key, value]) => [key, await value.catch(() => null)])));
    const screenshot = await page.screenshot({
      path: info.outputPath("portal-tracking-failure.png"),
      timeout: 3_000,
      animations: "disabled",
      mask: [...portalTrackingEvidenceMask(page), page.locator("input")],
      style: "nextjs-portal { display: none }",
    }).then(() => true, () => false);
    writeFileSync(info.outputPath("portal-tracking-failure.json"), JSON.stringify({
      checkoutSha: process.env.GITHUB_SHA,
      variant: info.project.name,
      completed,
      checkpoint,
      observed,
      screenshot,
    }));
    if (checkpoint === "capture-evidence") throw error;
    throw new Error("ROUTE_ASSERTION_FAILED/portal-tracking-" + checkpoint);
  }
});
