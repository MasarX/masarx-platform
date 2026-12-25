import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { Pool, type PoolClient } from "pg";
import { strictConsoleSignIn } from "./utils/strict-console-sign-in";

const {
  connection,
  fixtureDirectory,
} = require("../../scripts/ci-hosted/fieldops-fixture.cjs");

// #2260: the Console Shipments list keeps one search field, the server-wide Shipment search,
// and on desktop its first row starts within the first 900 px. Runs in the label print journey's
// projects (1440x900 and 390x844, light and dark) against the same disposable backend.
// The locale is fixed per build, so each layout check also runs right-to-left by flipping <html dir>.
type Fixture = {
  account: { email: string; password: string };
  organizationId: string;
  shipmentId: string;
};

const route = "/resources/shipments";
const prefix = "console-resource";
const DIRS = ["ltr", "rtl"] as const;
const DESKTOP_FOLD_PX = 900;
// More rows than any configured first page holds.
const SEEDED_ROWS = 60;

test.use({ trace: "off", screenshot: "off", video: "off" });

function syntheticTracking() {
  return "OSR-" + randomBytes(6).toString("hex").toUpperCase();
}

// Copies the fixture shipment's client, sender, recipient and address into generated rows.
// The list sorts by created_at, newest first, with no tie-break. Every seeded row is older than
// every other shipment in the tenant, one second apart, and the target is the oldest, so it sits
// on the last page in any file order and the label print journey's shipment stays first.
async function seedShipments(db: Pool, fixture: Fixture) {
  const { withFixtureAdminContext } =
    await import("../integration/helpers/tenant-utils.js");
  const trackings = Array.from({ length: SEEDED_ROWS }, syntheticTracking);
  const target = trackings[SEEDED_ROWS - 1];
  const inserted = await withFixtureAdminContext(
    db,
    async (client: PoolClient) => {
      const { rowCount } = await client.query(
        `INSERT INTO public.shipments
         (organization_id, client_id, sender_id, recipient_id, origin_address_id, destination_address_id,
          service_type, service_level, tracking_number, status, box_count, created_at)
       SELECT template.organization_id, template.client_id, template.sender_id, template.recipient_id,
              template.origin_address_id, template.destination_address_id, 'delivery', 'standard',
              seed.tracking, 'pending', 1,
              oldest.created_at - make_interval(secs => seed.position)
       FROM unnest($3::text[]) WITH ORDINALITY AS seed(tracking, position)
       CROSS JOIN public.shipments AS template
       CROSS JOIN (
         SELECT min(created_at) AS created_at FROM public.shipments WHERE organization_id = $2
       ) AS oldest
       WHERE template.id = $1 AND template.organization_id = $2`,
        [fixture.shipmentId, fixture.organizationId, trackings],
      );
      return rowCount;
    },
  );
  expect(inserted).toBe(SEEDED_ROWS);
  return target;
}

async function setDir(page: Page, dir: string) {
  await page.evaluate((value) => {
    document.documentElement.dir = value;
    window.scrollTo({ top: 0, behavior: "instant" });
  }, dir);
}

test("Console Shipments keeps one search field and finds a shipment beyond the first page", async ({
  context,
}, info) => {
  let fixture: Fixture;
  let db: Pool;
  try {
    const values = connection();
    const fixtures = JSON.parse(
      await readFile(
        join(fixtureDirectory(), "console-label-print.json"),
        "utf8",
      ),
    );
    fixture = fixtures[info.project.name];
    expect(fixture.account.email).toBeTruthy();
    expect(fixture.account.password).toBeTruthy();
    db = new Pool({
      connectionString: values.DATABASE_URL,
      connectionTimeoutMillis: 5_000,
      query_timeout: 5_000,
    });
  } catch {
    throw new Error("FIXTURE_UNAVAILABLE");
  }

  try {
    let checkpoint = "seed";
    try {
      const tracking = await seedShipments(db, fixture);

      checkpoint = "list";
      const page = await strictConsoleSignIn(context, fixture.account, route);
      const content = page.locator("main");
      const table = page.getByTestId(`${prefix}-table-root`);
      const rows = table.locator("tbody tr[aria-selected]");
      await expect(page.getByTestId(`${prefix}-ready`)).toBeVisible();
      await expect(rows.first()).toBeVisible();

      checkpoint = "onesearch";
      // Both kinds of search field the page has rendered: the Shipment search and the table's row filter.
      const searchFields = content.locator(
        `input[type="search"], [data-testid="${prefix}-table-table-search"]`,
      );
      const shipmentSearch = page.getByTestId(
        `${prefix}-shipment-search-input`,
      );
      for (const dir of DIRS) {
        await setDir(page, dir);
        await expect(searchFields).toHaveCount(1);
        await expect(shipmentSearch).toBeVisible();
        if (info.project.name.startsWith("desktop")) {
          checkpoint = "fold";
          const box = await rows.first().boundingBox();
          expect(box).not.toBeNull();
          expect(box!.y).toBeLessThan(DESKTOP_FOLD_PX);
          checkpoint = "onesearch";
        }
      }
      await setDir(page, "ltr");

      // Page 1 is loaded and does not hold the target, so only the server-wide search can find it.
      checkpoint = "precondition";
      await expect(rows.first()).toBeVisible();
      await expect(table.getByText(tracking, { exact: true })).toHaveCount(0);

      checkpoint = "search";
      await shipmentSearch.fill(tracking);
      await page.getByTestId(`${prefix}-shipment-search-submit`).click();
      await expect(page).toHaveURL(
        (url) => url.searchParams.get("identifier") === tracking,
      );
      const result = rows.filter({
        has: page.getByText(tracking, { exact: true }),
      });
      await expect(result).toHaveCount(1);

      checkpoint = "full";
      await table.getByRole("button", { name: /^Properties\b/ }).click();
      const mode = table.getByLabel(/Open records in/i);
      await mode.selectOption("full");
      await expect(mode).toHaveValue("full");
      await result.locator('a[href*="detail_layout=full"]').click();
      await expect(page).toHaveURL(
        (url) =>
          url.pathname === route &&
          url.searchParams.get("identifier") === tracking &&
          Boolean(url.searchParams.get("id")) &&
          url.searchParams.get("detail_layout") === "full" &&
          !url.searchParams.has("detail_open"),
      );
      const detail = page.getByTestId(`${prefix}-detail`);
      await expect(detail).toContainText(tracking);

      checkpoint = "peek";
      const peek = new URL(page.url());
      peek.searchParams.delete("detail_layout");
      await page
        .getByRole("button", { name: "Open side peek", exact: true })
        .click();
      await expect(page).toHaveURL(peek.href);
      const panel = info.project.name.startsWith("desktop")
        ? page.getByTestId(`${prefix}-detail-panel-container`)
        : page.getByRole("dialog");
      await expect(panel.getByTestId(`${prefix}-detail`)).toContainText(
        tracking,
      );
      await expect(
        panel.getByRole("button", { name: "Open full page", exact: true }),
      ).toBeVisible();
    } catch {
      throw new Error("ROUTE_ASSERTION_FAILED/console-shipments-" + checkpoint);
    }
  } finally {
    await db.end();
  }
});
