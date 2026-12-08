import { randomBytes, randomUUID } from "node:crypto";
import { expect, type Page, type TestInfo } from "@playwright/test";
import { createClient as createSupabaseClient } from "@supabase/supabase-js";
import { Pool } from "pg";
import { getConsoleBasePath, getPortalBasePath } from "./base-paths";
import { seedBrowserAuthSession } from "./browser-auth";
import { getDatabaseUrl, getSupabaseUrl } from "./env";
import { assertE2EMutationsAllowed } from "./mutations";

type Surface = "console" | "portal";
type Operation = "modify" | "cancel";

function assertFixtureTarget(raw: string, protocols: string[]) {
  const url = new URL(raw);
  if (!protocols.includes(url.protocol) || url.search || url.hash || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
    throw new Error("Shipment browser fixtures require loopback app, Auth and database targets.");
  }
}

async function provisionShipments(pool: Pool, supabaseUrl: string) {
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!serviceKey) throw new Error("Shipment browser fixtures require an isolated Auth Admin binding.");

  const service = createSupabaseClient(supabaseUrl, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { fetch: (input, init) => fetch(input, {
      ...init, redirect: "error", signal: AbortSignal.timeout(10_000),
    }) },
  });
  const email = `shipment-ci-${randomUUID()}@example.invalid`;
  const password = randomBytes(24).toString("base64url") + "A1!";
  const { data, error } = await service.auth.admin.createUser({ email, password, email_confirm: true });
  if (error || !data.user) throw new Error("Generated shipment operator could not be provisioned.");

  const { createClient, createOrganization, createSender, createUser } = await import(
    "../../integration/helpers/tenant-utils.js"
  );
  const organization = await createOrganization(pool, "Shipment Browser Test", { locale: "en" });
  const client = await createClient(pool, organization.id, "Shipment Browser Client");
  const sender = await createSender(pool, client.id, "Shipment Browser Sender");
  await createUser(pool, organization.id, email, {
    id: data.user.id, accessScopeType: "tenant", userType: "ops_admin", rbacTemplateKey: "ops_admin",
  });

  const { rows: [policy] } = await pool.query<{ window_hours: number }>(
    `SELECT (public.resolve_shipment_operation_policy_v1(
        jsonb_build_object('organization_id', $1::uuid, 'client_id', $2::uuid, 'sender_id', $3::uuid)
      ) #>> '{delete,window_hours}')::int AS window_hours`,
    [organization.id, client.id, sender],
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
    [allowed, blocked, organization.id, client.id, sender, policy.window_hours + 1],
  );
  return { allowed, blocked, email, password, userId: data.user.id, windowHours: policy.window_hours };
}

export async function exerciseShipmentChange(page: Page, testInfo: TestInfo, surface: Surface, operation: Operation) {
  const databaseUrl = getDatabaseUrl();
  const supabaseUrl = getSupabaseUrl();
  const appOrigin = testInfo.project.use.baseURL;
  if (!appOrigin) throw new Error("Shipment browser tests require an application origin.");
  assertE2EMutationsAllowed({ label: "shipment-amend-cancel" });
  if (process.env.E2E_ALLOW_MUTATIONS !== "1") {
    throw new Error("Shipment browser fixtures require E2E_ALLOW_MUTATIONS=1.");
  }
  assertFixtureTarget(databaseUrl, ["postgres:", "postgresql:"]);
  assertFixtureTarget(supabaseUrl, ["http:"]);
  assertFixtureTarget(appOrigin, ["http:"]);

  const pool = new Pool({
    connectionString: databaseUrl, application_name: "e2e:shipment-amend-cancel",
    connectionTimeoutMillis: 5_000, query_timeout: 5_000,
  });
  try {
    const { allowed, blocked, email, password, userId, windowHours } = await provisionShipments(pool, supabaseUrl);
    await seedBrowserAuthSession({ page, surfaceOrigin: appOrigin, email, password, label: surface });

    const basePath = surface === "portal" ? getPortalBasePath() : getConsoleBasePath();
    const prefix = `${surface}-shipment-amend-cancel`;
    const route = `${basePath}/operations/shipment-amend-cancel`;
    if (operation === "cancel") {
      await page.goto(`${route}?shipment_id=${blocked}`);
      const blockedForm = page.getByTestId(`${prefix}-cancel-form`);
      await expect(blockedForm, "Expired cancellation shows the policy window").toContainText(
        `Cancellation is only allowed in the first ${windowHours} hours after the shipment is created.`,
      );
      await expect(blockedForm.getByTestId(`${prefix}-cancel-submit`), "Expired cancellation is disabled").toBeDisabled();
    }

    await page.goto(`${route}?shipment_id=${allowed}`);
    await expect(page.getByTestId(`${prefix}-panel`), "Eligible shipment shows the change panel").toBeVisible();
    const marker = `Shipment browser test ${randomUUID()}`;
    await page.getByTestId(`${prefix}-${operation === "modify" ? "modify-special-instructions" : "cancel-reason"}`).fill(marker);

    const submit = page.getByTestId(`${prefix}-${operation}-submit`);
    await expect(submit, "Eligible shipment allows submission").toBeEnabled();
    const [response] = await Promise.all([
      page.waitForResponse((candidate) => {
        const url = new URL(candidate.url());
        return url.origin === new URL(appOrigin).origin && url.pathname === route &&
          candidate.request().method() === "POST" && Boolean(candidate.request().headers()["next-action"]);
      }, { timeout: 10_000 }),
      submit.click(),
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
      operation === "modify" ? "Shipment modify completed." : "Shipment soft-cancel completed.",
    );
  } finally {
    await pool.end();
  }
}
