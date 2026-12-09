import { readFileSync } from "node:fs";
import type { BrowserContext, Request, Response } from "@playwright/test";
import * as sweepRoles from "../../../config/dev/sweep-roles.json";
import { isPasswordGrantTokenRequest } from "./auth-request";
import { findSupabaseSessionIdentity } from "./auth-session";
import { getConsoleBaseUrl, getPortalBaseUrl } from "./base-urls";

export const CONSOLE_AUTH_GATE = "console-auth-required";
export const CONSOLE_SIGNED_IN_SHELL = "console-app-shell-account-open";

type SweepRole = keyof typeof sweepRoles;
const portalAccounts = { rows: "sender_user", "other-rows": "sender_user_other", empty: "sender_user_empty" } as const;
type PortalCase = keyof typeof portalAccounts;
type SweepAccount = SweepRole | (typeof portalAccounts)[PortalCase] | "ops_admin";
type Credentials = { email: string; password: string };
type FixtureAccount = Credentials & { scopeId?: unknown; shipment?: { id?: unknown; tracking_number?: unknown } };
const timeout = 10_000;

export function readSweepAccount(accountKey: SweepAccount): FixtureAccount {
  try {
    const file = process.env.E2E_SWEEP_CREDENTIALS_FILE?.trim();
    if (!file || (!Object.hasOwn(sweepRoles, accountKey) &&
        !Object.values(portalAccounts).some(key => key === accountKey) &&
        !(accountKey === "ops_admin" && process.env.SWEEP_CONSOLE_ROTATION === "1"))) {
      throw new Error();
    }
    const accounts = JSON.parse(readFileSync(file, "utf8")) as Partial<
      Record<SweepAccount, Partial<FixtureAccount>>
    >;
    const account = accounts[accountKey];
    if (
      typeof account?.email !== "string" ||
      typeof account.password !== "string" ||
      !account.email.trim() ||
      !account.password.trim()
    ) {
      throw new Error();
    }
    return { ...account, email: account.email.trim(), password: account.password };
  } catch {
    throw new Error("FIXTURE_UNAVAILABLE");
  }
}

function isPasswordGrant(request: Request) {
  return isPasswordGrantTokenRequest({
    method: request.method(),
    url: request.url(),
  });
}

// Use a fresh test context with automatic recording disabled before loading credentials.
export async function strictConsoleSignIn(
  context: BrowserContext,
  account: SweepRole | Credentials,
  route: string,
) {
  const credentials = typeof account === "string" ? readSweepAccount(account) : account;
  return strictSignIn(context, credentials, "console", route);
}

export async function strictPortalSenderSignIn(context: BrowserContext, state: PortalCase) {
  const account = readSweepAccount(portalAccounts[state]);
  const { scopeId, shipment } = account;
  const reference = shipment?.tracking_number;
  if (typeof scopeId !== "string" || !scopeId ||
      (state === "empty" ? shipment !== undefined : typeof reference !== "string" || !reference)) {
    throw new Error("FIXTURE_UNAVAILABLE");
  }
  let excludedReference: string | undefined;
  if (state !== "empty") {
    const other = readSweepAccount(portalAccounts[state === "rows" ? "other-rows" : "rows"]);
    const otherReference = other.shipment?.tracking_number;
    if (typeof other.scopeId !== "string" || !other.scopeId || other.scopeId === scopeId ||
        typeof otherReference !== "string" || !otherReference || otherReference === reference) {
      throw new Error("FIXTURE_UNAVAILABLE");
    }
    excludedReference = otherReference;
  }
  const page = await strictSignIn(context, account, "portal", "/");
  return { page, scopeId, reference: typeof reference === "string" ? reference : null, excludedReference };
}

