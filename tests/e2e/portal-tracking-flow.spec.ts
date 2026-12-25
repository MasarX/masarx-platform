import { readFileSync, writeFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { captureRouteEvidence, portalTrackingEvidenceMask } from "./utils/evidence";
import { runPortalShipmentDetailCheckpoint } from "./utils/portal-shipment-detail";
import { strictPortalSenderSignIn } from "./utils/strict-console-sign-in";

test.use({ trace: "off", screenshot: "off", video: "off" });

// Exact Arabic text for the fixed fixture values in scripts/ci-hosted/portal-sender-fixture.cjs, written out here
// rather than recomputed with the product formatter. The organization time zone is the fixture default, Asia/Riyadh.
const PENDING_AR = "قيد الانتظار";
const LAST_UPDATE_AR = "آخر تحديث";
// LAST_EVENT_AT 2026-12-07T09:30:00Z, isolated by the Arabic field join (U+2068 ... U+2069).
const LAST_EVENT_TIME_AR = "\u206807\u200f/12\u200f/2026، 12:30 م\u2069";
const DELIVERY_DATE_LABEL_AR = "تاريخ التسليم";
// PROMISED_DELIVERY_DATE 2026-12-20. The shipments read projects promised_delivery_date but not the promised window;
// https://github.com/MasarX/masarx-platform/issues/2183 projects it and replaces this with the exact window literal.
const DELIVERY_DATE_AR = "20\u200f/12\u200f/2026";
const BLOCKED_REASON_AR =
  `غير متاح بينما حالة الشحنة ${PENDING_AR}. ` +
  "تابع آخر تحديث في عرض التفاصيل، أو تواصل مع الدعم إذا كنت لا تزال تحتاج إلى هذا التغيير.";
// Change actions for this pending shipment. sender_user holds no shipments.write, so the server denies the amend and
// cancel options read and the card draws none of them.
const EXPECTED_CHANGES: Record<"reschedule" | "address" | "cancel" | "return", "allowed" | "blocked" | "hidden"> = {
  reschedule: "hidden",
  address: "hidden",
  cancel: "hidden",
  return: "hidden",
};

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
  const references = result.locator('[data-column-key="tracking_number"]');
  const readback = page.getByTestId("portal-tracking-query-readback");
  const card = page.getByTestId("portal-tracking-one-match");
  const cardStatus = card.getByTestId("portal-tracking-one-match-status");
  const lastUpdate = card.getByTestId("portal-tracking-one-match-last-update");
  const delivery = card.getByTestId("portal-tracking-one-match-delivery");
  const open = card.getByTestId("portal-tracking-one-match-open");
  const trackingCells = page.locator('[data-column-key="tracking_number"]');
  // The two places that show the user's own query back: the read-back and the applied identifier filter chip.
  const queryEcho = '[data-testid="portal-tracking-query-readback"], [data-testid="portal-tracking-results-filter-chips"]';
  const outsideQueryEcho = page.locator(`:not(:is(${queryEcho})):not(:is(${queryEcho}) *)`);
  const filterChips = page.getByTestId("portal-tracking-results-filter-chips");

  const progress = { completed: [] as string[], checkpoint: "open" };
  const check = <T>(label: string, action: () => T | Promise<T>) =>
    runPortalShipmentDetailCheckpoint(progress, label, action);

  try {
    const accountMenu = page.getByTestId("portal-app-shell-account-menu");
    await check("open", () => page.goto(target.href, { waitUntil: "domcontentloaded" }));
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
      // The applied identifier chip is the second echo: it shows the user's own query once as text and once as title.
      await expect(filterChips.getByText(excludedReference, { exact: true })).toHaveCount(1);
      await expect(filterChips.locator(`[title="${excludedReference}"]`)).toHaveCount(1);
    });
    await check("other-no-data", async () => {
      // None of the other shipment's data: its id, its promised date, any data cell in any column, or a status badge.
      await expect(page.getByText(fixture.otherId)).toHaveCount(0);
      await expect(page.locator(["href", "title", "aria-label", "value"]
        .map((name) => `[${name}*="${fixture.otherId}"]`).join(", "))).toHaveCount(0);
      await expect(page.getByText(DELIVERY_DATE_AR)).toHaveCount(0);
      await expect(result.locator("[data-column-key]")).toHaveCount(0);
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
      await expect(lastUpdate.locator("dd")).toHaveText(PENDING_AR + LAST_EVENT_TIME_AR);
      await expect(lastUpdate.locator("dd bdi")).toHaveText(LAST_EVENT_TIME_AR);
    });
    await check("own-delivery", async () => {
      await expect(delivery.locator("dt")).toHaveText(DELIVERY_DATE_LABEL_AR);
      await expect(delivery.locator("dd bdi")).toHaveCount(1);
      await expect(delivery.locator("dd bdi")).toHaveText(DELIVERY_DATE_AR);
    });
    await check("own-changes", async () => {
      for (const [operation, state] of Object.entries(EXPECTED_CHANGES)) {
        const action = card.getByTestId(`portal-tracking-one-match-change-${operation}`);
        if (state === "allowed") {
          await expect(action).toHaveAttribute("href", `/operations/shipment-amend-cancel?shipment_id=${fixture.ownId}`);
        } else if (state === "blocked") {
          const reasonId = `portal-tracking-one-match-change-${operation}-reason`;
          await expect(action).toHaveAttribute("aria-disabled", "true");
          await expect(action).toHaveAttribute("aria-describedby", reasonId);
          await expect(card.getByTestId(reasonId)).toHaveText(BLOCKED_REASON_AR);
        } else {
          await expect(action).toHaveCount(0);
        }
      }
      await expect(card.getByTestId("portal-tracking-one-match-change-modify")).toHaveCount(0);
      if (Object.values(EXPECTED_CHANGES).every((state) => state === "hidden")) {
        await expect(card.getByTestId("portal-tracking-one-match-changes")).toHaveCount(0);
      }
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
    await check("own-no-table", async () => {
      await expect(result).toHaveCount(0);
      await expect(trackingCells).toHaveCount(0);
      await expect(page.getByRole("row")).toHaveCount(0);
    });
    await check("capture-evidence", () => captureRouteEvidence(page, cardStatus, { role: "sender_user", route }));

    await check("many-fill", () => input.fill(fixture.manyIdentifier));
    await check("many-submit", () => submit.click());
    await check("many-query-readback", () => expect(readback).toContainText(fixture.manyIdentifier));
    await check("many-card-count", () => expect(card).toHaveCount(0));
    await check("many-results-ready", () => expect(result).toBeVisible());
    await check("many-reference-count", () => expect(references).toHaveCount(fixture.manyReferences.length));
    await check("many-reference-set", async () => {
      // Each seeded number fills exactly one cell and the counts match, so the cells are exactly the seeded set.
      for (const manyReference of fixture.manyReferences) {
        await expect(references.getByText(manyReference, { exact: true })).toHaveCount(1);
      }
    });
    await check("many-other-reference", () => expect(references.getByText(excludedReference, { exact: true })).toHaveCount(0));
  } catch (error) {
    // Record only checkpoints and locator observations. Browser traces can contain session credentials.
    const observations = {
      resultsReady: result.isVisible(),
      resultsReadyCount: result.count(),
      resultsError: page.getByTestId("portal-tracking-results-error").isVisible(),
      cards: card.count(),
      cardStatus: cardStatus.count(),
      openLinks: open.count(),
      trackingCells: references.count(),
      ownReferenceMatches: references.getByText(reference, { exact: true }).count(),
      otherReferenceMatches: references.getByText(excludedReference, { exact: true }).count(),
      otherReferenceOutsideQueryEcho: page.getByText(excludedReference).and(outsideQueryEcho).count(),
      otherReferenceChipMatches: filterChips.getByText(excludedReference, { exact: true }).count(),
      otherIdMatches: page.getByText(fixture.otherId).count(),
      dataCells: result.locator("[data-column-key]").count(),
      matchingRows: page.getByRole("row").count(),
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
