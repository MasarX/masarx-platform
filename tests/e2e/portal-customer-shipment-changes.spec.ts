<<<<<<< HEAD
import { expect, test } from "@playwright/test";
import { approveShipmentChange, provisionCustomerShipmentChangeReviewFixtures } from "./utils/customer-shipment-change-review";
import { loadDemoContext } from "./utils/demo-accounts";
import { getPortalBasePath } from "./utils/base-paths";
import { isStrictE2EEnv } from "./utils/env";
import { ensureSignedIn } from "./utils/session";

const demoContext = loadDemoContext();
const strict = isStrictE2EEnv();
function normalizeTexts(values: string[]) {
  return values.map((value) => value.replace(/\s+/g, " ").trim()).filter(Boolean);
}

test.describe("portal customer shipment changes", () => {
  test.skip(
    !demoContext.available && !strict,
    demoContext.reason ?? "Demo accounts missing.",
  );

  test("review workspace shows diffs and resolves customer shipment changes", async ({
    page,
  }, testInfo) => {
    test.slow();
    if (!demoContext.available) {
      throw new Error(demoContext.reason ?? "Demo accounts missing for strict E2E.");
    }

    const opsUser =
      demoContext.users.find((user) => user.scope_type === "tenant") ??
      null;
    if (!opsUser) {
      throw new Error("No tenant-scoped ops reviewer demo user available.");
    }

    const fixtures = provisionCustomerShipmentChangeReviewFixtures();
    const basePath = getPortalBasePath();

    await ensureSignedIn({
      page,
      basePath,
      authTestId: "portal-auth-required",
      email: opsUser.email,
      password: demoContext.password ?? "",
      scopeType: opsUser.scope_type ?? null,
    });

    await page.goto(`${basePath}/operations/customer-shipment-changes`, {
      waitUntil: "domcontentloaded",
      timeout: 60_000,
    });
    await expect(
      page.locator('[data-testid="portal-customer-shipment-changes-ready"]').first(),
    ).toBeVisible();
    const navigation = page.getByTestId("navigation-list").first();
    const customerChangesLink = navigation.getByTestId("navigation-item-portal-customer-shipment-changes").getByRole("link");
    await expect(customerChangesLink).toBeVisible();
    await expect(customerChangesLink).toHaveAttribute("href", `${basePath}/operations/customer-shipment-changes`);
    // Public tracking requests are a view of this page, not a second menu item.
    await expect(navigation.getByTestId("navigation-item-portal-public-tracking-requests")).toHaveCount(0);
    await expect(page.getByRole("link", { name: "Needs review", exact: true })).toBeVisible();
    await expect(page.getByRole("link", { name: "Applied", exact: true })).toBeVisible();
    await expect(page.getByRole("link", { name: "Rejected", exact: true })).toBeVisible();
    await expect(page.getByRole("link", { name: "All", exact: true })).toBeVisible();
    await expect(page.locator("tbody")).toContainText(
      fixtures.support_cases.applied_location_change.change_summary,
    );
    await expect(page.locator("tbody")).toContainText("pending_review");

    const headers = normalizeTexts(await page.locator("thead th").allTextContents());
    expect(headers).toEqual([
      "Tracking number",
      "Shipment status",
      "Change type",
      "Outcome",
      "Changed fields",
      "Requester channel",
      "Before -> requested",
      "Requested at",
      "Status reason",
    ]);
    await page.screenshot({
      path: testInfo.outputPath("portal-customer-shipment-changes-list-needs-review.png"),
      fullPage: true,
    });

    await page.goto(
      `${basePath}/operations/customer-shipment-changes?id=${fixtures.support_cases.pending_review_primary.id}`,
      {
        waitUntil: "domcontentloaded",
        timeout: 60_000,
      },
    );
    await expect(page.getByText("Change review")).toBeVisible();
    await expect(page.getByText("Before").first()).toBeVisible();
    await expect(page.getByText("Requested").first()).toBeVisible();
    await expect(page.getByText("Current").first()).toBeVisible();
    await expect(
      page.locator('[data-testid="portal-customer-shipment-changes-review-approve"]'),
    ).toBeEnabled();

    await page.locator('[data-testid="portal-customer-shipment-changes-review-reason"]').fill(
      "Approved in portal Playwright E2E.",
    );
    await approveShipmentChange(page, "portal", fixtures.support_cases.pending_review_primary.id);
    await expect(
      page.locator('[data-testid="portal-customer-shipment-changes-review-success"]'),
    ).toContainText("Shipment change approved and applied.");
    await expect(
      page.locator('[data-testid="portal-customer-shipment-changes-review-blocked"]'),
    ).toContainText("already resolved");
    await expect(
      page.locator('[data-testid$="-review-success"]'),
    ).toContainText("Shipment change approved and applied. Saved details:");
    await page.screenshot({
      path: testInfo.outputPath("portal-customer-shipment-changes-detail-applied.png"),
      fullPage: true,
    });

    await page.goto(
      `${basePath}/operations/customer-shipment-changes?id=${fixtures.support_cases.pending_review_secondary.id}`,
      {
        waitUntil: "domcontentloaded",
        timeout: 60_000,
      },
    );
    await page.locator('[data-testid="portal-customer-shipment-changes-review-reason"]').fill(
      "Rejected in portal Playwright E2E.",
    );
    await page.locator('[data-testid="portal-customer-shipment-changes-review-reject"]').click();
    await expect(
      page.locator('[data-testid="portal-customer-shipment-changes-review-success"]'),
    ).toContainText("Shipment change rejected.");
    await expect(page.getByText("Rejected").first()).toBeVisible();
    await page.screenshot({
      path: testInfo.outputPath("portal-customer-shipment-changes-detail-rejected.png"),
      fullPage: true,
    });

    await page.goto(
      `${basePath}/operations/customer-shipment-changes?id=${fixtures.support_cases.timing_change.id}`,
      {
        waitUntil: "domcontentloaded",
        timeout: 60_000,
      },
    );
    await expect(page.getByText("Current / Applied")).toBeVisible();
    await expect(
      page.getByText(fixtures.support_cases.timing_change.change_summary).first(),
    ).toBeVisible();
    await expect(page.getByText(/Last apply error/i)).toHaveCount(0);

    await page.goto(`${basePath}/operations/public-tracking-requests`, {
      waitUntil: "domcontentloaded",
      timeout: 60_000,
    });
    const reviewTableBody = page.locator("tbody").first();
    await expect(
      page.locator('[data-testid="portal-customer-shipment-changes-ready"]').first(),
    ).toBeVisible();
    await expect(reviewTableBody).not.toContainText(
      fixtures.support_cases.pending_review_primary.change_summary,
    );
    await expect(reviewTableBody).not.toContainText(
      fixtures.support_cases.pending_review_secondary.change_summary,
    );

    await page.getByRole("link", { name: "Applied" }).click();
    await expect(reviewTableBody).toContainText(
      fixtures.support_cases.pending_review_primary.change_summary,
    );

    await page.getByRole("link", { name: "Rejected" }).click();
    await expect(reviewTableBody).toContainText(
      fixtures.support_cases.pending_review_secondary.change_summary,
    );
  });
});
=======
import { expect, test } from "@playwright/test";
import { approveShipmentChange, provisionCustomerShipmentChangeReviewFixtures } from "./utils/customer-shipment-change-review";
import { loadDemoContext } from "./utils/demo-accounts";
import { getPortalBasePath } from "./utils/base-paths";
import { isStrictE2EEnv } from "./utils/env";
import { ensureSignedIn } from "./utils/session";

