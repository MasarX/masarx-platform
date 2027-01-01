const path = require("path");
const { PHASE_DEVELOPMENT_SERVER, PHASE_PRODUCTION_BUILD } = require("next/constants");
const { availableParallelism } = require("node:os");
const { loadPublicEnv } = require("../../scripts/utils/load-public-env");
const { buildStaticSecurityHeaders, buildFieldopsSecurityHeaders } = require("../shared/security-headers");
const { isLegacyFieldopsDevHosting } = require("../../scripts/ops/vercel/fieldops-dev-hosting");
const { validatePublicBuildConfig } = require("../../scripts/ops/vercel/validate-build");
const { resolveBundleAnalyzer } = require("../shared/next-bundle-analyzer");
const { resolveAllowedDevOrigins } = require("../shared/next-dev-origins");

loadPublicEnv({ appDir: __dirname, initialEnv: require("@next/env").initialEnv });

const withBundleAnalyzer = resolveBundleAnalyzer();
const createNextIntlPlugin = require("next-intl/plugin");
const withNextIntl = createNextIntlPlugin("./i18n/request.ts");
const monorepoRoot = path.resolve(__dirname, "../..");

const publicEnv = {
  ...require("../shared/rum-build.cjs").nextRumEnv(__dirname),
  NEXT_PUBLIC_APP_NAME: process.env.NEXT_PUBLIC_APP_NAME,
  NEXT_PUBLIC_SUPABASE_URL: process.env.NEXT_PUBLIC_SUPABASE_URL,
  NEXT_PUBLIC_SUPABASE_ANON_KEY: process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
  NEXT_PUBLIC_AUTH_METHODS: process.env.NEXT_PUBLIC_AUTH_METHODS,
  NEXT_PUBLIC_LOCALE: process.env.NEXT_PUBLIC_LOCALE
};
const securityHeaders = buildStaticSecurityHeaders();
const fieldopsDevHosting = isLegacyFieldopsDevHosting(process.env);
const standalone = process.env.NEXT_OUTPUT_STANDALONE === "1";
const legacyRedirectsEnabled = process.env.CONSOLE_V2_LEGACY_REDIRECTS === "true";
const fieldopsHeaders = fieldopsDevHosting ? buildFieldopsSecurityHeaders({
  supabaseUrl: process.env.NEXT_PUBLIC_SUPABASE_URL,
}) : [];

/** @type {import('next').NextConfig} */
const nextConfig = {
  experimental: { cpus: availableParallelism() },
  outputFileTracingRoot: monorepoRoot,
  ...(standalone ? { output: "standalone" } : {}),
  serverExternalPackages: ["exceljs", "jszip"],
  allowedDevOrigins: resolveAllowedDevOrigins(),
  ...(process.env.SWEEP_CONSOLE_JOURNEYS === "1" ? { devIndicators: false } : {}),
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
  ...(fieldopsDevHosting || legacyRedirectsEnabled ? {
    async redirects() {
      const legacyRedirects = legacyRedirectsEnabled
        ? require("../console-v2/src/lib/legacy-routes.ts").buildLegacyConsoleHostRedirects(process.env.CONSOLE_V2_ORIGIN)
        : [];
      return [
        ...(fieldopsDevHosting ? [
          // Next permits an optional final slash; anchor the parameter to avoid redirecting /fieldops/ to itself.
          { source: "/:path(fieldops$)", destination: "/fieldops/", permanent: false },
          { source: "/:path((?!fieldops/$).+)/", destination: "/:path", permanent: true },
        ] : []),
        ...legacyRedirects,
      ];
    },
  } : {}),
  ...(fieldopsDevHosting ? {
    // Preserve Next's canonical redirects except the directory used by the PWA scope.
    skipTrailingSlashRedirect: true,
    async rewrites() {
      return { beforeFiles: [{ source: "/fieldops/", destination: "/fieldops/index.html" }] };
    },
  } : {}),
  async headers() {
    return [
      ...(standalone ? [{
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
        // Invite confirmation sets its own referrer policy; auth and download routes use no-referrer below.
        source: "/:path((?!(?:auth/(?:invite-confirm|callback|sign-out)|api/resource-download)/?$).*)",
        headers: securityHeaders.filter(({ key }) => key === "Referrer-Policy"),
      },
      {
        source: "/:path((?:auth/(?:callback|sign-out)|api/resource-download)/?$)",
        headers: [{ key: "Referrer-Policy", value: "no-referrer" }],
      },
      ...(fieldopsDevHosting ? [{
        source: "/fieldops/:path*",
        headers: fieldopsHeaders,
      }] : [])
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
