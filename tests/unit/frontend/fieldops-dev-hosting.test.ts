import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { NextRequest } from "next/server";
import { PHASE_PRODUCTION_BUILD } from "next/constants";
import type { NextConfig } from "next";
import loadCustomRoutes, { type Header } from "next/dist/lib/load-custom-routes";
import { proxy } from "../../../apps/console/proxy";
import { proxy as portalProxy } from "../../../apps/portal/proxy";

// Exercise the build configuration without publishing assets into the Console checkout.
jest.mock("../../../scripts/frontend/prepare-map-worker", () => ({ prepareMapWorker: jest.fn() }));

const environmentKeys = ["NEXT_PUBLIC_FIELDOPS_DEV_HOSTING", "MASARX_VERCEL_STAGE", "NEXT_PUBLIC_SUPABASE_URL", "NODE_ENV", "CONSOLE_V2_LEGACY_REDIRECTS"];
let previousEnvironment: Record<string, string | undefined>;
beforeEach(() => {
  previousEnvironment = Object.fromEntries(environmentKeys.map((key) => [key, process.env[key]]));
  delete process.env.CONSOLE_V2_LEGACY_REDIRECTS;
  Object.assign(process.env, { NODE_ENV: "production", NEXT_PUBLIC_SUPABASE_URL: "https://backend.example" });
});
afterEach(() => {
  for (const key of environmentKeys) {
    if (previousEnvironment[key] === undefined) delete process.env[key];
    else process.env[key] = previousEnvironment[key];
  }
});

async function consoleConfig(enabled: boolean) {
  process.env.NEXT_PUBLIC_FIELDOPS_DEV_HOSTING = enabled ? "1" : "0";
  process.env.MASARX_VERCEL_STAGE = "dev";
  let config!: (phase: string, context: object) => Promise<NextConfig & { headers(): Promise<Header[]> }>;
  jest.isolateModules(() => { config = require("../../../apps/console/next.config.js"); });
  return await config(PHASE_PRODUCTION_BUILD, {});
}

