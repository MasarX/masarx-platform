import { randomBytes, randomUUID } from "node:crypto";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { createServerClient } from "@supabase/ssr";
import { createClient } from "@supabase/supabase-js";
import { Pool, type PoolClient } from "pg";
import { seedBrowserAuthSession } from "../utils/browser-auth";
import { getDatabaseUrl, getSupabaseAnonKey, getSupabaseUrl } from "../utils/env";
import {
  readInviteFromLocalMailbox, requireLoopbackTestUrl, type InviteMailboxFailureReason,
} from "../utils/tenant-user-invite-mail";

const mailboxErrorMessages: Record<InviteMailboxFailureReason, string> = {
  "no matching message": "Tenant invite: recipient mailbox had no matching message",
  "received default password reset email": "Tenant invite: recipient mailbox received default password reset email",
  "received support only email": "Tenant invite: recipient mailbox received support only email",
  "confirmation email missing valid bound link": "Tenant invite: recipient mailbox confirmation email missing valid bound link",
  "received unrecognized html": "Tenant invite: recipient mailbox received unrecognized html",
};

async function readInviteProviderState(database: URL, requestId: string): Promise<"accepted" | "failed" | "unknown" | "unexpected"> {
  const pool = new Pool({ connectionString: database.href, connectionTimeoutMillis: 5_000, query_timeout: 5_000 });
  try {
    const { withFixtureAdminContext } = await import("../../integration/helpers/tenant-utils.js");
    const state = await withFixtureAdminContext(pool, async (db: PoolClient) => {
      const { rows } = await db.query(
        "SELECT provider_state FROM public.tenant_user_invite_requests WHERE id = $1",
        [requestId],
      );
      return rows[0]?.provider_state;
    });
    if (state === "accepted" || state === "failed" || state === "unknown") return state;
    return "unexpected";
  } finally {
    await pool.end();
  }
}

const inviteRoute = "/api/tenant-user-invite";
const inviteeType = "account_manager";
const generatedEmail = () => `invite-ci-${randomUUID()}@example.invalid`;
const generatedPassword = () => randomBytes(24).toString("base64url");
const authFetch: typeof fetch = (input, init) => fetch(input, {
  ...init, redirect: "error", signal: AbortSignal.timeout(10_000),
});

function inviteBindings(baseURL: string | undefined) {
  const consoleUrl = requireLoopbackTestUrl(baseURL ?? "", "Console");
  const supabase = requireLoopbackTestUrl(getSupabaseUrl(), "Supabase");
  const mailbox = requireLoopbackTestUrl(process.env.CI_INVITE_MAILBOX_URL ?? "", "Mailbox");
  const database = requireLoopbackTestUrl(getDatabaseUrl(), "Database");
  if ([consoleUrl, supabase, mailbox].some((url) => url.href !== `${url.origin}/` || !["http:", "https:"].includes(url.protocol))
      || !["postgres:", "postgresql:"].includes(database.protocol) || database.search || database.hash) {
    throw new Error("Tenant invite: invalid disposable service bindings");
  }
  return { consoleUrl, supabase, mailbox, database };
}

async function provisionManager(database: URL, supabase: URL) {
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!serviceKey) throw new Error("Tenant invite: missing disposable Auth Admin binding");
  const pool = new Pool({ connectionString: database.href, connectionTimeoutMillis: 5_000, query_timeout: 5_000 });
  try {
    const { createOrganization, createUser, withFixtureAdminContext } = await import("../../integration/helpers/tenant-utils.js");
    const admin = createClient(supabase.origin, serviceKey, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      global: { fetch: authFetch },
    });
    const email = generatedEmail();
    const password = generatedPassword();
    const { data, error } = await admin.auth.admin.createUser({ email, password, email_confirm: true });
    if (error || !data.user) throw new Error("Generated manager Auth provisioning failed");
    const organization = await createOrganization(pool, "Tenant invite browser fixture", { locale: "en" });
    await createUser(pool, organization.id, email, { id: data.user.id, fullName: "Invite Manager", userType: "ops_admin" });
    const roleId = await withFixtureAdminContext(pool, async (db: PoolClient) => {
      const { rows } = await db.query(
        `INSERT INTO public.rbac_roles (organization_id, key, name)
         VALUES ($1, 'invite_browser_member', 'Invite Browser Member') RETURNING id`,
        [organization.id],
      );
      return rows[0].id;
    });
    return { email, password, organizationId: organization.id, roleId };
  } catch {
    throw new Error("Tenant invite: generated manager provisioning failed");
  } finally {
    await pool.end();
  }
}

