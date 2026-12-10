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

function lowShipmentId(group: string) {
  // The list sorts by id, descending, by default; ids under every random v4 id sort last.
  return `00000000-${group}-4000-8000-${randomBytes(6).toString("hex")}`;
}

function syntheticTracking() {
  return "OSR-" + randomBytes(6).toString("hex").toUpperCase();
}

// Copies the fixture shipment's client, sender, recipient and address into generated rows.
async function seedShipments(db: Pool, fixture: Fixture) {
  const { withFixtureAdminContext } =
    await import("../integration/helpers/tenant-utils.js");
  const target = { id: lowShipmentId("0000"), tracking: syntheticTracking() };
  const ids = [target.id];
  const trackings = [target.tracking];
  for (let index = 1; index < SEEDED_ROWS; index += 1) {
    ids.push(lowShipmentId("0001"));
    trackings.push(syntheticTracking());
  }
  const inserted = await withFixtureAdminContext(
    db,
    async (client: PoolClient) => {
      const { rowCount } = await client.query(
        `INSERT INTO public.shipments
         (id, organization_id, client_id, sender_id, recipient_id, origin_address_id, destination_address_id,
          service_type, service_level, tracking_number, status, box_count)
       SELECT seed.id, template.organization_id, template.client_id, template.sender_id, template.recipient_id,
              template.origin_address_id, template.destination_address_id, 'delivery', 'standard',
              seed.tracking, 'pending', 1
       FROM unnest($3::uuid[], $4::text[]) AS seed(id, tracking)
       CROSS JOIN public.shipments AS template
       WHERE template.id = $1 AND template.organization_id = $2`,
        [fixture.shipmentId, fixture.organizationId, ids, trackings],
      );
      return rowCount;
    },
  );
  expect(inserted).toBe(SEEDED_ROWS);
  return target.tracking;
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

      checkpoint = "precondition";
      await expect(table.getByText(tracking, { exact: true })).toHaveCount(0);

      checkpoint = "search";
      await shipmentSearch.fill(tracking);
      await page.getByTestId(`${prefix}-shipment-search-submit`).click();
      await expect(page).toHaveURL(
        (url) => url.searchParams.get("identifier") === tracking,
      );
      await expect(
        rows.filter({ has: page.getByText(tracking, { exact: true }) }),
      ).toHaveCount(1);
    } catch {
      throw new Error("ROUTE_ASSERTION_FAILED/console-shipments-" + checkpoint);
    }
  } finally {
    await db.end();
  }
});
