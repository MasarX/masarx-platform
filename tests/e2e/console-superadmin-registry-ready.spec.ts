import { test, expect, type BrowserContext } from "@playwright/test";
import { loadDemoContext } from "./utils/demo-accounts";
import { expectSignedIn, signInWithPassword } from "./utils/auth";
import { getConsoleBaseUrl } from "./utils/base-urls";
import { isStrictE2EEnv } from "./utils/env";
import { fetchUserContext } from "./utils/role-matrix";
import { hasCapability, resolveCapabilitySet } from "./utils/capabilities";
import { assertNoAppErrorReload } from "./utils/error-guards";
import {
  assertSingleAppShellSidebar,
  waitForAppShellHydrated,
} from "./utils/layout-guards";
import { captureRuntimeErrors, expectNoRuntimeErrors } from "./utils/runtime-errors";
import {
  partitionRoutesIntoShards,
  runBoundedRouteSweep,
} from "./utils/smoke-route-shards";

const demoContext = loadDemoContext();
const strict = isStrictE2EEnv();
const REGISTRY_SHARD_COUNT = 16;
const REGISTRY_SHARD_CONCURRENCY = 2;

type StorageState = Awaited<ReturnType<BrowserContext["storageState"]>>;
type UserContext = Awaited<ReturnType<typeof fetchUserContext>>;
type RegistryResource = NonNullable<UserContext["readRegistry"]>["resources"][number];

async function applyStorageState(context: BrowserContext, storageState: StorageState) {
  if (storageState.cookies.length > 0) {
    await context.addCookies(storageState.cookies);
  }
  const originsWithStorage = storageState.origins.filter(
    (entry) => entry.localStorage.length > 0
  );
  if (originsWithStorage.length > 0) {
    await context.addInitScript((origins) => {
      const match = origins.find((entry) => entry.origin === window.location.origin);
      if (!match) return;
      for (const item of match.localStorage) {
        window.localStorage.setItem(item.name, item.value);
      }
    }, originsWithStorage);
  }
}

function resolveExpectedPlatformState(resource: RegistryResource): {
  resourceKey: string;
  expectedState: "console-resource-ready" | "console-resource-blocked";
} {
  const resourceKey = resource.key?.trim();
  expect(resourceKey, "Every registry entry must retain a resource identity").toBeTruthy();
  const scopes = (resource as RegistryResource & { read_scope_types?: unknown }).read_scope_types;
  const explicitScope = Object.prototype.hasOwnProperty.call(resource, "read_scope_types");
  const validScopes = Array.isArray(scopes) && scopes.length > 0
    && new Set(scopes).size === scopes.length
    && scopes.every(scope => typeof scope === "string"
      && ["tenant", "client", "sender", "platform", "global"].includes(scope));
  const platformAllowed = !explicitScope || (validScopes && scopes.includes("platform"));
  return {
    resourceKey: resourceKey!,
    expectedState: platformAllowed ? "console-resource-ready" : "console-resource-blocked",
  };
}