async function submitInvite(manager: Page, origin: string, button: Locator) {
  const [response] = await Promise.all([
    manager.waitForResponse((candidate) => candidate.url() === `${origin}${inviteRoute}` && candidate.request().method() === "POST"),
    button.click(),
  ]);
  expect(response.status(), "Tenant invite: Console did not record the manager request").toBe(202);
  const receipt = await response.json().catch(() => null);
  expect(receipt?.ok === true && receipt.code === "invite_request_recorded" &&
    typeof receipt.request_id === "string" && /^[0-9a-f-]{36}$/.test(receipt.request_id),
  "Tenant invite: server did not return an invitation receipt").toBe(true);
  return receipt.request_id as string;
}

async function issueInvitation(manager: Page, baseURL: string | undefined) {
  const { consoleUrl, supabase, mailbox, database } = inviteBindings(baseURL);
  const { organizationId, roleId, email, password } = await provisionManager(database, supabase);
  await seedBrowserAuthSession({ page: manager, surfaceOrigin: consoleUrl.origin, email, password, label: "invite manager" })
    .catch(() => { throw new Error("Tenant invite: generated manager sign-in failed"); });
  await manager.goto("/");
  await expect(manager.locator('[data-navigation-registry-state="ready"]'),
    "Tenant invite: manager navigation registry did not load").toBeVisible();
  await manager.getByTestId("console-navigation-expand-all").click();
  const users = manager.getByTestId("navigation-list").getByTestId("navigation-item-console-users").getByRole("link", { name: "Users", exact: true });
  await expect(users, "Tenant invite: manager cannot see Users in the navigation").toBeVisible();
  await users.click();
  const inviteLink = manager.getByRole("link", { name: "Invite user", exact: true });
  await expect(inviteLink, "Tenant invite: manager cannot see the invite link").toBeVisible();
  await inviteLink.click();
  await expect(manager.getByTestId("console-tenant-user-invite-ready"), "Tenant invite: manager cannot open the invite form").toBeVisible();
  const form = manager.getByTestId("tenant-user-invite");
  const recipient = generatedEmail();
  await form.getByLabel("Email", { exact: true }).fill(recipient);
  await form.getByLabel("Full name").fill("Invite Browser Member");
  await form.getByLabel("User type").selectOption(inviteeType);
  await form.getByLabel("Tenant role").selectOption(roleId);
  const requestId = await submitInvite(manager, consoleUrl.origin, form.getByRole("button", { name: "Invite user" }));
  const providerState = await readInviteProviderState(database, requestId);
  if (providerState !== "accepted") {
    throw new Error(`Tenant invite: provider dispatch returned ${providerState}`);
  }
  const callback = new URL("/auth/invite-confirm", consoleUrl);
  const link = await readInviteFromLocalMailbox({ mailbox, email: recipient, callback, requestId })
    .catch((error: unknown) => {
      const reason = error && typeof error === "object" && "mailboxReason" in error
        ? (error as { mailboxReason?: unknown }).mailboxReason
        : undefined;
      const message = typeof reason === "string" && Object.prototype.hasOwnProperty.call(mailboxErrorMessages, reason)
        ? mailboxErrorMessages[reason as InviteMailboxFailureReason]
        : "Tenant invite: recipient mailbox did not supply the bound confirmation link";
      throw new Error(message);
    });
  return { link, form, consoleUrl, supabase, recipient, organizationId, requestId };
}

