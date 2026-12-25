import { randomUUID } from "node:crypto";
import { expect, type Page, type TestInfo } from "@playwright/test";
import type { Pool } from "pg";
import { getConsoleBasePath, getPortalBasePath } from "./base-paths";
import { seedBrowserAuthSession } from "./browser-auth";
import { type GeneratedIdentity, openGeneratedFixtureDatabase } from "./generated-identity";
import { requireLoopbackTestUrl } from "./loopback";

type Surface = "console" | "portal";
type Operation = "modify" | "cancel";

async function provisionShipments(pool: Pool, identity: GeneratedIdentity) {
  const { organizationId, clientId, senderId: sender } = identity;

  const { rows: [policy] } = await pool.query<{ window_hours: number }>(
    `SELECT (public.resolve_shipment_operation_policy_v1(
        jsonb_build_object('organization_id', $1::uuid, 'client_id', $2::uuid, 'sender_id', $3::uuid)
      ) #>> '{delete,window_hours}')::int AS window_hours`,
    [organizationId, clientId, sender],
  );
  if (!Number.isInteger(policy?.window_hours) || policy.window_hours <= 0) {
    throw new Error("The shipment fixture requires a positive cancellation window.");
  }

  const allowed = randomUUID();
  const blocked = randomUUID();
  await pool.query(
    `INSERT INTO public.shipments
       (id, organization_id, client_id, sender_id, service_type, service_level, tracking_number, status, created_at)
     VALUES
       ($1::uuid, $3::uuid, $4::uuid, $5::uuid, 'delivery', 'standard', $1::text, 'pending', statement_timestamp()),
       ($2::uuid, $3::uuid, $4::uuid, $5::uuid, 'delivery', 'standard', $2::text, 'pending',
        statement_timestamp() - make_interval(hours => $6::int))`,
    [allowed, blocked, organizationId, clientId, sender, policy.window_hours + 1],
  );
  return { allowed, blocked, windowHours: policy.window_hours };
}

export async function exerciseShipmentChange(page: Page, testInfo: TestInfo, surface: Surface, operation: Operation) {
  const appOrigin = testInfo.project.use.baseURL;
  if (!appOrigin) throw new Error("Shipment browser tests require an application origin.");
  requireLoopbackTestUrl(appOrigin, "Shipment browser", ["http:"]);

  // The helper owns the mutation, database and Auth loopback guards.
  const { pool, createIdentity } = openGeneratedFixtureDatabase({
    label: "shipment-amend-cancel",
    emailPrefix: "shipment-ci",
    names: { organization: "Shipment Browser Test", client: "Shipment Browser Client", sender: "Shipment Browser Sender" },
  });
  try {
    const identity = await createIdentity("ops_admin");
    const { email, password, userId } = identity;
    const { allowed, blocked, windowHours } = await provisionShipments(pool, identity);
    await seedBrowserAuthSession({ page, surfaceOrigin: appOrigin, email, password, label: surface });

    const basePath = surface === "portal" ? getPortalBasePath() : getConsoleBasePath();
    const prefix = `${surface}-shipment-amend-cancel`;
    const route = `${basePath}/operations/shipment-amend-cancel`;
    // The Portal shows one change at a time, chosen first.
    const choose = async () => {
      if (surface === "portal") await page.getByTestId(`${prefix}-choose-${operation}`).check();
    };
    if (operation === "cancel") {
      await page.goto(`${route}?shipment_id=${blocked}`);
      await choose();
      const blockedForm = page.getByTestId(`${prefix}-cancel-form`);
      await expect(blockedForm, "Expired cancellation shows the policy window").toContainText(
        surface === "portal"
          ? `Cancelling is only possible in the first ${windowHours} hours after the shipment is created.`
          : `Cancellation is only allowed in the first ${windowHours} hours after the shipment is created.`,
      );
      await expect(blockedForm.getByTestId(`${prefix}-cancel-submit`), "Expired cancellation is disabled").toBeDisabled();
    }

    await page.goto(`${route}?shipment_id=${allowed}`);
    await expect(page.getByTestId(`${prefix}-panel`), "Eligible shipment shows the change panel").toBeVisible();
    await choose();
    const marker = `Shipment browser test ${randomUUID()}`;
    await page.getByTestId(`${prefix}-${operation === "modify" ? "modify-special-instructions" : "cancel-reason"}`).fill(marker);

    const submit = page.getByTestId(`${prefix}-${operation}-submit`);
    await expect(submit, "Eligible shipment allows submission").toBeEnabled();
    let send = submit;
    if (surface === "portal" && operation === "cancel") {
      await submit.click();
      send = page.getByTestId(`${prefix}-confirm-submit`);
      await expect(send, "Cancelling asks first").toBeVisible();
    }
    const [response] = await Promise.all([
      page.waitForResponse((candidate) => {
        const url = new URL(candidate.url());
        return url.origin === new URL(appOrigin).origin && url.pathname === route &&
          candidate.request().method() === "POST" && Boolean(candidate.request().headers()["next-action"]);
      }, { timeout: 10_000 }),
      send.click(),
    ]);
    expect(response.status(), "Shipment server action returned an HTTP error").toBe(200);
    expect(await response.finished(), "Shipment server action completed").toBeNull();

    const shipment = await pool.query(
      "SELECT status, special_instructions FROM public.shipments WHERE id = $1::uuid",
      [allowed],
    );
    if (operation === "modify") {
      expect(shipment.rows, "Amendment saves the instructions and preserves pending status").toEqual([{ status: "pending", special_instructions: marker }]);
    } else {
      expect(shipment.rows[0]?.status, "Soft-cancellation persists cancelled status").toBe("cancelled");
      const blockedShipment = await pool.query("SELECT status FROM public.shipments WHERE id = $1::uuid", [blocked]);
      expect(blockedShipment.rows, "Expired shipment stays pending").toEqual([{ status: "pending" }]);
    }

    const audit = await pool.query(
      `SELECT performed_by_system, action_data #>> '{audit_actor,source}' AS source,
              action_data #>> '{audit_actor,surface}' AS surface,
              action_data #>> '{audit_actor,user_id}' AS user_id,
              action_data #>> '{audit_actor,scope_type}' AS scope_type
         FROM public.shipment_actions
        WHERE shipment_id = $1::uuid AND action_type = $2`,
      [allowed, operation === "cancel" ? "delete" : "modify"],
    );
    const actor = `${surface}.shipment_amend_cancel`;
    expect(audit.rows, "Exactly one audit action identifies the submitting surface and user").toEqual([{ performed_by_system: actor, source: actor, surface, user_id: userId, scope_type: "tenant" }]);
    await expect(page.getByTestId(`${prefix}-success`), "The shipment change reports completion in the UI").toContainText(
      surface === "portal"
        ? (operation === "modify" ? "Details saved." : "Shipment cancelled.")
        : (operation === "modify" ? "Shipment modify completed." : "Shipment soft-cancel completed."),
    );
  } finally {
    await pool.end();
  }
}