const demoContext = loadDemoContext();
const strict = isStrictE2EEnv();
function normalizeTexts(values: string[]) {
  return values.map((value) => value.replace(/\s+/g, " ").trim()).filter(Boolean);
}

// The list shows the address the customer asked for. The fixture ends it with a run token whose last four digits also
// end the short address in the change summary.
function askedAddress(name: string, summary: string) {
  const digits = /(\d{4})\s*$/.exec(summary)?.[1];
  if (!digits) throw new Error("The fixture summary has no short address.");
  return new RegExp(`Customer ${name} \\d{10}${digits}`);
}

test.describe("portal customer shipment changes", () => {
  test.skip(
    !demoContext.available && !strict,
    demoContext.reason ?? "Demo accounts missing.",
  );

  test("review workspace shows diffs and resolves customer shipment changes", async ({
    page,
  }, testInfo) => {
    test.slow();
    if (!demoContext.available) {
      throw new Error(demoContext.reason ?? "Demo accounts missing for strict E2E.");
    }

    const opsUser =
      demoContext.users.find((user) => user.scope_type === "tenant") ??
      null;
    if (!opsUser) {
      throw new Error("No tenant-scoped ops reviewer demo user available.");
    }

    const fixtures = provisionCustomerShipmentChangeReviewFixtures();
    const basePath = getPortalBasePath();
    const appliedAddress = askedAddress("applied fixture", fixtures.support_cases.applied_location_change.change_summary);
    const primaryAddress = askedAddress("review fixture A", fixtures.support_cases.pending_review_primary.change_summary);
    const secondaryAddress = askedAddress("review fixture B", fixtures.support_cases.pending_review_secondary.change_summary);

    await ensureSignedIn({
      page,
      basePath,
      authTestId: "portal-auth-required",
      email: opsUser.email,
      password: demoContext.password ?? "",
      scopeType: opsUser.scope_type ?? null,
    });

    await page.goto(`${basePath}/operations/customer-shipment-changes`, {
      waitUntil: "domcontentloaded",
      timeout: 60_000,
    });
    await expect(
      page.locator('[data-testid="portal-customer-shipment-changes-ready"]').first(),
    ).toBeVisible();
    const navigation = page.getByTestId("navigation-list").first();
    const customerChangesLink = navigation.getByTestId("navigation-item-portal-customer-shipment-changes").getByRole("link");
    await expect(customerChangesLink).toBeVisible();
    await expect(customerChangesLink).toHaveAttribute("href", `${basePath}/operations/customer-shipment-changes`);
    const publicTrackingLink = navigation.getByTestId("navigation-item-portal-public-tracking-requests").getByRole("link");
    await expect(publicTrackingLink).toBeVisible();
    await expect(publicTrackingLink).toHaveAttribute("href", `${basePath}/operations/public-tracking-requests`);
    await expect(page.getByRole("button", { name: "Needs review", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Applied", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Rejected", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "All", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "All", exact: true })).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator("tbody")).toContainText(appliedAddress);
    await expect(page.locator("tbody")).toContainText("Needs review");

    const headers = normalizeTexts(await page.locator("thead th").allTextContents());
    expect(headers).toEqual([
      "Tracking number",
      "Change",
      "Asked for",
      "From",
      "Result",
      "Asked on",
    ]);
    await page.screenshot({
      path: testInfo.outputPath("portal-customer-shipment-changes-list-needs-review.png"),
      fullPage: true,
    });

    await page.goto(
      `${basePath}/operations/customer-shipment-changes?id=${fixtures.support_cases.pending_review_primary.id}`,
      {
        waitUntil: "domcontentloaded",
        timeout: 60_000,
      },
    );
    const lines = page.getByTestId("portal-customer-shipment-changes-review-lines");
    await expect(lines.getByText("Now", { exact: true }).first()).toBeVisible();
    await expect(lines.getByText("Asked for", { exact: true }).first()).toBeVisible();
    await expect(lines).toContainText(primaryAddress);
    await expect(
      page.locator('[data-testid="portal-customer-shipment-changes-review-approve"]'),
    ).toBeEnabled();

    await page.locator('[data-testid="portal-customer-shipment-changes-review-reason"]').fill(
      "Approved in portal Playwright E2E.",
    );
    await approveShipmentChange(page, "portal", fixtures.support_cases.pending_review_primary.id);
    await expect(
      page.locator('[data-testid="portal-customer-shipment-changes-review-success"]'),
    ).toContainText("Change applied to PT-TRACK-001.");
    // Decided once: the buttons are gone, and a fresh visit says the request is closed.
    await expect(page.getByTestId("portal-customer-shipment-changes-review-approve")).toHaveCount(0);
    await expect(page.getByTestId("portal-customer-shipment-changes-review-reject")).toHaveCount(0);
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(page.getByTestId("portal-customer-shipment-changes-review-blocked")).toContainText("already closed");
    await page.screenshot({
      path: testInfo.outputPath("portal-customer-shipment-changes-detail-applied.png"),
      fullPage: true,
    });

    await page.goto(
      `${basePath}/operations/customer-shipment-changes?id=${fixtures.support_cases.pending_review_secondary.id}`,
      {
        waitUntil: "domcontentloaded",
        timeout: 60_000,
      },
    );
    await page.locator('[data-testid="portal-customer-shipment-changes-review-reason"]').fill(
      "Rejected in portal Playwright E2E.",
    );
    await page.locator('[data-testid="portal-customer-shipment-changes-review-reject"]').click();
    await page.getByTestId("portal-customer-shipment-changes-review-confirm-submit").click();
    await expect(
      page.locator('[data-testid="portal-customer-shipment-changes-review-success"]'),
    ).toContainText("Request for PT-TRACK-001 rejected.");
    await expect(page.getByText("Rejected").first()).toBeVisible();
    await page.screenshot({
      path: testInfo.outputPath("portal-customer-shipment-changes-detail-rejected.png"),
      fullPage: true,
    });

    await page.goto(
      `${basePath}/operations/customer-shipment-changes?id=${fixtures.support_cases.timing_change.id}`,
      {
        waitUntil: "domcontentloaded",
        timeout: 60_000,
      },
    );
    await expect(page.getByRole("main").getByText("Applied", { exact: true }).first()).toBeVisible();
    await expect(lines).toContainText("Delivery day");
    await expect(lines.getByText("Before", { exact: true })).toBeVisible();
    await expect(page.getByText(/last attempt/i)).toHaveCount(0);

    await page.goto(`${basePath}/operations/public-tracking-requests`, {
      waitUntil: "domcontentloaded",
      timeout: 60_000,
    });
    const reviewTableBody = page.locator("tbody").first();
    await expect(
      page.locator('[data-testid="portal-public-tracking-requests-ready"]').first(),
    ).toBeVisible();
    await expect(page.getByRole("button", { name: "Needs review", exact: true })).toHaveAttribute("aria-pressed", "true");
    // Wait for the list itself, so an unfinished load cannot pass as "not there".
    await expect(page.getByTestId("portal-public-tracking-requests-table")).not.toHaveAttribute("aria-busy", "true");
    await expect(page.getByTestId("portal-public-tracking-requests-ready")).not.toContainText(primaryAddress);
    await expect(page.getByTestId("portal-public-tracking-requests-ready")).not.toContainText(secondaryAddress);

    await page.getByRole("button", { name: "Applied", exact: true }).click();
    await expect(reviewTableBody).toContainText(primaryAddress);

    await page.getByRole("button", { name: "Rejected", exact: true }).click();
    await expect(reviewTableBody).toContainText(secondaryAddress);
  });
});
>>>>>>> origin/claude/portal-sender-service
