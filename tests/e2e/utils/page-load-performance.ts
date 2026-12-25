import { expect, test, type Locator, type Page } from "@playwright/test";
import { expectSignedIn, signInWithPassword } from "./auth";
import { getConsoleBaseUrl, getPortalBaseUrl } from "./base-urls";
import { isStrictE2EEnv } from "./env";
import { provisionGeneratedIdentity, type GeneratedRole } from "./generated-identity";
import { discoverResourcePath } from "./navigation";
import {
  assertNavigationPerformance,
  assertWebVitals,
  installWebVitalsObserver,
} from "./performance";
import {
  observePortalLargestPaint,
  reportPortalLoadTiming,
} from "./portal-performance-timing";

const LCP_MAX_MS = Number(process.env.PERF_LCP_MAX_MS || "2500");
const CLS_MAX = Number(process.env.PERF_CLS_MAX || "0.1");
const RESOURCE_LIST_LIMIT = Number(process.env.PERF_RESOURCE_LIST_LIMIT || "10");
// The generated organization starts empty, so seed one full list page for the budget to measure.
const SEEDED_SHIPMENTS =
  Number.isFinite(RESOURCE_LIST_LIMIT) && RESOURCE_LIST_LIMIT > 0 ? Math.floor(RESOURCE_LIST_LIMIT) : 10;

const strict = isStrictE2EEnv();
const STRICT_PAGE_LOAD_MAX_MS = Number(process.env.PERF_PAGE_LOAD_MAX_MS || "3000");
const LOCAL_PAGE_LOAD_MAX_MS = Number(
  process.env.PERF_LOCAL_PAGE_LOAD_MAX_MS || process.env.PERF_PAGE_LOAD_MAX_MS || "6000",
);
const PAGE_LOAD_MAX_MS =
  strict || process.env.CI === "true" ? STRICT_PAGE_LOAD_MAX_MS : LOCAL_PAGE_LOAD_MAX_MS;
const warmRouteEnv = process.env.PERF_WARM_ROUTE_BEFORE_MEASURE;
// Measure steady-state route performance, not first-hit dev/serverless bootstrap.
const WARM_ROUTE_BEFORE_MEASURE =
  typeof warmRouteEnv === "string"
    ? warmRouteEnv !== "false"
    : true;

type PageTarget = {
  label: string;
  href: string;
  readySelector: string;
};

type PageLoadConfig = {
  label: "console" | "portal";
  baseUrl: () => string;
  authTestId: string;
  role: GeneratedRole;
  getResourcePath: () => Promise<string>;
  targets: (baseUrl: string, resourcePath: string) => PageTarget[];
};

async function expectAnyLocatorVisible(locator: Locator) {
  await expect
    .poll(async () => {
      const count = await locator.count();
      for (let index = 0; index < count; index += 1) {
        if (await locator.nth(index).isVisible()) return true;
      }
      return false;
    })
    .toBe(true);
}

async function warmLocalRouteAssets(page: Page) {
  await page.waitForLoadState("load", { timeout: 60_000 }).catch(() => null);
  await page
    .evaluate(async () => {
      await (document.fonts?.ready ?? Promise.resolve());
    })
    .catch(() => null);
}

function withResourceListLimit(path: string) {
  if (!Number.isFinite(RESOURCE_LIST_LIMIT) || RESOURCE_LIST_LIMIT <= 0) {
    return path;
  }
  const [pathname, query = ""] = path.split("?");
  const params = new URLSearchParams(query);
  params.set("limit", String(Math.floor(RESOURCE_LIST_LIMIT)));
  const serialized = params.toString();
  return serialized ? `${pathname}?${serialized}` : pathname;
}

