import { readFileSync, writeFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { captureRouteEvidence, portalTrackingEvidenceMask } from "./utils/evidence";
import { runPortalShipmentDetailCheckpoint } from "./utils/portal-shipment-detail";
import { strictPortalSenderSignIn } from "./utils/strict-console-sign-in";

test.use({ trace: "off", screenshot: "off", video: "off" });

// Exact Arabic text for the fixed fixture values in scripts/ci-hosted/portal-sender-fixture.cjs, written out here
// rather than recomputed with the product formatter. The organization time zone is the fixture default, Asia/Riyadh.
const PENDING_AR = "بانتظار الاستلام";
const LAST_UPDATE_AR = "آخر تحديث";
// LAST_EVENT_AT 2026-12-07T09:30:00Z.
const LAST_EVENT_TIME_AR = "7 ديسمبر، 12:30 م";
const DELIVERY_DATE_LABEL_AR = "يوم التسليم";
// PROMISED_WINDOW 2026-12-20T11:00:00Z to 15:00:00Z.
const DELIVERY_WINDOW_AR = "الأحد، 20 ديسمبر، 2:00\u20136:00 م";
// What a sender may ask for on the fixture's new, pending shipment: each choice, and why a closed one is closed.
// The fixture tenant sets no delivery slots, so it has no other day to offer.
const EXPECTED_CHANGES = [
  { kind: "reschedule_date", label: "يوم جديد", closed: "لا يوجد يوم آخر متاح للتسليم حاليًا." },
  { kind: "location_change", label: "عنوان جديد", closed: null },
  { kind: "cancel", label: "إلغاء الشحنة", closed: null },
  { kind: "return", label: "إرجاع الشحنة", closed: `غير ممكن وحالة الشحنة: ${PENDING_AR}.` },
] as const;

type FixtureAccount = {
  shipment?: { id?: unknown };
  many?: { identifier?: unknown; trackingNumbers?: unknown };
};

// Reads only the generated shipment ids and the many-match lookup; credentials stay with the sign-in helper.
function readTrackingFixture() {
  try {
    const accounts = JSON.parse(readFileSync(process.env.E2E_SWEEP_CREDENTIALS_FILE ?? "", "utf8")) as Record<
      string, FixtureAccount | undefined
    >;
    const ownId = accounts.sender_user?.shipment?.id;
    const otherId = accounts.sender_user_other?.shipment?.id;
    const many = accounts.sender_user?.many;
    const manyReferences = many?.trackingNumbers;
    if (typeof ownId !== "string" || !ownId || typeof otherId !== "string" || !otherId || ownId === otherId ||
        typeof many?.identifier !== "string" || !many.identifier || !Array.isArray(manyReferences) ||
        manyReferences.length < 2 || new Set(manyReferences).size !== manyReferences.length ||
        manyReferences.some((value) => typeof value !== "string" || !value)) {
      throw new Error();
    }
    return { ownId, otherId, manyIdentifier: many.identifier, manyReferences: manyReferences as string[] };
  } catch {
    throw new Error("FIXTURE_UNAVAILABLE");
  }
}

test("Portal sender tracks an owned shipment in Arabic", async ({ context }, info) => {
  const { page: signInPage, reference, excludedReference } = await strictPortalSenderSignIn(context, "rows");
  if (!reference || !excludedReference) throw new Error("FIXTURE_UNAVAILABLE");
  const fixture = readTrackingFixture();
  if (fixture.manyReferences.includes(reference) || fixture.manyReferences.includes(excludedReference)) {
    throw new Error("FIXTURE_UNAVAILABLE");
  }
  const route = "/tracking";
  const target = new URL(route, signInPage.url());
  // The sign-in redirect can still navigate its page after session verification.
  await signInPage.close();
  const page = await context.newPage();
  const input = page.getByTestId("portal-tracking-input");
  const submit = page.getByTestId("portal-tracking-submit");
  const result = page.getByTestId("portal-tracking-results-ready");
  const references = result.getByRole("heading", { level: 2 });
  const readback = page.getByTestId("portal-tracking-query-readback");
  const card = page.getByTestId("portal-tracking-one-match");
  const cardStatus = card.getByTestId("portal-tracking-one-match-status");
  const lastUpdate = card.getByTestId("portal-tracking-one-match-last-update");
  const delivery = card.getByTestId("portal-tracking-one-match-delivery");
  const open = card.getByTestId("portal-tracking-one-match-open");
  const change = card.getByTestId("portal-tracking-one-match-change");
  const missing = page.getByTestId("portal-tracking-missing");
  // The three places that show the user's own query back: the search box, the read-back and the not-found notice.
  const queryEcho = '[data-testid="portal-tracking-input"], [data-testid="portal-tracking-query-readback"], [data-testid="portal-tracking-missing"]';
  const outsideQueryEcho = page.locator(`:not(:is(${queryEcho})):not(:is(${queryEcho}) *)`);

  const progress = { completed: [] as string[], checkpoint: "open" };
  const check = <T>(label: string, action: () => T | Promise<T>) =>
    runPortalShipmentDetailCheckpoint(progress, label, action);

  try {
    const accountMenu = page.getByTestId("portal-app-shell-account-menu");
    await check("open", () => page.goto(target.href, { waitUntil: "domcontentloaded" }));
    await check("account-menu-open", () => page.getByTestId("portal-app-shell-account-open").click());
    await check("signed-in", () => expect(page.getByTestId("ui-context-strip-sign-out")).toBeVisible());
    await check("sender-scope", () => expect(page.getByTestId("ui-context-strip-scope")).toHaveAttribute("data-scope-type", "sender"));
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
    await check("other-card-count", () => expect(card).toHaveCount(0));
    await check("other-no-leak", async () => {
      // The other sender's reference appears only where the page shows the user's own query back. No row, cell,
      // link, card or other element carries it, as text or as an accessible name or title.
      await expect(page.getByText(excludedReference).and(readback)).toHaveCount(1);
      await expect(page.getByText(excludedReference).and(outsideQueryEcho)).toHaveCount(0);
      await expect(page.getByRole("row").filter({ hasText: excludedReference })).toHaveCount(0);
      await expect(
        page.locator(`[aria-label*="${excludedReference}"], [title*="${excludedReference}"]`).and(outsideQueryEcho)
      ).toHaveCount(0);
    });
    await check("other-query-echo", async () => {
      // Another sender's number reads exactly like a number that does not exist.
      await expect(missing.getByText(excludedReference, { exact: true })).toHaveCount(1);
    });
    await check("other-no-data", async () => {
      // None of the other shipment's data: its id, its promised date, any data cell in any column, or a status badge.
      await expect(page.getByText(fixture.otherId)).toHaveCount(0);
      await expect(page.locator(["href", "title", "aria-label", "value"]
        .map((name) => `[${name}*="${fixture.otherId}"]`).join(", "))).toHaveCount(0);
      await expect(page.getByText(DELIVERY_WINDOW_AR)).toHaveCount(0);
      await expect(result.getByRole("article")).toHaveCount(0);
      await expect(page.getByTestId("portal-tracking-one-match-status")).toHaveCount(0);
    });
    await check("other-no-link", () => expect(page.locator(`a[href*="${fixture.otherId}"]`)).toHaveCount(0));

    await check("own-fill", () => input.fill(reference));
    await check("own-submit", () => submit.click());
    await check("own-query-readback", () => expect(readback).toContainText(reference));
    await check("own-record", () => expect(card.getByText(reference, { exact: true })).toBeVisible());
    await check("own-card-count", () => expect(card).toHaveCount(1));
    await check("own-card-reference", () => expect(card.getByRole("heading", { level: 2 })).toHaveText(reference));
    await check("own-status", () => expect(cardStatus).toHaveText(PENDING_AR));
    await check("own-stepper", () => expect(card.getByTestId("portal-tracking-one-match-status-stepper")).toBeVisible());
    await check("own-last-update", async () => {
      await expect(lastUpdate.locator("dt")).toHaveText(LAST_UPDATE_AR);
      await expect(lastUpdate.locator("dd")).toHaveText(`${PENDING_AR} ${LAST_EVENT_TIME_AR}`);
      await expect(lastUpdate.locator("dd bdi")).toHaveText(LAST_EVENT_TIME_AR);
    });
    await check("own-delivery", async () => {
      await expect(delivery.locator("dt")).toHaveText(DELIVERY_DATE_LABEL_AR);
      await expect(delivery.locator("dd bdi")).toHaveCount(1);
      await expect(delivery.locator("dd bdi")).toHaveText(DELIVERY_WINDOW_AR);
    });
    await check("own-changes", async () => {
      // A sender asks for a change; the staff screen that changes the shipment directly is never offered.
      await expect(change).toHaveAttribute("href", `/resources/shipments/change?id=${fixture.ownId}`);
      await expect(page.locator('main a[href*="/operations/"]')).toHaveCount(0);
    });
    await check("own-open", () => expect(open).toHaveAttribute("href", `/resources/shipments?id=${fixture.ownId}`));
    await check("own-arabic-copy", async () => {
      // The generated tracking number is the only Latin data in this one-match fixture.
      const tracking = page.getByTestId("portal-tracking-ready");
      await expect(tracking).toContainText(PENDING_AR);
      const copy = await tracking.evaluate((root) => [
        root.textContent,
        ...Array.from(root.querySelectorAll("[aria-label], [placeholder], [title]"), (el) =>
          ["aria-label", "placeholder", "title"].map((name) => el.getAttribute(name)).join(" ")
        ),
      ]);
      expect(copy.join("\n").replaceAll(reference, "")).not.toMatch(/\p{Script=Latin}/u);
    });
    await check("own-only", async () => {
      await expect(references).toHaveCount(1);
      await expect(missing).toHaveCount(0);
    });
    await check("capture-evidence", () => captureRouteEvidence(page, cardStatus, { role: "sender_user", route }));

    await check("many-fill", () => input.fill(fixture.manyIdentifier));
    await check("many-submit", () => submit.click());
    await check("many-query-readback", () => expect(readback).toContainText(fixture.manyIdentifier));
    await check("many-results-ready", () => expect(result).toBeVisible());
    await check("many-card-count", () => expect(card).toHaveCount(fixture.manyReferences.length));
    await check("many-reference-count", () => expect(references).toHaveCount(fixture.manyReferences.length));
    await check("many-reference-set", async () => {
      // Each seeded number heads exactly one card and the counts match, so the cards are exactly the seeded set.
      for (const manyReference of fixture.manyReferences) {
        await expect(references.getByText(manyReference, { exact: true })).toHaveCount(1);
      }
    });
    await check("many-other-reference", () => expect(references.getByText(excludedReference, { exact: true })).toHaveCount(0));

    // Only reads: every color and size variant opens the same shipment, so none of them sends a request.
    const changeForm = page.getByTestId("portal-shipment-change-form");
    await check("change-open", async () => {
      await page.goto(new URL(`/resources/shipments/change?id=${fixture.ownId}`, target).href, { waitUntil: "domcontentloaded" });
      await expect(changeForm).toBeVisible();
    });
    await check("change-kinds", async () => {
      await expect(changeForm.locator('input[name="kind"]')).toHaveCount(EXPECTED_CHANGES.length);
      for (const { kind, label, closed } of EXPECTED_CHANGES) {
        const choice = changeForm.getByTestId(`portal-shipment-change-${kind}`);
        await expect(choice).toHaveAccessibleName(closed ? `${label} ${closed}` : label);
        await expect(choice).toBeEnabled({ enabled: !closed });
      }
    });
    await check("change-cancel-not-chosen", () => expect(changeForm.getByTestId("portal-shipment-change-cancel")).not.toBeChecked());
    await check("change-other-sender", async () => {
      await page.goto(new URL(`/resources/shipments/change?id=${fixture.otherId}`, target).href, { waitUntil: "domcontentloaded" });
      await expect(page.getByTestId("portal-shipment-change")).toContainText("لم نعثر على هذه الشحنة.");
      await expect(changeForm).toHaveCount(0);
    });
  } catch (error) {
    // Record only checkpoints and locator observations. Browser traces can contain session credentials.
    const observations = {
      resultsReady: result.isVisible(),
      resultsReadyCount: result.count(),
      resultsError: page.getByTestId("portal-tracking-results-error").isVisible(),
      cards: card.count(),
      cardStatus: cardStatus.count(),
      openLinks: open.count(),
      references: references.count(),
      ownReferenceMatches: references.getByText(reference, { exact: true }).count(),
      otherReferenceMatches: references.getByText(excludedReference, { exact: true }).count(),
      otherReferenceOutsideQueryEcho: page.getByText(excludedReference).and(outsideQueryEcho).count(),
      otherReferenceMissingMatches: missing.getByText(excludedReference, { exact: true }).count(),
      otherIdMatches: page.getByText(fixture.otherId).count(),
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
      ...progress,
      observed,
      screenshot,
    }));
    if (progress.checkpoint === "capture-evidence") throw error;
    throw new Error("ROUTE_ASSERTION_FAILED/portal-tracking-" + progress.checkpoint);
  }
});
