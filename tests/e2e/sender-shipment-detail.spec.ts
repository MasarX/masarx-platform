import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { captureRouteEvidence, portalTrackingEvidenceMask } from "./utils/evidence";
import { strictPortalSenderSignIn } from "./utils/strict-console-sign-in";

const { environmentSecrets, sanitize } = require("../../scripts/ci-hosted/diagnostics.cjs") as {
  environmentSecrets: () => string[];
  sanitize: (value: unknown, secrets: string[]) => string;
};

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

  const completed: string[] = [];
  let checkpoint = "open";
  async function check(label: string, action: () => Promise<unknown>) {
    checkpoint = label;
    await action();
    completed.push(label);
  }

  try {
    await check("open", () => page.goto(target.href, { waitUntil: "domcontentloaded" }));
    await check("url", () => expect(page).toHaveURL(target.href));
    await check("locale", async () => {
      await expect(page.locator("html")).toHaveAttribute("lang", "ar");
      await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
    });
    await check("detail-record", () => expect(primaryIdentifier
      .getByText(reference, { exact: true })).toBeVisible());

    checkpoint = "timeline";
    const timeline = page.getByTestId("portal-resource-shipment-timeline");
    const rows = timeline.getByRole("listitem").filter({ hasText: /Fixture (delivery|shipment)/ });
    await expect(rows).toHaveCount(fixture.timeline.length);
    await expect(rows).toContainText(fixture.timeline);
    for (const summary of fixture.timeline) {
      await expect(timeline.getByText(summary, { exact: true })).toBeVisible();
    }

    checkpoint = "evidence";
    await captureRouteEvidence(page, timeline.getByText(fixture.timeline[0], { exact: true }), {
      role: "sender_user", route, ledgerState: "rows",
    });

    checkpoint = "proof-link";
    const asset = page.getByTestId("portal-resource-shipment-pod-asset-0");
    await expect(asset.getByText(fixture.proof.fileName, { exact: true })).toBeVisible();
    await expect(asset.getByText(fixture.proof.mimeType, { exact: true })).toBeVisible();
    const link = asset.getByTestId("portal-resource-shipment-pod-asset-link-0");
    const request = new URL((await link.getAttribute("href")) ?? "", target);
    expect(request.origin).toBe(target.origin);
    expect(request.pathname).toBe("/api/resource-download");
    expect(request.searchParams.get("resource")).toBe("shipment_pod_asset");
    expect(request.searchParams.get("id")).toBe(fixture.proof.id);
    expect(request.searchParams.get("shipment_id")).toBe(fixture.ownId);

    checkpoint = "proof-signing";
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

    checkpoint = "proof-bytes";
    expect(proof.status()).toBe(200);
    expect(await proof.headerValue("content-type")).toBe(fixture.proof.mimeType);
    const bytes = await proof.body();
    expect(bytes.length).toBe(fixture.proof.size);
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(fixture.proof.sha256);

    checkpoint = "sibling-refused";
    target.searchParams.set("id", fixture.otherId);
    await page.goto(target.href, { waitUntil: "domcontentloaded" });
    await expect(page).toHaveURL(target.href);
    await expect(page.getByTestId("portal-resource-ready")).toBeVisible();
    await expect(page.getByRole("tabpanel").getByRole("status")).toBeVisible();
    await expect(detail).toHaveCount(0);
    await expect(timeline).toHaveCount(0);
    await expect(asset).toHaveCount(0);
    expect(await page.content()).not.toContain(excludedReference);
  } catch (error) {
    // Record only checkpoints, locator observations and a redacted first error line.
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
    const screenshot = await page.screenshot({
      path: info.outputPath("portal-detail-failure.png"),
      timeout: 3_000,
      animations: "disabled",
      mask: [...portalTrackingEvidenceMask(page), primaryIdentifier, page.locator("input")],
      style: "nextjs-portal { display: none }",
    }).then(() => true, () => false);
    const privateValues = [
      ...environmentSecrets(), target.href, target.origin, reference, excludedReference,
      fixture.ownId, fixture.otherId, fixture.proof.id, fixture.proof.storageKey, fixture.proof.fileName,
    ].filter(Boolean).flatMap((value) => [value, encodeURIComponent(value)]);
    const message = error instanceof Error ? error.message : String(error);
    writeFileSync(info.outputPath("portal-detail-failure.json"), JSON.stringify({
      checkoutSha: process.env.GITHUB_SHA,
      variant: info.project.name,
      completed,
      checkpoint,
      error: sanitize(message.split(/\r?\n/, 1)[0], privateValues).slice(0, 300),
      observed,
      screenshot,
    }));
    throw new Error("ROUTE_ASSERTION_FAILED/portal-detail-" + checkpoint);
  }
});