async function strictSignIn(context: BrowserContext, { email, password }: Credentials, app: "console" | "portal", route: string) {
  const authGate = app === "console" ? CONSOLE_AUTH_GATE : "portal-auth-required";
  let failure = "SIGN_IN_FAILED/FORM_NOT_READY";
  let passwordRequests = 0;
  let grantResponseReceived = false;
  try {
    const page = await context.newPage();
    const url = new URL(route, app === "console" ? getConsoleBaseUrl() : getPortalBaseUrl());
    const countGrants = (request: Request) => {
      if (isPasswordGrant(request)) passwordRequests += 1;
    };
    const expectedAuthOrigin = process.env.E2E_EXPECTED_AUTH_ORIGIN;
    if (expectedAuthOrigin) {
      await page.route(
        (candidate) => candidate.pathname === "/auth/v1/token" && candidate.searchParams.get("grant_type") === "password",
        (attempt) => new URL(attempt.request().url()).origin === expectedAuthOrigin ? attempt.continue() : attempt.abort(),
      );
    }
    page.on("request", countGrants);
    try {
      await page.goto(url.href, { waitUntil: "domcontentloaded", timeout });
      const gate = page.getByTestId(authGate);
      const form = page
        .getByTestId(authGate + "-sign-in")
        .and(page.locator('[data-hydrated="true"]'))
        .locator("form");
      await form.waitFor({ state: "visible", timeout });
      if (new URL(page.url()).origin !== url.origin) throw new Error();
      const method = form.locator('input[type="radio"][name="method"][value="password"]');
      if (await method.count()) await method.check({ timeout });
      await Promise.all([
        form.locator('input[name="email"]').waitFor({ state: "visible", timeout }),
        form.locator('input[name="password"]').waitFor({ state: "visible", timeout }),
      ]);

      // Playwright's fill step logs the supplied value. Use the native setter so React sees one input event per field.
      const filled = await form.evaluate((element, { email, password }) => {
        const emailInput = element.querySelector<HTMLInputElement>('input[name="email"]');
        const passwordInput = element.querySelector<HTMLInputElement>('input[name="password"]');
        const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
        if (!emailInput || !passwordInput || !setValue) return false;
        setValue.call(emailInput, email);
        emailInput.dispatchEvent(new Event("input", { bubbles: true }));
        setValue.call(passwordInput, password);
        passwordInput.dispatchEvent(new Event("input", { bubbles: true }));
        return true;
      }, { email, password }, { timeout });
      if (!filled) throw new Error();

      let response: Response | undefined;
      const captureGrantResponse = (result: Response) => {
        if (isPasswordGrant(result.request())) response ??= result;
      };
      // Keep the response subscription active across the click and the response wait.
      page.on("response", captureGrantResponse);
      try {
        await form.locator('button[type="submit"]').click({ timeout });
        try {
          response ??= await page.waitForResponse((result) => isPasswordGrant(result.request()), { timeout });
        } catch (error) {
          failure = passwordRequests === 0
            ? "SIGN_IN_FAILED/NO_GRANT_REQUEST"
            : "SIGN_IN_FAILED/GRANT_NO_RESPONSE";
          throw error;
        }
      } finally {
        page.off("response", captureGrantResponse);
      }
      grantResponseReceived = true;
      if (!response.ok()) {
        failure = "SIGN_IN_FAILED/REJECTED_" + response.status();
        throw new Error();
      }

      failure = "SIGN_IN_FAILED/SHELL_NOT_READY";
      await Promise.all([
        gate.waitFor({ state: "detached", timeout }),
        page.getByTestId(app + "-app-shell-account-open").waitFor({ state: "visible", timeout }),
      ]);
      failure = "SIGN_IN_FAILED/IDENTITY_MISMATCH";
      const cookies = await context.cookies(url.origin);
      if (!findSupabaseSessionIdentity(cookies, email)) throw new Error();

      if (passwordRequests !== 1) throw new Error();
      return page;
    } finally {
      page.off("request", countGrants);
    }
  } catch {
    const wrongRequestCount = passwordRequests > 1 || (grantResponseReceived && passwordRequests === 0);
    throw new Error(wrongRequestCount ? "SIGN_IN_FAILED/REQUEST_COUNT" : failure);
  }
}
