const path = require("path");
const { PHASE_DEVELOPMENT_SERVER, PHASE_PRODUCTION_BUILD } = require("next/constants");
const { availableParallelism } = require("node:os");
const { loadPublicEnv } = require("../../scripts/utils/load-public-env");
const { buildStaticSecurityHeaders } = require("../shared/security-headers");
const { validatePublicBuildConfig } = require("../../scripts/ops/vercel/validate-build");
const { resolveBundleAnalyzer } = require("../shared/next-bundle-analyzer");
const { resolveAllowedDevOrigins } = require("../shared/next-dev-origins");

loadPublicEnv({ appDir: __dirname, initialEnv: require("@next/env").initialEnv });

const withBundleAnalyzer = resolveBundleAnalyzer();
const createNextIntlPlugin = require("next-intl/plugin");
const withNextIntl = createNextIntlPlugin("./i18n/request.ts");
const monorepoRoot = path.resolve(__dirname, "../..");

// The sign-in form takes the names of its methods from this setting; without one they follow the page language.
const signInWords = require(`./messages/areas/${/^ar/i.test(process.env.NEXT_PUBLIC_LOCALE ?? "") ? "ar" : "en"}/signin.json`);

const publicEnv = {
  ...require("../shared/rum-build.cjs").nextRumEnv(__dirname),
  NEXT_PUBLIC_UI_AUTH_METHOD_LABELS: process.env.NEXT_PUBLIC_UI_AUTH_METHOD_LABELS || JSON.stringify(signInWords.methods),
  NEXT_PUBLIC_APP_NAME: process.env.NEXT_PUBLIC_APP_NAME,
  NEXT_PUBLIC_SUPABASE_URL: process.env.NEXT_PUBLIC_SUPABASE_URL,
  NEXT_PUBLIC_SUPABASE_ANON_KEY: process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
  NEXT_PUBLIC_AUTH_METHODS: process.env.NEXT_PUBLIC_AUTH_METHODS,
  NEXT_PUBLIC_LOCALE: process.env.NEXT_PUBLIC_LOCALE
};
const securityHeaders = buildStaticSecurityHeaders();

/** @type {import('next').NextConfig} */
const nextConfig = {
  experimental: { cpus: availableParallelism() },
  outputFileTracingRoot: monorepoRoot,
  ...(process.env.NEXT_OUTPUT_STANDALONE === "1" ? { output: "standalone" } : {}),
  serverExternalPackages: ["exceljs", "jszip"],
  allowedDevOrigins: resolveAllowedDevOrigins(),
  turbopack: {
    root: monorepoRoot
  },
  reactStrictMode: true,
  transpilePackages: [
    "@masarx/ui",
    "@masarx/api",
    "@masarx/auth",
    "@masarx/config"
  ],
  env: publicEnv,
  // Pages that became a view of another page. The query string always travels along.
  async redirects() {
    return [
      { source: "/signin", destination: "/", permanent: false },
      { source: "/commands/shipments.create", destination: "/resources/shipments/new", permanent: false },
      // One label opened by id keeps its record page.
      { source: "/resources/labels", missing: [{ type: "query", key: "id" }], destination: "/labels", permanent: false },
      { source: "/onboarding/readiness", destination: "/settings/readiness", permanent: false },
      ...[
        { source: "/workflows/tasks", destination: "/workflows/queue", view: "mine" },
        { source: "/operations/public-tracking-requests", destination: "/operations/customer-shipment-changes", view: "review" },
      ].flatMap(({ source, destination, view }) => [
        // A link that already names a view, a record or a result keeps it.
        ...["view", "id", "request_outcome"].map((key) => ({ source, has: [{ type: "query", key }], destination, permanent: false })),
        { source, destination: `${destination}?view=${view}`, permanent: false },
      ]),
    ];
  },
  async headers() {
    return [
      ...(process.env.NEXT_OUTPUT_STANDALONE === "1" ? [{
        source: "/__masarx_health",
        headers: [
          { key: "Cache-Control", value: "no-store" },
          { key: "Content-Type", value: "application/json; charset=utf-8" },
        ],
      }] : []),
      {
        source: "/:path*",
        headers: securityHeaders.filter(({ key }) => key !== "Referrer-Policy"),
      },
      {
        // Delivery signing sets its own referrer policy; auth and download routes use no-referrer below.
        source: "/:path((?!(?:delivery-signing|auth/(?:callback|sign-out)|api/resource-download)/?$).*)",
        headers: securityHeaders.filter(({ key }) => key === "Referrer-Policy"),
      },
      {
        source: "/:path((?:auth/(?:callback|sign-out)|api/resource-download)/?$)",
        headers: [{ key: "Referrer-Policy", value: "no-referrer" }],
      },
    ];
  }
};

const wrappedConfig = withBundleAnalyzer(withNextIntl(nextConfig));
module.exports = async (phase, context) => {
  if (phase === PHASE_PRODUCTION_BUILD || phase === "phase-production-server") {
    validatePublicBuildConfig(process.env, {
      optionalUrls: ["NEXT_PUBLIC_SUPABASE_FUNCTIONS_URL"],
    });
  }
  if (phase === PHASE_DEVELOPMENT_SERVER || phase === PHASE_PRODUCTION_BUILD) {
    require("../../scripts/frontend/prepare-map-worker").prepareMapWorker(__dirname);
  }
  return typeof wrappedConfig === "function" ? wrappedConfig(phase, context) : wrappedConfig;
};
