import { randomBytes, randomUUID } from "node:crypto";
import { createClient as createSupabaseClient } from "@supabase/supabase-js";
import type { Pool } from "pg";

type FixtureLabels = {
  // Prefix of fixture error messages, for example "Shipment browser".
  fixture: string;
  // Name of the generated account in error messages, for example "shipment operator".
  operator: string;
  emailPrefix: string;
  organizationName: string;
};

// Generated fixtures write to the target database, so every target must be the job's loopback stack.
export function assertLoopbackFixtureTarget(raw: string, protocols: string[], fixture: string) {
  const url = new URL(raw);
  if (!protocols.includes(url.protocol) || url.search || url.hash || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
    throw new Error(`${fixture} fixtures require loopback app, Auth and database targets.`);
  }
}

// Creates a confirmed Auth account and a tenant-scoped ops_admin in a new generated organization.
export async function provisionGeneratedOpsAdmin(pool: Pool, supabaseUrl: string, labels: FixtureLabels) {
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!serviceKey) throw new Error(`${labels.fixture} fixtures require an isolated Auth Admin binding.`);

  const service = createSupabaseClient(supabaseUrl, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { fetch: (input, init) => fetch(input, {
      ...init, redirect: "error", signal: AbortSignal.timeout(10_000),
    }) },
  });
  const email = `${labels.emailPrefix}-${randomUUID()}@example.invalid`;
  const password = randomBytes(24).toString("base64url") + "A1!";
  const { data, error } = await service.auth.admin.createUser({ email, password, email_confirm: true });
  if (error || !data.user) throw new Error(`Generated ${labels.operator} could not be provisioned.`);

  const { createOrganization, createUser } = await import("../../integration/helpers/tenant-utils.js");
  const organization = await createOrganization(pool, labels.organizationName, { locale: "en" });
  await createUser(pool, organization.id, email, {
    id: data.user.id, accessScopeType: "tenant", userType: "ops_admin", rbacTemplateKey: "ops_admin",
  });
  return { organizationId: organization.id as string, email, password, userId: data.user.id };
}
