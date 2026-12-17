import { randomBytes, randomUUID } from "node:crypto";
import { createClient as createSupabaseClient } from "@supabase/supabase-js";
import { Pool } from "pg";
import { getDatabaseUrl, getSupabaseUrl } from "./env";
import { assertE2EMutationsAllowed } from "./mutations";

// Each role gets the access scope its user type signs in with.
const ROLE_SCOPES = {
  super_admin: "platform",
  ops_admin: "tenant",
  client_admin: "client",
  sender_user: "sender",
} as const;

export type GeneratedRole = keyof typeof ROLE_SCOPES;

export type GeneratedIdentity = {
  email: string;
  password: string;
  userId: string;
  user_type: GeneratedRole;
  scope_type: (typeof ROLE_SCOPES)[GeneratedRole];
  organizationId: string;
  clientId: string;
  senderId: string;
};

type IdentityOptions = {
  label: string;
  locale?: string;
  emailPrefix?: string;
  names?: { organization?: string; client?: string; sender?: string };
};

const LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "[::1]"];

export function assertLoopbackFixtureTarget(raw: string, protocols: string[], message: string) {
  const url = new URL(raw);
  if (!protocols.includes(url.protocol) || url.search || url.hash || !LOOPBACK_HOSTS.includes(url.hostname)) {
    throw new Error(message);
  }
}

// Generated fixtures write only to a loopback database and Auth service with mutations enabled.
export function openGeneratedFixtureDatabase(label: string) {
  const databaseUrl = getDatabaseUrl();
  const supabaseUrl = getSupabaseUrl();
  assertE2EMutationsAllowed({ label });
  if (process.env.E2E_ALLOW_MUTATIONS !== "1") {
    throw new Error(`Generated ${label} fixtures require E2E_ALLOW_MUTATIONS=1.`);
  }
  const message = `Generated ${label} fixtures require loopback Auth and database targets.`;
  assertLoopbackFixtureTarget(databaseUrl, ["postgres:", "postgresql:"], message);
  assertLoopbackFixtureTarget(supabaseUrl, ["http:"], message);
  const pool = new Pool({
    connectionString: databaseUrl, application_name: `e2e:${label}`,
    connectionTimeoutMillis: 5_000, query_timeout: 5_000,
  });
  return { pool, supabaseUrl };
}

// Creates one confirmed user with a runtime-generated password in its own organization, client and sender.
export async function createGeneratedIdentity(
  pool: Pool,
  supabaseUrl: string,
  role: GeneratedRole,
  options: IdentityOptions,
): Promise<GeneratedIdentity> {
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!serviceKey) throw new Error(`Generated ${options.label} fixtures require an isolated Auth Admin binding.`);

  const service = createSupabaseClient(supabaseUrl, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { fetch: (input, init) => fetch(input, {
      ...init, redirect: "error", signal: AbortSignal.timeout(10_000),
    }) },
  });
  const email = `${options.emailPrefix ?? "e2e-" + role.replace(/_/g, "-")}-${randomUUID()}@example.invalid`;
  const password = randomBytes(24).toString("base64url") + "A1!";
  const { data, error } = await service.auth.admin.createUser({ email, password, email_confirm: true });
  if (error || !data.user) throw new Error(`Generated ${role} for ${options.label} could not be provisioned.`);

  const { createClient, createOrganization, createSender, createUser } = await import(
    "../../integration/helpers/tenant-utils.js"
  );
  const names = options.names ?? {};
  const organization = await createOrganization(pool, names.organization ?? `E2E ${options.label}`, {
    locale: options.locale ?? "en",
  });
  const client = await createClient(pool, organization.id, names.client ?? `E2E ${options.label} client`);
  const senderId: string = await createSender(pool, client.id, names.sender ?? `E2E ${options.label} sender`);
  const scope_type = ROLE_SCOPES[role];
  const accessScopeId = scope_type === "client" ? client.id : scope_type === "sender" ? senderId : undefined;
  await createUser(pool, organization.id, email, {
    id: data.user.id, userType: role, accessScopeType: scope_type, accessScopeId,
    ...(scope_type === "tenant" ? { rbacTemplateKey: role } : {}),
  });
  return {
    email, password, userId: data.user.id, user_type: role, scope_type,
    organizationId: organization.id, clientId: client.id, senderId,
  };
}

// Opens the fixture database, creates the identity and any per-spec rows, then closes the pool.
export async function provisionGeneratedIdentity<T = Record<string, never>>(
  role: GeneratedRole,
  options: IdentityOptions & { seed?: (pool: Pool, identity: GeneratedIdentity) => Promise<T> },
): Promise<GeneratedIdentity & T> {
  const { pool, supabaseUrl } = openGeneratedFixtureDatabase(options.label);
  try {
    const identity = await createGeneratedIdentity(pool, supabaseUrl, role, options);
    const extra = options.seed ? await options.seed(pool, identity) : ({} as T);
    return { ...identity, ...extra };
  } finally {
    await pool.end();
  }
}