async function confirmInvitation(page: Page, link: URL) {
  const callback = `${link.origin}${link.pathname}`;
  // Playwright's action errors can include the fragment or password. Keep only the checkpoint.
  const response = await page.goto(link.href).catch(() => null);
  expect(response?.status(), "Tenant invite: confirmation page did not load").toBe(200);
  expect(response?.headers()["referrer-policy"], "Tenant invite: confirmation page did not restrict referrers to same-origin").toBe("same-origin");
  expect(response?.headers()["content-security-policy"], "Tenant invite: confirmation page lost its route policy").toContain("default-src 'none'");
  const accept = page.getByRole("button", { name: "Accept invitation" });
  await expect(accept, "Tenant invite: browser did not enable confirmation from the mailbox link").toBeEnabled();
  expect(new URL(page.url()).hash === "", "Tenant invite: confirmation page did not clear the fragment").toBe(true);
  await page.getByLabel("New password").fill(generatedPassword())
    .catch(() => { throw new Error("Tenant invite: new password field could not be filled"); });
  const [submission] = await Promise.all([
    page.waitForResponse((candidate) => candidate.url() === callback && candidate.request().method() === "POST"),
    accept.click(),
  ]).catch(() => { throw new Error("Tenant invite: confirmation form did not submit to Console"); });
  expect(submission.status(), "Tenant invite: confirmation did not return a server redirect").toBe(303);
  expect(submission.headers()["referrer-policy"], "Tenant invite: confirmation redirect did not suppress referrers").toBe("no-referrer");
  return submission.headers().location;
}

async function sessionFromBrowser(page: Page, consoleUrl: URL, supabase: URL) {
  const cookies = await page.context().cookies(consoleUrl.origin);
  return createServerClient(supabase.origin, getSupabaseAnonKey(), {
    db: { schema: "api" },
    global: { fetch: authFetch },
    cookies: { getAll: () => cookies, setAll: () => undefined },
  });
}

test("a mailbox invite establishes a tenant session after manager confirmation", async ({ page, browser, baseURL }) => {
  const invite = await issueInvitation(page, baseURL);
  const context = await browser.newContext();
  try {
    const recipient = await context.newPage();
    const landing = await confirmInvitation(recipient, invite.link);
    expect(landing === new URL("/?invite=accepted_pending_manager", invite.consoleUrl).href,
      "Tenant invite: server did not accept the invitation pending manager confirmation").toBe(true);
    const session = await sessionFromBrowser(recipient, invite.consoleUrl, invite.supabase);
    const { data: auth, error: authError } = await session.auth.getUser();
    expect(!authError && auth.user?.email === invite.recipient, "Tenant invite: browser session belongs to the wrong account").toBe(true);
    const pending = await session.rpc("ui_me_v1");
    expect(pending.error?.message === "ui_me_v1 requires a Console user profile",
      "Tenant invite: tenant identity was available before manager confirmation").toBe(true);

    const confirmed = await submitInvite(page, invite.consoleUrl.origin, invite.form.getByRole("button", { name: /^Check this request again/ }));
    expect(confirmed === invite.requestId, "Tenant invite: manager confirmation used a different request").toBe(true);

    const { data: identity, error } = await session.rpc("ui_me_v1");
    expect(!error && identity?.user?.id === auth.user?.id && identity?.user?.user_type === inviteeType &&
      identity?.org?.id === invite.organizationId && identity?.access_scope?.scope_type === "tenant" &&
      identity?.access_scope?.scope_id === null, "Tenant invite: session is missing the invited tenant identity and scope").toBe(true);
  } finally {
    await context.close();
  }
});

test("a used mailbox invitation cannot establish another session", async ({ page, browser, baseURL }) => {
  const invite = await issueInvitation(page, baseURL);
  const firstVisit = await browser.newContext();
  try {
    const landing = await confirmInvitation(await firstVisit.newPage(), invite.link);
    expect(landing === new URL("/?invite=accepted_pending_manager", invite.consoleUrl).href,
      "Tenant invite: first confirmation did not consume the invitation").toBe(true);
  } finally {
    await firstVisit.close();
  }

  const secondVisit = await browser.newContext();
  try {
    const visitor = await secondVisit.newPage();
    const landing = await confirmInvitation(visitor, invite.link);
    expect(landing === new URL("/?error=invite_confirmation_failed", invite.consoleUrl).href,
      "Tenant invite: server did not reject the used invitation").toBe(true);
    const session = await sessionFromBrowser(visitor, invite.consoleUrl, invite.supabase);
    const { data, error } = await session.auth.getUser();
    expect(data.user === null && error?.name === "AuthSessionMissingError",
      "Tenant invite: used invitation gave a fresh browser an Auth session").toBe(true);
  } finally {
    await secondVisit.close();
  }
});
