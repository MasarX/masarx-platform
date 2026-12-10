import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { captureRouteEvidence } from "./utils/evidence";
import { portalShipmentRoute as route, writePortalDetailFailure } from "./utils/portal-detail-failure";
import { strictPortalSenderSignIn } from "./utils/strict-console-sign-in";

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

test.use({ trace: "off", screenshot: "off", video: "off" });

for (const pathMode of ["previous", "isolated"] as const) {
test(`Portal sender shipment detail navigation proof (${pathMode})`, async ({ context }, info) => {
  const { detail: fixture } = JSON.parse(readFileSync(process.env.E2E_SWEEP_CREDENTIALS_FILE!, "utf8")) as {
    detail: ShipmentDetailFixture;
  };
  const { page: signInPage, reference, excludedReference } = await strictPortalSenderSignIn(context, "rows");
  if (!reference || !excludedReference) throw new Error("FIXTURE_UNAVAILABLE");
  const target = new URL(route, signInPage.url());
  target.searchParams.set("id", fixture.ownId);
  target.searchParams.set("detail_layout", "full");
  const competingTarget = new URL("/", target);
  competingTarget.searchParams.set("portal_detail_navigation_probe", "1");
  let competingNavigation: Promise<string> | undefined;
  await context.route(target.href, async (pending) => {
    competingNavigation = signInPage.goto(competingTarget.href, { waitUntil: "commit" }).then(
      (navigation) => navigation?.url() === competingTarget.href ? "committed" : "unexpected-url",
      () => signInPage.isClosed() ? "page-closed" : "navigation-failed",
    );
    const outcome = await competingNavigation;
    writeFileSync(info.outputPath("sender_user-portal-shipments-navigation-probe.json"), JSON.stringify({
      checkoutSha: process.env.GITHUB_SHA, runId: process.env.GITHUB_RUN_ID,
      outcome, pathMode, variant: info.project.name,
    }));
    try {
      await pending.continue();
    } catch (error) {
      if (outcome !== "committed") throw error;
    }
  });
  // Start the detail navigation after the password grant and outside the sign-in page's router refresh.
  if (pathMode === "isolated") await signInPage.close();
  const page = pathMode === "isolated" ? await context.newPage() : signInPage;
  const html = page.locator("html");
  const detail = page.getByTestId("portal-resource-detail");
  const ownReference = detail.getByTestId("resource-detail-primary-identifier")
    .getByText(reference, { exact: true });
  let navigationStatus: number | null = null;
  let checkpoint = "open";

  try {
    const navigation = await page.goto(target.href, { waitUntil: "domcontentloaded" });
    navigationStatus = navigation?.status() ?? null;
    // The route reads the record on the server and can render a loading shell first.
    const checkOwnReference = async () => {
      checkpoint = "detail-record";
      await expect(ownReference).toBeVisible();
    };
    if (pathMode === "isolated") {
      await checkOwnReference();
      expect(await competingNavigation).toBe("page-closed");
    }
    checkpoint = "url";
    await expect(page).toHaveURL(target.href);
    checkpoint = "language";
    await expect(html).toHaveAttribute("lang", "ar");
    checkpoint = "direction";
    await expect(html).toHaveAttribute("dir", "rtl");
    if (pathMode === "previous") await checkOwnReference();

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
    navigationStatus = null;
    const siblingNavigation = await page.goto(target.href, { waitUntil: "domcontentloaded" });
    navigationStatus = siblingNavigation?.status() ?? null;
    await expect(page).toHaveURL(target.href);
    await expect(page.getByTestId("portal-resource-ready")).toBeVisible();
    await expect(page.getByRole("tabpanel").getByRole("status")).toBeVisible();
    await expect(detail).toHaveCount(0);
    await expect(timeline).toHaveCount(0);
    await expect(asset).toHaveCount(0);
    expect(await page.content()).not.toContain(excludedReference);
  } catch (error) {
    await competingNavigation;
    const current = new URL(page.url());
    const observations = {
      lang: html.evaluateAll(([root]) => root?.getAttribute("lang") ?? null),
      dir: html.evaluateAll(([root]) => root?.getAttribute("dir") ?? null),
      authRequired: page.getByTestId("portal-auth-required").isVisible(),
      loading: page.getByTestId("route-loading-page").isVisible(),
      routeError: page.getByTestId("route-error-page").isVisible(),
      resourceReady: page.getByTestId("portal-resource-ready").isVisible(),
      resourceBlocked: page.getByTestId("portal-resource-blocked").isVisible(),
      resourceError: page.getByTestId("portal-resource-error").isVisible(),
      detailVisible: detail.isVisible(),
      ownReferenceMatches: ownReference.count(),
    };
    const observed = Object.fromEntries(await Promise.all(Object.entries(observations)
      .map(async ([key, value]) => [key, await value.catch(() => null)])));
    writePortalDetailFailure(info.outputPath("portal-detail-failure.json"), {
      checkpoint, navigationStatus, current, target, error, observed,
    });
    throw new Error("ROUTE_ASSERTION_FAILED/portal-detail-" + checkpoint);
  }
});
}