test.describe("console super admin read registry readiness", () => {
  test.skip(!demoContext.available && !strict, demoContext.reason ?? "Demo accounts missing.");

  let superAdmin: (typeof demoContext.users)[number] | null = null;
  let superAdminContext: UserContext | null = null;
  let superAdminResources: RegistryResource[] = [];
  let superAdminStorageState: StorageState | null = null;

  test.beforeAll(async ({ browser }) => {
    if (!demoContext.available) {
      throw new Error(demoContext.reason ?? "Demo accounts missing for strict E2E.");
    }

    superAdmin =
      demoContext.users.find((user) => user.user_type === "super_admin") ??
      demoContext.users.find((user) => user.scope_type === "platform") ??
      null;

    if (!superAdmin) {
      if (strict) {
        throw new Error("No console super admin demo user available.");
      }
      test.skip(true, "No console super admin demo user available.");
      return;
    }

    superAdminContext = await fetchUserContext({
      app: "console",
      email: superAdmin.email,
      password: demoContext.password ?? "",
    });

    superAdminResources = Array.isArray(superAdminContext.readRegistry?.resources)
      ? superAdminContext.readRegistry.resources
      : [];

    if (superAdminResources.length === 0) {
      throw new Error("No ui_read_registry resources available for console.");
    }

    const baseUrl = getConsoleBaseUrl();
    const authContext = await browser.newContext();
    try {
      const authPage = await authContext.newPage();
      await authPage.goto(baseUrl);
      const authGate = authPage.locator('[data-testid="console-auth-required"]');
      if (await authGate.isVisible()) {
        await signInWithPassword(authPage, superAdmin.email, demoContext.password || "");
      }
      await expectSignedIn(authPage, superAdmin.email, superAdmin.scope_type);
      superAdminStorageState = await authContext.storageState();
    } finally {
      await authContext.close();
    }
  });

  test("platform session resolves wildcard capabilities and registry scope metadata", async ({ context }) => {
    expect(superAdmin).toBeTruthy();
    expect(superAdminContext).toBeTruthy();
    expect(superAdminStorageState).toBeTruthy();
    expect(superAdminContext!.me?.capabilities ?? []).toContain("*");
    expect(superAdminContext!.me?.access_scope?.scope_type).toBe("platform");

    const reassignment = superAdminResources.find(
      (entry) => entry.key === "route_stop_reassignment_events"
    ) as (RegistryResource & { read_scope_types?: string[] }) | undefined;
    expect(reassignment?.read_scope_types).toEqual(["tenant"]);

    await applyStorageState(context, superAdminStorageState!);
    const page = await context.newPage();
    const baseUrl = getConsoleBaseUrl();
    const capture = captureRuntimeErrors(page);
    try {
      await page.goto(baseUrl);
      await expectSignedIn(page, superAdmin!.email, superAdmin!.scope_type);
      const accountMenu = page.getByTestId("console-app-shell-account-menu");
      await page.getByTestId("console-app-shell-account-open").click();
      const capabilitiesBadge = accountMenu.getByTestId("ui-context-strip-capabilities");
      await expect(capabilitiesBadge).toContainText("*");
      await page.keyboard.press("Escape");
      await expect(accountMenu).toHaveCount(0);
      await assertSingleAppShellSidebar(page, "console");
      await waitForAppShellHydrated(page, "console");
      await assertNoAppErrorReload(page);
    } finally {
      capture.dispose();
    }

    await expectNoRuntimeErrors(capture, { label: "console super admin session" });
  });

  for (let shardIndex = 0; shardIndex < REGISTRY_SHARD_COUNT; shardIndex += 1) {
    test(`platform checks registry resources against declared read scope (shard ${shardIndex + 1}/${REGISTRY_SHARD_COUNT})`, async ({
      context,
    }) => {
      expect(superAdminStorageState).toBeTruthy();
      expect(superAdminResources.length).toBeGreaterThan(0);

      const shardResources =
        partitionRoutesIntoShards(superAdminResources, REGISTRY_SHARD_COUNT)[shardIndex] ?? [];
      expect(shardResources.length).toBeGreaterThan(0);

      await applyStorageState(context, superAdminStorageState!);
      const baseUrl = getConsoleBaseUrl();
      const workerCount = Math.min(REGISTRY_SHARD_CONCURRENCY, shardResources.length);
      const workers = await Promise.all(
        Array.from({ length: workerCount }, async () => {
          const page = await context.newPage();
          const capture = captureRuntimeErrors(page);
          return { page, capture };
        })
      );

      let sweepFailed = false;
      try {
        await runBoundedRouteSweep(shardResources, workerCount, async (resource, workerIndex) => {
          const { page } = workers[workerIndex]!;
          const { resourceKey, expectedState } = resolveExpectedPlatformState(resource);
          await test.step(resourceKey, async () => {
            await page.goto(`${baseUrl}/resources/${resourceKey}`, {
              waitUntil: "domcontentloaded",
              timeout: 60_000,
            });

            const state = page
              .locator(
                '[data-testid="console-resource-ready"], [data-testid="console-resource-error"], [data-testid="console-resource-blocked"], [data-testid="console-auth-required"], [data-testid="console-context-unavailable"], [data-testid="console-not-found"]'
              )
              .first();
            await expect(state).toBeVisible();
            const stateId = await state.getAttribute("data-testid");
            if (stateId !== expectedState) {
              throw new Error(
                `Expected console resource ${resourceKey} to be ${expectedState}, got ${stateId ?? "unknown"}`
              );
            }

            await assertSingleAppShellSidebar(page, "console");
            await waitForAppShellHydrated(page, "console");
            await assertNoAppErrorReload(page);
          });
        });
      } catch (error) {
        sweepFailed = true;
        throw error;
      } finally {
        for (const worker of workers) {
          worker.capture.dispose();
        }
        await Promise.all(workers.map((worker) => worker.page.close()));
      }

      if (!sweepFailed) {
        for (const worker of workers) {
          await expectNoRuntimeErrors(worker.capture, {
            label: `console super admin registry shard ${shardIndex + 1}/${REGISTRY_SHARD_COUNT}`,
          });
        }
      }
    });
  }

  test("tenant with routes.read can load the tenant-only reassignment registry resource", async ({ page }) => {
    test.setTimeout(120_000);
    if (!demoContext.available) throw new Error(demoContext.reason ?? "Demo accounts missing.");
    const resourceKey = "route_stop_reassignment_events";
    let actor: typeof demoContext.users[number] | undefined;
    for (const user of demoContext.users.filter(entry => entry.scope_type === "tenant")) {
      const context = await fetchUserContext({
        app: "console", email: user.email, password: demoContext.password ?? "",
      });
      if (context.me?.access_scope?.scope_type !== "tenant"
          || !hasCapability(resolveCapabilitySet(context.me?.capabilities), "routes.read")) continue;
      const resource = context.readRegistry?.resources?.find(entry => entry.key === resourceKey) as
        { read_scope_types?: string[] } | undefined;
      expect(resource?.read_scope_types).toEqual(["tenant"]);
      actor = user;
      break;
    }
    if (!actor) throw new Error("Governed tenant demo account with routes.read is required for reassignment readiness.");
    const baseUrl = getConsoleBaseUrl();
    const capture = captureRuntimeErrors(page);
    try {
      await page.goto(baseUrl);
      if (await page.locator('[data-testid="console-auth-required"]').isVisible()) {
        await signInWithPassword(page, actor.email, demoContext.password ?? "");
      }
      await expectSignedIn(page, actor.email, "tenant");
      await page.goto(`${baseUrl}/resources/${resourceKey}`, { waitUntil: "domcontentloaded" });
      await expect(page.getByTestId("console-resource-ready")).toBeVisible();
      await expect(page.getByTestId("console-resource-error")).toHaveCount(0);
      await expect(page.getByTestId("console-resource-blocked")).toHaveCount(0);
      await assertSingleAppShellSidebar(page, "console");
      await waitForAppShellHydrated(page, "console");
      await assertNoAppErrorReload(page);
    } finally {
      capture.dispose();
    }
    await expectNoRuntimeErrors(capture, { label: "console tenant reassignment registry" });
  });
});
