import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { capturePortalFailureScreenshot, captureRouteEvidence } from "./utils/evidence";
import { buildPortalDetailFailureDiagnostics, runPortalShipmentDetailCheckpoint } from "./utils/portal-shipment-detail";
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

const route = "/resources/shipments";

test("Portal sender reads the shipment timeline and retrieves proof", async ({ context }, info) => {
  const { detail: fixture } = JSON.parse(readFileSync(process.env.E2E_SWEEP_CREDENTIALS_FILE!, "utf8")) as {
    detail: ShipmentDetailFixture;
  };
  const { page, reference, excludedReference } = await strictPortalSenderSignIn(context, "rows");
  if (!reference || !excludedReference) throw new Error("FIXTURE_UNAVAILABLE");
  const target = new URL(route, page.url());
  target.searchParams.set("id", fixture.ownId);
  target.searchParams.set("detail_layout", "full");
  const detail = page.getByTestId("portal-resource-detail");
  const primaryIdentifier = detail.getByTestId("resource-detail-primary-identifier");

  const progress = { completed: [] as string[], checkpoint: "open" };
  const check = <T>(label: string, action: () => T | Promise<T>) =>
    runPortalShipmentDetailCheckpoint(progress, label, action);

  try {
    await check("open", () => page.goto(target.href, { waitUntil: "domcontentloaded" }));
    await check("url", () => expect(page).toHaveURL(target.href));
    await check("locale", async () => {
      await expect(page.locator("html")).toHaveAttribute("lang", "ar");
      await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
    });
    await check("detail-record", () => expect(primaryIdentifier
      .getByText(reference, { exact: true })).toBeVisible());

    const timeline = page.getByTestId("portal-resource-shipment-timeline");
    await check("timeline", async () => {
      const rows = timeline.getByRole("listitem").filter({ hasText: /Fixture (delivery|shipment)/ });
      await expect(rows).toHaveCount(fixture.timeline.length);
      await expect(rows).toContainText(fixture.timeline);
      for (const summary of fixture.timeline) {
        await expect(timeline.getByText(summary, { exact: true })).toBeVisible();
      }
    });

    await check("evidence", () => captureRouteEvidence(
      page, timeline.getByText(fixture.timeline[0]!, { exact: true }), {
        role: "sender_user", route, ledgerState: "rows",
      },
    ));

    const asset = page.getByTestId("portal-resource-shipment-pod-asset-0");
    const link = asset.getByTestId("portal-resource-shipment-pod-asset-link-0");
    const request = await check("proof-link", async () => {
      await expect(asset.getByText(fixture.proof.fileName, { exact: true })).toBeVisible();
      await expect(asset.getByText(fixture.proof.mimeType, { exact: true })).toBeVisible();
      const request = new URL((await link.getAttribute("href")) ?? "", target);
      expect(request.origin).toBe(target.origin);
      expect(request.pathname).toBe("/api/resource-download");
      expect(request.searchParams.get("resource")).toBe("shipment_pod_asset");
      expect(request.searchParams.get("id")).toBe(fixture.proof.id);
      expect(request.searchParams.get("shipment_id")).toBe(fixture.ownId);
      return request;
    });

    const proof = await check("proof-signing", async () => {
      const [redirect, proof] = await Promise.all([
        page.waitForResponse((response) => response.url() === request.href),
        page.waitForResponse((response) => response.request().redirectedFrom()?.url() === request.href),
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
      await page.goto(target.href, { waitUntil: "domcontentloaded" });
      await expect(page).toHaveURL(target.href);
      await expect(page.getByTestId("portal-resource-ready")).toBeVisible();
      await expect(page.getByRole("tabpanel").getByRole("status")).toBeVisible();
      await expect(detail).toHaveCount(0);
      await expect(timeline).toHaveCount(0);
      await expect(asset).toHaveCount(0);
      expect(await page.content()).not.toContain(excludedReference);
    });
  } catch (error) {
    // Record only checkpoints and bounded locator observations.
    // Browser traces can contain session credentials.
    const html = page.locator("html");
    const observations = {
      urlMatches: Promise.resolve(page.url() === target.href),
      lang: html.getAttribute("lang", { timeout: 1_000 }),
      dir: html.getAttribute("dir", { timeout: 1_000 }),
      resourceReady: page.getByTestId("portal-resource-ready").isVisible(),
      resourceBlocked: page.getByTestId("portal-resource-blocked").isVisible(),
      resourceError: page.getByTestId("portal-resource-error").isVisible(),
      detailPanels: detail.count(),
      primaryIdentifiers: primaryIdentifier.count(),
      ownReferenceMatches: primaryIdentifier.getByText(reference, { exact: true }).count(),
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
    const diagnostics = buildPortalDetailFailureDiagnostics(error, observed, info.project.name, process.env.GITHUB_SHA);
    writeFileSync(info.outputPath("portal-detail-failure.json"), JSON.stringify({
      ...diagnostics,
      completed: progress.completed,
      checkpoint: progress.checkpoint,
      screenshot: capture === "CAPTURED",
      screenshotOutcome: capture,
    }));
    throw new Error("ROUTE_ASSERTION_FAILED/portal-detail-" + progress.checkpoint);
  }
});