function definePageLoadPerformanceTests(config: PageLoadConfig) {
  test.describe(`${config.label} page load performance`, () => {
    const baseUrl = config.baseUrl();
    const targetLabels = ["dashboard", "resource list"] as const;

    for (const targetLabel of targetLabels) {
      test(`${config.label} ${targetLabel} loads within ${PAGE_LOAD_MAX_MS}ms`, { tag: "@nightly-phases" }, async ({
        page,
      }) => {
        const phaseTimings: Record<string, number> = {};
        const timedStep = (name: string, run: () => Promise<void>) => test.step(name, async () => {
          const start = Date.now();
          try {
            await run();
          } finally {
            phaseTimings[name] = Date.now() - start;
          }
        });

        const resourcePath = targetLabel === "resource list"
          ? await test.step("Discover resource path", config.getResourcePath)
          : "/resources/shipments";
        const targets = config.targets(baseUrl, resourcePath);
        const target = targets.find((entry) => entry.label === targetLabel);
        if (!target) throw new Error("Missing page load target: " + targetLabel);
        test.setTimeout(120_000);
        const user = await test.step("Provision generated identity and shipments", () => provisionGeneratedIdentity(config.role, {
          label: `${config.label}-page-load`,
          seed: async (pool, { organizationId, clientId }) => {
            const { createShipment } = await import("../../integration/helpers/tenant-utils.js");
            for (let index = 0; index < SEEDED_SHIPMENTS; index += 1) {
              await createShipment(pool, { organizationId, clientId });
            }
            return {};
          },
        }));

        const ready = page.locator(target.readySelector);
        const measuredNavigation = "Measured navigation to ready state";
        let measuredStart = 0;
        try {
          await timedStep("Authenticate", async () => {
            await page.goto(baseUrl);
            const authGate = page.getByTestId(config.authTestId);
            if (await authGate.isVisible()) {
              await signInWithPassword(page, user.email, user.password);
            }
            await expectSignedIn(page, user.email, user.scope_type);
          });

          if (WARM_ROUTE_BEFORE_MEASURE) {
            await timedStep("Warm navigation", async () => {
              await page.goto(target.href, { waitUntil: "domcontentloaded", timeout: 60_000 });
            });
            await timedStep("First ready state", () => expectAnyLocatorVisible(ready));
            await timedStep("Warm route assets", () => warmLocalRouteAssets(page));
          }

          await installWebVitalsObserver(page);
          if (config.label === "portal") {
            await observePortalLargestPaint(page);
          }

          await timedStep(measuredNavigation, async () => {
            measuredStart = Date.now();
            const navigation = { waitUntil: "domcontentloaded", timeout: 60_000 } as const;
            await test.step("Load measured document", () => WARM_ROUTE_BEFORE_MEASURE
              ? page.reload(navigation)
              : page.goto(target.href, navigation));
            await timedStep(
              WARM_ROUTE_BEFORE_MEASURE ? "Wait for measured ready state" : "First ready state",
              () => expectAnyLocatorVisible(ready),
            );
          });
        } finally {
          await test.info().attach("page-load-phase-timings", {
            body: JSON.stringify(phaseTimings),
            contentType: "application/json",
          });
        }

        const loadTime = phaseTimings[measuredNavigation];
        try {
          if (config.label === "portal" && targetLabel === "resource list") {
            await test.step("Check populated shipment list", async () => {
              await expect(page.getByTestId("portal-resource-table").locator("tbody tr")).toHaveCount(SEEDED_SHIPMENTS);
            });
          }
          await test.step("Check page load budget", () => {
            expect(
              loadTime,
              `${config.label} ${target.label} page load (${loadTime}ms) should be under ${PAGE_LOAD_MAX_MS}ms`,
            ).toBeLessThanOrEqual(PAGE_LOAD_MAX_MS);
          });

          const navMetrics = await test.step("Check navigation timing budgets", () => assertNavigationPerformance(page));
          const vitals = await test.step("Check web vital budgets", async () => {
            const readings = await assertWebVitals(page);

            if (readings.lcp !== null) {
              expect(
                readings.lcp,
                `${config.label} ${target.label} LCP (${readings.lcp}ms) should be under ${LCP_MAX_MS}ms`,
              ).toBeLessThanOrEqual(LCP_MAX_MS);
            }
            expect(
              readings.cls,
              `${config.label} ${target.label} CLS (${readings.cls}) should be under ${CLS_MAX}`,
            ).toBeLessThanOrEqual(CLS_MAX);
            return readings;
          });

          console.log(
            `[perf] ${config.label}/${target.label}: load=${loadTime}ms` +
              ` nav=${navMetrics.duration ?? "N/A"}ms` +
              ` ttfb=${navMetrics.ttfb ?? "N/A"}ms` +
              ` lcp=${vitals.lcp ?? "N/A"}ms` +
              ` cls=${vitals.cls}` +
              ` fcp=${vitals.fcp ?? "N/A"}ms`,
          );
        } finally {
          if (config.label === "portal") {
            await reportPortalLoadTiming(page, target.label, measuredStart, loadTime);
          }
        }
      });
    }
  });
}

export function defineConsolePageLoadPerformanceTests() {
  const getResourcePath = async () =>
    (await discoverResourcePath("console")) ?? "/resources/shipments";

  definePageLoadPerformanceTests({
    label: "console",
    baseUrl: getConsoleBaseUrl,
    authTestId: "console-auth-required",
    role: "ops_admin",
    getResourcePath,
    targets: (baseUrl, resourcePath) => [
      {
        label: "dashboard",
        href: baseUrl,
        readySelector: '[data-testid="console-dashboard-ready"]',
      },
      {
        label: "resource list",
        href: `${baseUrl}${withResourceListLimit(resourcePath)}`,
        readySelector: '[data-testid="console-resource-ready"]',
      },
    ],
  });
}

export function definePortalPageLoadPerformanceTests() {
  const getResourcePath = async () =>
    (await discoverResourcePath("portal", "shipments")) ?? "/resources/shipments";

  definePageLoadPerformanceTests({
    label: "portal",
    baseUrl: getPortalBaseUrl,
    authTestId: "portal-auth-required",
    role: "client_admin",
    getResourcePath,
    targets: (baseUrl, resourcePath) => [
      {
        label: "dashboard",
        href: baseUrl,
        readySelector: '[data-testid="portal-dashboard-ready"]',
      },
      {
        label: "resource list",
        href: `${baseUrl}${withResourceListLimit(resourcePath)}`,
        // The list reads its rows in the browser, so the page counts as ready once they show.
        readySelector: '[data-testid="portal-resource-table"][data-state="ready"]',
      },
    ],
  });
}
