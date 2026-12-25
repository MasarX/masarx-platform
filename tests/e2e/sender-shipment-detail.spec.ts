import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, test, type Response } from "@playwright/test";
import { capturePortalFailureScreenshot, captureRouteEvidence } from "./utils/evidence";
import { portalShipmentRoute as route, runPortalShipmentDetailCheckpoint, writePortalDetailFailure } from "./utils/portal-shipment-detail";
import { strictPortalSenderSignIn } from "./utils/strict-console-sign-in";

test.use({ trace: "off", screenshot: "off", video: "off" });

type ShipmentDetailFixture = {
  ownId: string;
  otherId: string;
  timeline: string[];
  proof: {
    id: string;
    bucket: string;
    storageKey: string;
    fileName: string;
    mimeType: string;
    size: number;
    sha256: string;
  };
};

test("Portal sender reads the shipment timeline and retrieves proof", async ({ context }, info) => {
  const { detail: fixture } = JSON.parse(readFileSync(process.env.E2E_SWEEP_CREDENTIALS_FILE!, "utf8")) as {
    detail: ShipmentDetailFixture;
  };
  const { page: signInPage, reference, excludedReference } = await strictPortalSenderSignIn(context, "rows");
  if (!reference || !excludedReference) throw new Error("FIXTURE_UNAVAILABLE");
  const target = new URL(route, signInPage.url());
  target.searchParams.set("id", fixture.ownId);
  target.searchParams.set("detail_layout", "full");
  // Keep the verified context session and give the detail navigation its own page.
  await signInPage.close();
  const page = await context.newPage();
  const html = page.locator("html");
  const detail = page.getByTestId("portal-resource-detail");
  // The page is headed by the recipient, or by the tracking number when the shipment has none, as here.
  const primaryIdentifier = page.getByRole("main").getByRole("heading", { level: 1 });
  const ownReference = primaryIdentifier.getByText(reference, { exact: true });
  let navigationStatus: number | null = null;
  const openDetail = async () => {
    navigationStatus = null;
    const navigation = await page.goto(target.href, { waitUntil: "domcontentloaded" });
    navigationStatus = navigation?.status() ?? null;
  };

  const progress = { completed: [] as string[], checkpoint: "open" };
  const check = <T>(label: string, action: () => T | Promise<T>) =>
    runPortalShipmentDetailCheckpoint(progress, label, action);

  try {
    await check("open", openDetail);
    // The rendered tracking number identifies the completed server-side read for this record.
    await check("detail-record", () => expect(ownReference).toBeVisible());
    await check("url", () => expect(page).toHaveURL(target.href));
    await check("language", () => expect(html).toHaveAttribute("lang", "ar"));
    await check("direction", () => expect(html).toHaveAttribute("dir", "rtl"));

    const timeline = page.getByTestId("portal-resource-shipment-timeline");
    await check("timeline", async () => {
      const rows = timeline.getByRole("listitem").filter({ hasText: /Fixture (delivery|shipment)/ });
      await expect(rows).toHaveCount(fixture.timeline.length);
      await expect(rows).toContainText(fixture.timeline);
      for (const summary of fixture.timeline) {
        await expect(timeline.getByText(summary, { exact: true })).toBeVisible();
      }
    });

    await check("evidence", async () => {
      // The cards stream in one by one; capture once every masked part is on the page.
      await expect(page.locator("[data-evidence-mask]").filter({ visible: false })).toHaveCount(0);
      // The newest entry also heads the page, where a phone shows it without scrolling.
      const latest = page.getByRole("main").getByText(fixture.timeline[0]!, { exact: true }).first();
      await captureRouteEvidence(page, latest, { role: "sender_user", route, ledgerState: "rows" });
    });

    const asset = page.getByTestId("portal-resource-shipment-pod-asset-0");
    const link = asset.getByTestId("portal-resource-shipment-pod-asset-link-0");
    const request = await check("proof-link", async () => {
      await expect(asset.getByText(fixture.proof.fileName, { exact: true })).toBeVisible();
      const request = new URL((await link.getAttribute("href")) ?? "", target);
      expect(request.origin).toBe(target.origin);
      expect(request.pathname).toBe("/api/resource-download");
      expect(request.searchParams.get("resource")).toBe("shipment_pod_asset");
      expect(request.searchParams.get("id")).toBe(fixture.proof.id);
      expect(request.searchParams.get("shipment_id")).toBe(fixture.ownId);
      // An image proof is shown as itself, read from the same address as the link.
      expect(fixture.proof.mimeType).toMatch(/^image\//);
      const preview = link.locator("img");
      await expect(preview).toBeVisible();
      expect(new URL((await preview.getAttribute("src")) ?? "", target).href).toBe(request.href);
      await expect.poll(() => preview.evaluate((image: HTMLImageElement) => image.complete && image.naturalWidth > 0)).toBe(true);
      return request;
    });

    const proof = await check("proof-signing", async () => {
      // The proof opens in its own tab, so its responses belong to the context and not to this page.
      const opened = (response: Response) => response.request().isNavigationRequest();
      const [redirect, proof] = await Promise.all([
        context.waitForEvent("response", (response) => opened(response) && response.url() === request.href),
        context.waitForEvent("response", (response) =>
          opened(response) && response.request().redirectedFrom()?.url() === request.href),
        link.click(),
      ]);
      expect(redirect.status()).toBe(302);
      const location = new URL((await redirect.headerValue("location")) ?? "", target);
      expect(location.origin).toBe(new URL(process.env.SUPABASE_URL!).origin);
      expect(location.pathname).toBe(
        `/storage/v1/object/sign/${fixture.proof.bucket}/${fixture.proof.storageKey}`,
      );
      expect(location.searchParams.has("token")).toBe(true);
      expect(proof.url()).toBe(location.href);
      return proof;
    });

    await check("proof-bytes", async () => {
      expect(proof.status()).toBe(200);
      expect(await proof.headerValue("content-type")).toBe(fixture.proof.mimeType);
      const bytes = await proof.body();
      expect(bytes.length).toBe(fixture.proof.size);
      expect(createHash("sha256").update(bytes).digest("hex")).toBe(fixture.proof.sha256);
    });

    await check("sibling-refused", async () => {
      target.searchParams.set("id", fixture.otherId);
      await openDetail();
      await expect(page).toHaveURL(target.href);
      await expect(page.getByTestId("portal-resource-ready")).toBeVisible();
      await expect(page.getByTestId("portal-resource-detail-missing").getByRole("alert")).toBeVisible();
      await expect(detail).toHaveCount(0);
      await expect(timeline).toHaveCount(0);
      await expect(asset).toHaveCount(0);
      expect(await page.content()).not.toContain(excludedReference);
    });
  } catch (error) {
    // Record only checkpoints and bounded locator observations.
    // Browser traces can contain session credentials.
    const current = new URL(page.url());
    const observations = {
      lang: html.getAttribute("lang", { timeout: 1_000 }),
      dir: html.getAttribute("dir", { timeout: 1_000 }),
      authRequired: page.getByTestId("portal-auth-required").isVisible(),
      loading: page.getByTestId("route-loading-page").isVisible(),
      routeError: page.getByTestId("portal-page-error").isVisible(),
      resourceReady: page.getByTestId("portal-resource-ready").isVisible(),
      resourceBlocked: page.getByTestId("portal-resource-blocked").isVisible(),
      resourceError: page.getByTestId("portal-resource-error").isVisible(),
      detailVisible: detail.isVisible(),
      detailPanels: detail.count(),
      primaryIdentifiers: primaryIdentifier.count(),
      ownReferenceMatches: ownReference.count(),
    };
    const observed = Object.fromEntries(await Promise.all(Object.entries(observations)
      .map(async ([key, value]) => [key, await value.catch(() => null)])));
    const capture = await capturePortalFailureScreenshot(
      page,
      info.outputPath("portal-detail-failure.png"),
      target.href,
      [primaryIdentifier, page.locator("input")],
      error,
    );
    writePortalDetailFailure(info.outputPath("portal-detail-failure.json"), {
      error, observed, variant: info.project.name, checkoutSha: process.env.GITHUB_SHA,
      progress, capture, current, target, navigationStatus,
    });
    throw new Error("ROUTE_ASSERTION_FAILED/portal-detail-" + progress.checkpoint);
  }
});