test("default Console config retains its existing headers and canonical route behavior", async () => {
  const config = await consoleConfig(false);
  expect(config.skipTrailingSlashRedirect).toBeUndefined();
  expect(config.redirects).toBeUndefined();
  expect(config.rewrites).toBeUndefined();
  const headers = await config.headers();
  expect(headers).toHaveLength(3);
  expect(headers[0]?.headers).toContainEqual({ key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" });
});

test.each([false, true])("invite confirmation omits only the global referrer policy (FieldOps DEV hosting: %s)", async (enabled) => {
  const config = await consoleConfig(enabled);
  const { buildCustomRoute } = require("next/dist/lib/build-custom-route");
  const { buildStaticSecurityHeaders } = require("../../../apps/shared/security-headers");
  const { headers } = await loadCustomRoutes({ ...config, basePath: "", assetPrefix: "", trailingSlash: false, experimental: {} });
  const headersFor = (pathname: string) => Object.fromEntries(headers.flatMap((rule) =>
    new RegExp(buildCustomRoute("header", rule).regex).test(pathname)
      ? rule.headers.map(({ key, value }) => [key, value])
      : []
  ));
  const defaultHeaders: Header["headers"] = buildStaticSecurityHeaders();
  const defaults = Object.fromEntries(defaultHeaders.map(({ key, value }) => [key, value]));
  const { "Referrer-Policy": referrerPolicy, ...inviteHeaders } = defaults;
  expect(referrerPolicy).toBe("strict-origin-when-cross-origin");

  expect(headersFor("/auth/invite-confirm")).toEqual(inviteHeaders);
  expect(headersFor("/auth/invite-confirm/")).toEqual(inviteHeaders);
  for (const pathname of ["/auth/callback", "/auth/callback/", "/auth/sign-out", "/auth/sign-out/", "/api/resource-download", "/api/resource-download/"]) {
    expect(headersFor(pathname)).toEqual({ ...defaults, "Referrer-Policy": "no-referrer" });
  }
  for (const pathname of ["/", "/signin", "/auth/invite-confirm-other", "/auth/invite-confirm/subpath"]) {
    expect(headersFor(pathname)).toEqual(defaults);
  }
  expect(headersFor("/fieldops/")["Referrer-Policy"]).toBe(referrerPolicy);
});

test("DEV FieldOps receives static CSP and permissions only inside its own path", async () => {
  const config = await consoleConfig(true);
  const headers = await config.headers();
  const original = headers.find((rule) => rule.source === "/:path*");
  const fieldops = headers.find((rule) => rule.source === "/fieldops/:path*");
  if (!original || !fieldops) throw new Error("Missing global or FieldOps header rule");
  expect(original.headers).toContainEqual({ key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" });
  expect(fieldops.headers).toContainEqual({ key: "Permissions-Policy", value: "camera=(self), microphone=(), geolocation=(self)" });
  expect(fieldops.headers).toContainEqual({ key: "Cache-Control", value: "public, max-age=0, must-revalidate" });
  const csp = fieldops.headers.find((header) => header.key === "Content-Security-Policy")?.value;
  expect(csp).toContain("script-src 'self'");
  expect(csp).toContain("connect-src 'self' https://backend.example wss://backend.example");
  expect(csp).not.toMatch(/nonce-|strict-dynamic|unsafe-eval|script-src[^;]*unsafe-inline/);
  expect(fieldops.headers.some((header) => header.key === "Service-Worker-Allowed")).toBe(false);
});

test("Next validates the scoped directory rewrite and preserves ordinary Console slash redirects", async () => {
  const config = await consoleConfig(true);
  const { buildCustomRoute } = require("next/dist/lib/build-custom-route");
  const routes = await loadCustomRoutes({ ...config, basePath: "", assetPrefix: "", trailingSlash: false, experimental: {} });
  expect(routes.rewrites.beforeFiles).toEqual([{ source: "/fieldops/", destination: "/fieldops/index.html" }]);
  const { getPathMatch } = require("next/dist/shared/lib/router/utils/path-match");
  const { prepareDestination } = require("next/dist/shared/lib/router/utils/prepare-destination");
  const canonical = routes.redirects.find((route) => route.destination === "/:path");
  if (!canonical) throw new Error("Missing canonical redirect");
  const canonicalRegex = new RegExp(buildCustomRoute("redirect", canonical, ["/_next/"]).regex);
  const match = getPathMatch(canonical.source, { strict: true });
  expect(canonicalRegex.test("/fieldops/")).toBe(false);
  for (const pathname of ["/signin/", "/shipments/123/", "/fieldops-other/", "/fieldops/assets/file/"]) {
    expect(canonicalRegex.test(pathname)).toBe(true);
    const params = match(pathname);
    expect(params).toBeTruthy();
    const destination = prepareDestination({ destination: canonical.destination, params, query: { q: "fixture" }, appendParamsToQuery: false });
    expect(destination.parsedDestination.pathname).toBe(pathname.slice(0, -1));
    expect(destination.parsedDestination.query.q).toBe("fixture");
  }
  expect(match("/")).toBe(false);
  const entry = routes.redirects.find((route) => route.destination === "/fieldops/");
  if (!entry) throw new Error("Missing FieldOps redirect");
  const entryRegex = new RegExp(buildCustomRoute("redirect", entry, ["/_next/"]).regex);
  expect(entryRegex.test("/fieldops")).toBe(true);
  // The production compiler permits an optional slash; strict getPathMatch alone hides a self-redirect.
  for (const pathname of ["/fieldops/", "/fieldops/index.html", "/fieldops/sw.js", "/fieldops-other"]) {
    expect(entryRegex.test(pathname)).toBe(false);
  }
  const entryParams = getPathMatch(entry.source)("/fieldops");
  const destination = prepareDestination({ destination: entry.destination, params: entryParams,
    query: { q: "fixture" }, appendParamsToQuery: false });
  expect(destination.parsedDestination.pathname).toBe("/fieldops/");
  expect(destination.parsedDestination.query.q).toBe("fixture");
  const rewriteRegex = new RegExp(buildCustomRoute("rewrite", routes.rewrites.beforeFiles[0]).regex);
  expect(rewriteRegex.test("/fieldops/")).toBe(true);
});

test("the opted-in Console host redirects legacy pages with their query and leaves FieldOps and handlers in place", () => {
  // Load the build configuration using Node's native TypeScript loader.
  execFileSync(process.execPath, ["-e", `
    const assert = require("node:assert/strict");
    const loadConfig = require("./apps/console/next.config.js");
    const loadCustomRoutes = require("next/dist/lib/load-custom-routes").default;
    const { getPathMatch } = require("next/dist/shared/lib/router/utils/path-match");
    const { prepareDestination } = require("next/dist/shared/lib/router/utils/prepare-destination");
    async function verify() {
      const config = await loadConfig("phase-production-server", {});
      const routes = await loadCustomRoutes({ ...config, basePath: "", assetPrefix: "", trailingSlash: false, experimental: {} });
      const match = (pathname) => {
        for (const rule of routes.redirects) {
          const params = getPathMatch(rule.source, { strict: true })(pathname);
          if (params) return { rule, params };
        }
      };
      const origin = "https://console-v2.example";
      const cases = [
        ["/", "/"],
        ["/dashboard", "/"],
        ["/overview", "/"],
        ["/operations/customer-shipment-changes", "/support/cases?view=changes"],
        ["/operations/public-tracking-requests", "/support/cases?view=changes"],
        ["/signin", "/login"],
        ["/integrations/plugins/new", "/integrations/plugin-studio"],
        ["/integrations/plugins/demo/versions/v1", "/integrations/catalog"],
      ];
      for (const [source, target] of cases) {
        const { rule, params } = match(source);
        assert.equal(rule.destination, origin + target);
        assert.equal(rule.permanent, false);
        const query = { focus: ["first", "second"], q: "a+b" };
        const result = prepareDestination({ destination: rule.destination, params, query, appendParamsToQuery: false });
        assert.deepEqual({ ...result.parsedDestination.query }, { ...query, ...Object.fromEntries(new URL(rule.destination).searchParams) });
      }
      const { LEGACY_RESOURCE_REDIRECTS } = require("./apps/console-v2/src/lib/legacy-routes.ts");
      for (const resource of Object.keys(LEGACY_RESOURCE_REDIRECTS)) {
        const source = "/resources/" + resource;
        for (const path of [source, source + "/sample-subpage"]) {
          const { rule, params } = match(path);
          assert.equal(rule.destination, origin + "/console" + source);
          assert.equal(rule.permanent, false);
          for (const query of [
            { focus: "record+1", q: ["first", "second"] },
            { id: "record+1", detail_open: "1", q: ["first", "second"] },
          ]) {
            const destination = prepareDestination({ destination: rule.destination, params, query, appendParamsToQuery: false });
            assert.deepEqual({ ...destination.parsedDestination.query }, query);
          }
        }
      }
      assert.equal(match("/fieldops").rule.destination, "/fieldops/");
      assert.equal(routes.rewrites.beforeFiles[0].destination, "/fieldops/index.html");
      for (const path of ["/fieldops/", "/fieldops/sw.js", "/api/ui-event", "/auth/callback"]) {
        assert.equal(match(path), undefined, path);
      }
    }
    verify().catch((error) => { console.error(error); process.exitCode = 1; });
  `], {
    cwd: resolve(__dirname, "../../.."),
    env: {
      ...process.env,
      NEXT_PUBLIC_FIELDOPS_DEV_HOSTING: "1",
      MASARX_VERCEL_STAGE: "dev",
      CONSOLE_V2_LEGACY_REDIRECTS: "true",
      CONSOLE_V2_ORIGIN: "https://console-v2.example",
    },
  });
});

test.each(["/fieldops", "/fieldops/", "/fieldops/index.html", "/fieldops/manifest.json"])("DEV proxy leaves scoped static CSP intact for %s", async (pathname) => {
  await consoleConfig(true);
  const response = proxy(new NextRequest(`https://console-dev.example${pathname}`));
  expect(response.headers.has("x-nonce")).toBe(false);
  expect(response.headers.has("Content-Security-Policy")).toBe(false);
});

test.each(["/auth/invite-confirm", "/auth/invite-confirm/", "/auth/invite-confirm?support=1"])(
  "Console proxy leaves the invite confirmation policy to the route handler for %s",
  async (pathname) => {
    await consoleConfig(true);
    const response = proxy(new NextRequest(`https://console-dev.example${pathname}`));
    expect(response.headers.has("Content-Security-Policy")).toBe(false);
    expect(response.headers.has("Referrer-Policy")).toBe(false);
    expect(response.headers.has("x-nonce")).toBe(false);
  },
);

test.each([
  "/signin", "/shipments", "/fieldops-other", "/auth/invite-confirm-other", "/auth/invite-confirm/subpath",
])("Console security stays active for %s", async (pathname) => {
  await consoleConfig(true);
  const response = proxy(new NextRequest(`https://console-dev.example${pathname}`));
  expect(response.headers.get("Content-Security-Policy")).toContain("strict-dynamic");
  expect(response.headers.get("Permissions-Policy")).toBe("camera=(), microphone=(), geolocation=()");
  expect(response.headers.get("Referrer-Policy")).toBe("strict-origin-when-cross-origin");
  expect(response.headers.get("Cache-Control")).toBe("no-store");
});

test.each(["/auth/callback", "/auth/callback/", "/auth/sign-out", "/api/resource-download"])(
  "Console proxy enforces no-referrer and no-store for %s",
  async (pathname) => {
    await consoleConfig(true);
    const response = proxy(new NextRequest(`https://console-dev.example${pathname}`));
    expect(response.headers.get("Content-Security-Policy")).toContain("strict-dynamic");
    expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
  },
);

test("non-DEV/default proxy preserves Console security even on the unused FieldOps path", async () => {
  await consoleConfig(false);
  const response = proxy(new NextRequest("https://console.example/fieldops/"));
  expect(response.headers.get("Content-Security-Policy")).toContain("strict-dynamic");
  expect(response.headers.get("Cache-Control")).toBe("no-store");
});

test("Portal config omits only the global referrer policy on /delivery-signing", async () => {
  let loadPortalConfig!: (phase: string, context: object) => Promise<NextConfig & { headers(): Promise<Header[]> }>;
  jest.isolateModules(() => { loadPortalConfig = require("../../../apps/portal/next.config.js"); });
  const config = await loadPortalConfig(PHASE_PRODUCTION_BUILD, {});
  const { buildCustomRoute } = require("next/dist/lib/build-custom-route");
  const { buildStaticSecurityHeaders } = require("../../../apps/shared/security-headers");
  const { headers } = await loadCustomRoutes({ ...config, basePath: "", assetPrefix: "", trailingSlash: false, experimental: {} });
  const headersFor = (pathname: string) => Object.fromEntries(headers.flatMap((rule) =>
    new RegExp(buildCustomRoute("header", rule).regex).test(pathname)
      ? rule.headers.map(({ key, value }) => [key, value])
      : []
  ));
  const defaultHeaders: Header["headers"] = buildStaticSecurityHeaders();
  const defaults = Object.fromEntries(defaultHeaders.map(({ key, value }) => [key, value]));
  const { "Referrer-Policy": referrerPolicy, ...signingHeaders } = defaults;
  expect(referrerPolicy).toBe("strict-origin-when-cross-origin");

  expect(headersFor("/delivery-signing")).toEqual(signingHeaders);
  expect(headersFor("/delivery-signing/")).toEqual(signingHeaders);
  for (const pathname of ["/auth/callback", "/auth/callback/", "/auth/sign-out", "/auth/sign-out/", "/api/resource-download", "/api/resource-download/"]) {
    expect(headersFor(pathname)).toEqual({ ...defaults, "Referrer-Policy": "no-referrer" });
  }
  for (const pathname of ["/", "/shipments", "/delivery-signing-other", "/delivery-signing/subpath"]) {
    expect(headersFor(pathname)).toEqual(defaults);
  }
});

test.each(["/delivery-signing", "/delivery-signing/", "/delivery-signing?token=1"])(
  "Portal proxy leaves delivery-signing headers to its route handler for %s",
  (pathname) => {
    const response = portalProxy(new NextRequest(`https://portal.example${pathname}`));
    expect(response.headers.has("Content-Security-Policy")).toBe(false);
    expect(response.headers.has("Referrer-Policy")).toBe(false);
    expect(response.headers.has("x-nonce")).toBe(false);
  },
);

test.each(["/auth/callback", "/auth/callback/", "/auth/sign-out", "/api/resource-download"])(
  "Portal proxy enforces no-referrer and no-store for %s",
  (pathname) => {
    const response = portalProxy(new NextRequest(`https://portal.example${pathname}`));
    expect(response.headers.get("Content-Security-Policy")).toContain("strict-dynamic");
    expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
  },
);

test.each(["/", "/shipments", "/labels", "/delivery-signing-other"])(
  "Portal proxy enforces CSP, referrer policy, and no-store caching for %s",
  (pathname) => {
    const response = portalProxy(new NextRequest(`https://portal.example${pathname}`));
    expect(response.headers.get("Content-Security-Policy")).toContain("strict-dynamic");
    expect(response.headers.get("Referrer-Policy")).toBe("strict-origin-when-cross-origin");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
  },
);
