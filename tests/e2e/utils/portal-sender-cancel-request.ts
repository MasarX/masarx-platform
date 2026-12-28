import { randomUUID } from "node:crypto";
import { expect, type Page, type TestInfo } from "@playwright/test";
import type { Pool } from "pg";
import { LOCALE_COOKIE } from "../../../apps/portal/app/_frame/locale";
import { getPortalBasePath } from "./base-paths";
import { seedBrowserAuthSession } from "./browser-auth";
import { approveShipmentChange } from "./customer-shipment-change-review";
import { type GeneratedIdentity, openGeneratedFixtureDatabase } from "./generated-identity";
import { requireLoopbackTestUrl } from "./loopback";

const DECLINE_REASON = "Already packed";

async function createPendingShipment(pool: Pool, { organizationId, clientId, senderId }: GeneratedIdentity) {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO public.shipments
       (id, organization_id, client_id, sender_id, service_type, service_level, tracking_number, status)
     VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'delivery', 'standard', $1::text, 'pending')`,
    [id, organizationId, clientId, senderId],
  );
  return id;
}

async function readRequest(pool: Pool, shipmentId: string) {
  const { rows } = await pool.query<{ id: string; status: string; type: string; channel: string }>(
    `SELECT c.id, s.status, c.request_type_key AS type, c.requester_channel AS channel
       FROM public.shipments s JOIN public.support_cases c ON c.resource_type = 'shipment' AND c.resource_id = s.id
      WHERE s.id = $1::uuid`,
    [shipmentId],
  );
  expect(rows, "One request is waiting and the shipment is unchanged").toEqual([
    { id: expect.any(String), status: "pending", type: "cancel", channel: "portal_sender" },
  ]);
  return rows[0].id;
}

/** A sender asks to cancel two shipments, staff approve one and decline one, and the sender reads both decisions. */
export async function exerciseSenderCancelRequest(page: Page, testInfo: TestInfo) {
  const appOrigin = testInfo.project.use.baseURL;
  const browser = page.context().browser();
  if (!appOrigin || !browser) throw new Error("The sender request test needs an application origin and a browser.");
  requireLoopbackTestUrl(appOrigin, "Sender change request", ["http:"]);

  // The helper owns the mutation, database and Auth loopback guards.
  const { pool, createIdentity } = openGeneratedFixtureDatabase({ label: "sender-cancel-request", emailPrefix: "sender-cancel" });
  const staffContext = await browser.newContext({ baseURL: appOrigin });
  try {
    const sender = await createIdentity("sender_user");
    const operator = await createIdentity("ops_admin", sender);
    const approved = await createPendingShipment(pool, sender);
    const declined = await createPendingShipment(pool, sender);
    const staff = await staffContext.newPage();
    await seedBrowserAuthSession({ page, surfaceOrigin: appOrigin, email: sender.email, password: sender.password, label: "sender" });
    await seedBrowserAuthSession({ page: staff, surfaceOrigin: appOrigin, email: operator.email, password: operator.password, label: "operator" });

    const basePath = getPortalBasePath();
    const requests = page.getByTestId("portal-shipment-change-requests");
    const openAsSender = (shipmentId: string) => page.goto(`${basePath}/resources/shipments/change?id=${shipmentId}`);

    const ask = async (shipmentId: string) => {
      await page.goto(`${basePath}/resources/shipments?id=${shipmentId}`);
      await page.getByTestId("portal-shipment-request-change").click();
      const cancel = page.getByTestId("portal-shipment-change-cancel");
      await cancel.check();
      await page.getByLabel("Reason", { exact: true }).fill("Ordered twice");
      await page.getByTestId("portal-shipment-change-submit").click();
      await expect(page.getByTestId("portal-shipment-change-sent"), "The sender is told the request was sent").toBeVisible();
      await expect(requests, "The sender sees the request waiting").toContainText("Being checked");
      await expect(cancel, "A second request waits for the first").toBeDisabled();
      return readRequest(pool, shipmentId);
    };
    const approvedCase = await ask(approved);
    const declinedCase = await ask(declined);

    const openAsStaff = (caseId: string) => staff.goto(`${basePath}/operations/customer-shipment-changes?id=${caseId}`);
    const review = "portal-customer-shipment-changes-review";
    await openAsStaff(approvedCase);
    await expect(staff.getByTestId(`${review}-lines`), "Staff read why the sender asks").toContainText("Ordered twice");
    await approveShipmentChange(staff, "portal", approvedCase);
    await openAsStaff(declinedCase);
    await staff.getByTestId(`${review}-reason`).fill(DECLINE_REASON);
    await staff.getByTestId(`${review}-reject`).click();
    await staff.getByTestId(`${review}-confirm-submit`).click();
    await expect(staff.getByTestId(`${review}-success`)).toBeVisible();

    const { rows } = await pool.query<{ id: string; status: string }>("SELECT id, status FROM public.shipments WHERE id = ANY($1::uuid[])", [[approved, declined]]);
    expect(Object.fromEntries(rows.map(({ id, status }) => [id, status])), "Only the approved request cancels its shipment")
      .toEqual({ [approved]: "cancelled", [declined]: "pending" });

    for (const { locale, dir, done, rejected } of [
      { locale: "en", dir: "ltr", done: "Done", rejected: "Declined" },
      { locale: "ar", dir: "rtl", done: "تم", rejected: "مرفوض" },
    ]) {
      await page.context().addCookies([{ name: LOCALE_COOKIE, value: locale, url: appOrigin }]);
      await openAsSender(approved);
      await expect(page.locator("html")).toHaveAttribute("dir", dir);
      await expect(requests.getByText(done, { exact: true }), `The sender sees the approval (${locale})`).toBeVisible();
      await openAsSender(declined);
      await expect(requests.getByText(rejected, { exact: true }), `The sender sees the refusal (${locale})`).toBeVisible();
      await expect(requests, `The sender sees why (${locale})`).toContainText(DECLINE_REASON);
    }
  } finally {
    await staffContext.close();
    await pool.end();
  }
}
