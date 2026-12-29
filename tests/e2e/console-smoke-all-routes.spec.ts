import { test, expect, type Page } from "@playwright/test";
import { getConsoleBasePath } from "./utils/base-paths";
import { CONSOLE_SIGN_IN_REQUIRED, expectConsoleRouteState } from "./utils/console-route-state";
import { buildCoverageRoutes } from "./utils/coverage-routes";
import { assertNoAppErrorReload } from "./utils/error-guards";
import {
  assertSingleAppShellSidebar,
} from "./utils/layout-guards";
import {
  captureRuntimeErrors,
} from "./utils/runtime-errors";
import {
  partitionRoutesIntoShards,
  runBoundedRouteSweep,
} from "./utils/smoke-route-shards";

/**
 * Console Smoke Test -- All Routes (Dynamic Discovery)
 *
 * Discovers every Console route via `buildCoverageRoutes("console")` and asserts:
 *  - Each protected route shows exactly one sign-in gate when visited without a session
 *  - No app-error-reload boundary is rendered
 *  - No unexpected runtime/console errors fire
 *  - The app shell sidebar renders exactly once when authenticated
 *
 * Static round-robin shards keep Playwright `--list` deterministic and keep
 * every shard well within the default 60s test timeout without dropping routes.
 */

const consoleBasePath = getConsoleBasePath();
const CONSOLE_SMOKE_SHARD_COUNT = 12;
const CONSOLE_SMOKE_CONCURRENCY = 2;

/** Routes ending with /new typically render without the app shell sidebar. */
function shouldSkipSidebar(routePath: string): boolean {
  return /\/new\/?$/.test(routePath);
}

/** Derive a human-readable test label from a full route path. */
function routeLabel(routePath: string, basePath: string): string {
  const stripped = basePath && routePath.startsWith(basePath)
    ? routePath.slice(basePath.length) || "/"
    : routePath || "/";
  return stripped === "/" ? "/ (dashboard)" : stripped;
}

let discoveredRoutes: string[] | null = null;

test.beforeAll(async () => {
  discoveredRoutes = await buildCoverageRoutes("console", consoleBasePath);
});

async function smokeConsoleRoute(page: Page, fullPath: string) {
  const label = routeLabel(fullPath, consoleBasePath);
  const skipSidebar = shouldSkipSidebar(fullPath);
  const capture = captureRuntimeErrors(page, { allowOpaqueLocal503: true });

  try {
    await page.goto(fullPath || "/", {
      waitUntil: "domcontentloaded",
      timeout: 60_000,
    });

    await expectConsoleRouteState(page, fullPath, {
      expected: CONSOLE_SIGN_IN_REQUIRED,
      otherStates: /^console-.*-(ready|error|blocked|not-found)$/,
      timeout: 30_000,
    });

    // No error boundary
    await assertNoAppErrorReload(page);

    // Sidebar should render exactly once (when the shell is present)
    if (!skipSidebar) {
      const sidebar = page.locator(
        '[data-testid="console-app-shell-sidebar"]'
      );
      if ((await sidebar.count()) > 0) {
        await assertSingleAppShellSidebar(page, "console");
      }
    }
  } finally {
    capture.dispose();
  }

  // Allow noise errors that are common in local dev (503s, RSC fetches)
  // but still assert no real page errors.
  const filteredPageErrors = capture.pageErrors.filter(
    (msg) => !msg.includes("Failed to fetch RSC payload")
  );
  expect(
    filteredPageErrors,
    `${label}: unexpected page errors: ${filteredPageErrors.join(" | ")}`
  ).toEqual([]);
}

test.describe("console smoke -- all routes", () => {
  test("route discovery returned results", () => {
    expect(
      discoveredRoutes,
      "buildCoverageRoutes('console') must return a non-empty array"
    ).toBeTruthy();
    expect(discoveredRoutes!.length).toBeGreaterThan(0);
  });

  for (let shardIndex = 0; shardIndex < CONSOLE_SMOKE_SHARD_COUNT; shardIndex += 1) {
    test(`smoke discovered routes (shard ${shardIndex + 1}/${CONSOLE_SMOKE_SHARD_COUNT})`, async ({
      context,
    }) => {
      const routes = discoveredRoutes ?? [];
      expect(routes.length).toBeGreaterThan(0);
      const shardRoutes =
        partitionRoutesIntoShards(routes, CONSOLE_SMOKE_SHARD_COUNT)[shardIndex] ?? [];
      expect(shardRoutes.length).toBeGreaterThan(0);

      const workerCount = Math.min(CONSOLE_SMOKE_CONCURRENCY, shardRoutes.length);
      const pages = await Promise.all(
        Array.from({ length: workerCount }, () => context.newPage())
      );
      try {
        await runBoundedRouteSweep(shardRoutes, workerCount, async (fullPath, workerIndex) => {
          await smokeConsoleRoute(pages[workerIndex]!, fullPath);
        });
      } finally {
        await Promise.all(pages.map((workerPage) => workerPage.close()));
      }
    });
  }
});
